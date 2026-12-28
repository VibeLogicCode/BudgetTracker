'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { z } from '@/lib/zod';
import { isSameOrigin } from '@/lib/auth/csrf';
import { isSelfScoped, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { requireUser } from '@/lib/auth/session';
import { applyAllSuggestions, undoSuggestions, type SuggestedRow } from '@/lib/budget-suggestions';
import { rolloverStartMonth, saveBudgetRow, setRollover, type BudgetScope } from '@/lib/budgets';
import { currentMonth, isMonthKey } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { parseAmountToCents } from '@/lib/money';
import { clearSavingsTarget, saveSavingsTarget } from '@/lib/savings-target';

export interface BudgetActionState {
  error?: string;
  message?: string;
  /** The rows "Use all suggested" filled in, for its Undo. */
  filled?: string;
  /** The month a rollover that was just turned off had started in, for its Undo. */
  since?: string;
}

const CROSS_ORIGIN_ERROR = 'Cross-origin request rejected';
const NOT_CURRENT_MONTH_ERROR = 'Suggestions are only available for the current month.';

const scopeSchema = z.enum(['household', 'personal']);
const monthSchema = z.string().refine(isMonthKey, { error: 'Month must be YYYY-MM.' });
const categoryIdSchema = z.coerce.number().int().positive();
// '' means "the acting user" for a personal scope; anything else must be a positive integer id.
const userIdField = z.string().trim().refine((v) => v === '' || /^\d+$/.test(v), { error: 'Invalid person selection.' });

/**
 * Whose budget a form is about, and whether this person may change it: anybody who sees the whole
 * household may change its budget, and their own; an admin may change anybody's.
 *
 * A self-only member changes none, their own included. For the household's figures that is more
 * than a tidy permission: a suggestion names what the whole household spends in a category.
 */
function readBudget(formData: FormData, user: Viewer): { scope: BudgetScope; userId: number | null; month: string } | { error: string } {
  const scope = scopeSchema.safeParse(formData.get('scope'));
  const month = monthSchema.safeParse(String(formData.get('month') ?? ''));
  const rawUserId = userIdField.safeParse(String(formData.get('userId') ?? ''));
  if (!scope.success || !month.success || !rawUserId.success) return { error: 'Invalid request.' };
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  if (scope.data === 'household') return { scope: 'household', userId: null, month: month.data };
  const userId = rawUserId.data === '' ? user.id : Number(rawUserId.data);
  if (userId !== user.id && user.role !== 'admin') return { error: 'You can only edit your own personal budgets.' };
  return { scope: 'personal', userId, month: month.data };
}

/** Home's figure and Reports both read what is saved here. */
function revalidateBudget(): void {
  for (const path of ['/budgets', '/dashboard', '/reports']) revalidatePath(path);
}

/** One budget row, from the month on. A blank amount clears it. */
export async function setLimitAction(_prev: BudgetActionState, formData: FormData): Promise<BudgetActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  const budget = readBudget(formData, user);
  if ('error' in budget) return budget;
  const categoryId = categoryIdSchema.safeParse(formData.get('categoryId'));
  if (!categoryId.success) return { error: 'Invalid request.' };

  const amountRaw = String(formData.get('amount') ?? '').trim();
  const amountCents = amountRaw === '' ? null : parseAmountToCents(amountRaw);
  if (amountRaw !== '' && (amountCents === null || amountCents < 0)) {
    return { error: 'Type an amount like 850, or leave it empty for no budget.' };
  }

  // A parent's id saves its "Everything else" row, never the parent's own total.
  saveBudgetRow({ ...budget, categoryId: categoryId.data, amountCents });
  revalidateBudget();
  return { message: amountCents === null ? 'Budget cleared.' : 'Budget saved.' };
}

/**
 * What the household means to keep each month, from the month given on: a share of what comes in, a
 * fixed amount, or none. There is one for the household and none for a person.
 */
export async function setSavingsTargetAction(_prev: BudgetActionState, formData: FormData): Promise<BudgetActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const month = monthSchema.safeParse(String(formData.get('month') ?? ''));
  const mode = z.enum(['percent', 'amount', 'none']).safeParse(formData.get('mode'));
  if (!month.success || !mode.success) return { error: 'Invalid request.' };

  if (mode.data === 'none') {
    clearSavingsTarget(month.data);
    revalidateBudget();
    return { message: 'No savings target from now on.' };
  }

  const rawValue = String(formData.get('value') ?? '').trim();
  let value: number;
  if (mode.data === 'percent') {
    value = Number(rawValue.replace(/%$/, ''));
    if (rawValue === '' || !Number.isInteger(value) || value < 1 || value > 100) {
      return { error: 'Enter a whole percent from 1 to 100.' };
    }
  } else {
    const cents = parseAmountToCents(rawValue);
    if (cents === null || cents <= 0) return { error: 'Enter an amount above zero.' };
    value = cents;
  }

  saveSavingsTarget({ month: month.data, mode: mode.data, value });
  revalidateBudget();
  return { message: 'Savings target saved.' };
}

/**
 * Fills in every row that has a suggestion and no budget. A figure somebody typed is never
 * replaced. The amounts are worked out here, not read from the form, and only for the month under
 * way: another month's window would hold an unfinished month, or nothing anybody asked for.
 */
export async function applyAllSuggestionsAction(_prev: BudgetActionState, formData: FormData): Promise<BudgetActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  const budget = readBudget(formData, user);
  if ('error' in budget) return budget;
  if (budget.month !== currentMonth(new Date(), readEnv().tz)) return { error: NOT_CURRENT_MONTH_ERROR };

  const { filled, skipped } = applyAllSuggestions(budget);
  if (filled.length === 0) return { message: 'Every category with a suggestion already has a budget.' };
  revalidateBudget();
  const kept = skipped === 0 ? '' : ` ${skipped === 1 ? '1 that was already set stays' : `${skipped} that were already set stay`} as is.`;
  return {
    message: `${filled.length === 1 ? '1 budget' : `${filled.length} budgets`} filled in.${kept}`,
    filled: filled.map((row) => `${row.categoryId}:${row.amountCents}`).join(','),
  };
}

const filledSchema = z.string().max(20_000).regex(/^\d{1,12}:\d{1,12}(,\d{1,12}:\d{1,12})*$/);

/** Takes "Use all suggested" back. A row somebody changed since keeps the figure they gave it. */
export async function undoSuggestionsAction(_prev: BudgetActionState, formData: FormData): Promise<BudgetActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  const budget = readBudget(formData, user);
  if ('error' in budget) return budget;
  const filled = filledSchema.safeParse(formData.get('filled'));
  if (!filled.success) return { error: 'Invalid request.' };

  const rows = filled.data.split(',').map((part): SuggestedRow => {
    const [categoryId, amountCents] = part.split(':').map(Number);
    return { categoryId, amountCents };
  });
  const cleared = undoSuggestions({ ...budget, rows });
  revalidateBudget();
  return { message: cleared === 1 ? '1 budget taken out again.' : `${cleared} budgets taken out again.` };
}

/**
 * Whether what is left of a budget is added to the next month's. Anybody who sees the household may
 * set its amounts, but how a shared budget behaves across months is an admin's choice.
 *
 * Turning it on again keeps the month it first started (setRollover's own rule), so sending the
 * form twice never moves it.
 */
export async function setRolloverAction(_prev: BudgetActionState, formData: FormData): Promise<BudgetActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  const budget = readBudget(formData, user);
  if ('error' in budget) return budget;
  const categoryId = categoryIdSchema.safeParse(formData.get('categoryId'));
  if (!categoryId.success) return { error: 'Invalid request.' };
  if (budget.scope === 'household' && user.role !== 'admin') {
    return { error: 'Only an admin can change what rolls over in the household budget.' };
  }

  // An unchecked box is absent from the form.
  const enabled = formData.get('enabled') === 'on';
  const { month: startMonth, ...whose } = budget;
  const since = enabled ? undefined : (rolloverStartMonth(whose.scope, whose.userId, categoryId.data) ?? undefined);
  setRollover({ ...whose, categoryId: categoryId.data, enabled, startMonth });
  revalidateBudget();
  return { message: enabled ? 'Unspent money rolls over from now on.' : 'Unspent money no longer rolls over.', since };
}
