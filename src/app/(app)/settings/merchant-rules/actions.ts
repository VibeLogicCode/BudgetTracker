'use server';

import { headers } from 'next/headers';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireAdmin } from '@/lib/auth/session';
import { listCategories } from '@/lib/categories';
import { boundsProblem } from '@/lib/categorize/amount-bounds';
import {
  alwaysAskSendBackIds,
  applyRuleNow,
  clearRuleFromTransactions,
  deleteRenameRule,
  eligibleForRerun,
  previewRerun,
  rerunEngine,
  ruleClearIds,
  sendAlwaysAskRowsToReview,
  setRuleDisabled,
  upsertRenameRule,
  type RuleScope,
} from '@/lib/categorize/engine';
import {
  amountBoundsAllowedForKind,
  AMOUNT_BOUND_KIND_ERROR,
  AMOUNT_BOUND_ORDER_ERROR,
  CATEGORY_RULE_NEEDS_CATEGORY_ERROR,
  deleteRule,
  listRules,
  matchTypeAllowedForKind,
  ruleOwnedError,
  upsertRuleFromCorrection,
  WORD_MATCH_KIND_ERROR,
  type MerchantRuleRecord,
} from '@/lib/categorize/rules';
import { parseAmountToCents } from '@/lib/money';
import { applyPackOriginCarry, planPackOriginCarry, ruleKeyOf } from '@/lib/packs';
import { z } from '@/lib/zod';
import { revalidateRules, transactionsWord } from './revalidate';

export interface RuleActionState {
  error?: string;
  message?: string;
}

const GONE_ERROR = 'That rule no longer exists.';

function archivedRuleCategoryError(name: string): string {
  return `"${name}" is archived, so this rule would not file anything. Pick a live category, or restore "${name}" first.`;
}

/** An absent or empty form field as null: '' means the person left it blank. */
function blankToNull(value: FormDataEntryValue | string | null | undefined): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length === 0 ? null : text;
}

const ruleIdField = z.coerce.number().int().positive();

const ruleFields = z.object({
  pattern: z.string().trim().min(1).max(200),
  matchType: z.enum(['exact', 'contains', 'word']),
  ruleKind: z.enum(['category', 'transfer', 'rename', 'not_transfer', 'attribution', 'always_ask']),
  categoryId: ruleIdField.nullable(),
  renameTo: z.string().trim().max(200),
  /** The rule the dialog was opened on; null for a new one. */
  fromRuleId: ruleIdField.nullable(),
  /** As typed. '' is a real answer: no limit on that side. */
  amountMin: z.string().trim().max(30),
  amountMax: z.string().trim().max(30),
  /** '' is nobody in particular on a person rule, and is ignored on every other kind. */
  attributedUserId: z.string().trim().regex(/^\d*$/),
});

/**
 * Writes one rule. A rule's identity is its text, how it matches, its kind and its amounts, so an
 * edit that changes one of those writes a new row and removes the one it was opened on. A preset
 * rule passes its origin on, or the next pack update would offer the original back.
 */
export async function saveRuleAction(_prev: RuleActionState, formData: FormData): Promise<RuleActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const admin = await requireAdmin();

  const parsed = ruleFields.safeParse({
    pattern: formData.get('pattern') ?? '',
    matchType: formData.get('matchType') ?? 'exact',
    ruleKind: formData.get('ruleKind') ?? 'category',
    categoryId: blankToNull(formData.get('categoryId')),
    renameTo: formData.get('renameTo') ?? '',
    fromRuleId: blankToNull(formData.get('fromRuleId')),
    amountMin: formData.get('amountMin') ?? '',
    amountMax: formData.get('amountMax') ?? '',
    attributedUserId: formData.get('attributedUserId') ?? '',
  });
  if (!parsed.success) return { error: 'Invalid rule.' };
  const { matchType, ruleKind, fromRuleId } = parsed.data;
  const pattern = parsed.data.pattern.toUpperCase();
  if (!matchTypeAllowedForKind(matchType, ruleKind)) return { error: WORD_MATCH_KIND_ERROR };

  const amountMinCents = parsed.data.amountMin === '' ? null : parseAmountToCents(parsed.data.amountMin);
  const amountMaxCents = parsed.data.amountMax === '' ? null : parseAmountToCents(parsed.data.amountMax);
  if ((parsed.data.amountMin !== '' && amountMinCents === null) || (parsed.data.amountMax !== '' && amountMaxCents === null)) {
    return { error: 'That amount is not a number.' };
  }
  if (boundsProblem(amountMinCents, amountMaxCents) !== null) return { error: AMOUNT_BOUND_ORDER_ERROR };
  if ((amountMinCents !== null || amountMaxCents !== null) && !amountBoundsAllowedForKind(ruleKind)) return { error: AMOUNT_BOUND_KIND_ERROR };
  if (ruleKind === 'rename' && parsed.data.renameTo === '') return { error: 'Type the name to show.' };

  const from = fromRuleId === null ? null : findRule(fromRuleId);
  const categoryId = ruleKind === 'category' ? parsed.data.categoryId : null;
  if (ruleKind === 'category') {
    const problem = categoryProblem(categoryId, formData.has('categoryId') ? null : from);
    if (problem !== null) return { error: problem };
  }

  const target = { pattern, matchType, ruleKind, amountMinCents, amountMaxCents };
  const there = listRules().find((rule) => ruleKeyOf(rule) === ruleKeyOf(target)) ?? null;
  if (there !== null && there.id !== fromRuleId) return { error: 'You already have a rule for that text. Edit that one instead.' };
  const replaced = from !== null && there === null ? from : null;
  // Asked before the write: afterwards the row it looks for exists.
  const originKey = planPackOriginCarry({ fromRuleId, ...target });

  // The person who wrote the rule keeps it when somebody else corrects its text.
  const createdBy = replaced?.createdBy ?? admin.id;
  const saved =
    ruleKind === 'rename'
      ? upsertRenameRule({ pattern, matchType, renameTo: parsed.data.renameTo, userId: createdBy, actorRole: admin.role })
      : upsertRuleFromCorrection({
          ...target,
          categoryId,
          attributedUserId: ruleKind === 'attribution' ? (parsed.data.attributedUserId === '' ? null : Number(parsed.data.attributedUserId)) : undefined,
          createdBy,
          actorRole: admin.role,
        });
  if (!saved.ok) return { error: ruleOwnedError(saved.ownerName) };
  if (originKey !== null) applyPackOriginCarry({ pattern, matchType, ruleKind, originKey });
  if (replaced !== null) {
    if (replaced.ruleKind === 'rename') deleteRenameRule({ pattern: replaced.pattern, matchType: replaced.matchType });
    else deleteRule(replaced.id);
    if (replaced.disabledAt !== null) setRuleDisabled({ ruleId: saved.ruleId, disabled: true });
  }

  const past = formData.get('past') === '1' && ruleKind !== 'rename' ? applyToPast(saved.ruleId, ruleKind === 'always_ask') : null;
  revalidateRules();
  if ('rowsUpdated' in saved) return { message: `Rule saved and applied to ${transactionsWord(Number(saved.rowsUpdated))}.` };
  return { message: past === null ? 'Rule saved.' : `Rule saved. ${past}` };
}

function applyToPast(ruleId: number, asks: boolean): string {
  if (asks) return `${transactionsWord(sendAlwaysAskRowsToReview({ ruleId }).sent)} sent back to Review.`;
  return `${transactionsWord(applyRuleNow(ruleId).changed)} changed.`;
}

/** Why this category cannot be saved on a rule, in words, or null. `heldBy`: the rule whose own archived category the form could not send back. */
function categoryProblem(categoryId: number | null, heldBy: MerchantRuleRecord | null): string | null {
  const all = listCategories({ includeArchived: true });
  if (categoryId === null) {
    const held = all.find((row) => row.id === heldBy?.categoryId);
    return held?.isArchived ? archivedRuleCategoryError(held.name) : CATEGORY_RULE_NEEDS_CATEGORY_ERROR;
  }
  const category = all.find((row) => row.id === categoryId);
  if (category === undefined) return 'That category no longer exists. Pick another one.';
  return category.isArchived ? archivedRuleCategoryError(category.name) : null;
}

function findRule(id: number): MerchantRuleRecord | null {
  return listRules().find((rule) => rule.id === id) ?? null;
}

/**
 * What a rule did and could still be taken back, for the ticks in its dialogs: rows a delete can
 * undo, and rows an "ask" rule can send back to Review. Counted by the same functions that write.
 */
export async function countRuleRowsAction(ruleId: number): Promise<{ undoes: number; sendsBack: number }> {
  if (!isSameOrigin(await headers())) return { undoes: 0, sendsBack: 0 };
  await requireAdmin();
  const id = ruleIdField.safeParse(ruleId);
  const rule = id.success ? findRule(id.data) : null;
  if (rule === null) return { undoes: 0, sendsBack: 0 };
  return { undoes: ruleClearIds(rule.id).length, sendsBack: rule.ruleKind === 'always_ask' ? alwaysAskSendBackIds(rule.id).length : 0 };
}

/** Deletes a rule, and with `undo` takes back what it did first: which rows are its own is worked out from the rule, so the rule has to be there. */
export async function deleteRuleAction(_prev: RuleActionState, formData: FormData): Promise<RuleActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  await requireAdmin();
  const id = ruleIdField.safeParse(formData.get('ruleId'));
  if (!id.success) return { error: 'Invalid request.' };
  const rule = findRule(id.data);
  if (rule === null) return { error: GONE_ERROR };
  const undo = formData.get('undo') === '1';

  if (rule.ruleKind === 'rename') {
    const { rowsCleared } = deleteRenameRule({ pattern: rule.pattern, matchType: rule.matchType });
    revalidateRules();
    return { message: `Rule deleted. ${transactionsWord(rowsCleared)} went back to the bank’s wording.` };
  }
  // Neither is ever offered. Undoing the first would hide money from every report, and nothing says
  // who a purchase was for before the second.
  if (undo && rule.ruleKind === 'not_transfer') return { error: 'This rule can only be deleted. Undoing it would turn those transactions into transfers.' };
  if (undo && rule.ruleKind === 'attribution') return { error: 'This rule can only be deleted. Nothing says who those transactions were for before it.' };

  const cleared = undo ? clearRuleFromTransactions({ ruleId: rule.id }).rowsCleared : 0;
  deleteRule(rule.id);
  revalidateRules();
  if (cleared === 0) return { message: 'Rule deleted.' };
  return {
    message:
      rule.ruleKind === 'transfer'
        ? `Rule deleted. ${transactionsWord(cleared)} no longer ${cleared === 1 ? 'counts as a transfer' : 'count as transfers'}.`
        : `Rule deleted. ${transactionsWord(cleared)} went back to Review.`,
  };
}

/** Off, not deleted. Only a name is put back at once; what a rule already filed stays filed. */
export async function setRuleDisabledAction(_prev: RuleActionState, formData: FormData): Promise<RuleActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  await requireAdmin();
  const parsed = z
    .object({ ruleId: ruleIdField, disabled: z.enum(['0', '1']) })
    .safeParse({ ruleId: formData.get('ruleId'), disabled: formData.get('disabled') });
  if (!parsed.success) return { error: 'Invalid request.' };
  if (findRule(parsed.data.ruleId) === null) return { error: GONE_ERROR };

  const off = parsed.data.disabled === '1';
  const { rowsChanged } = setRuleDisabled({ ruleId: parsed.data.ruleId, disabled: off });
  revalidateRules();
  const names = rowsChanged === 0 ? '' : off ? ` ${transactionsWord(rowsChanged)} went back to the bank’s wording.` : ` ${transactionsWord(rowsChanged)} renamed.`;
  return { message: `${off ? 'Turned off.' : 'Turned on.'}${names}` };
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-03-31.').nullable();
const scopeSchema = z
  .object({ from: day, to: day })
  // Refused, not read as an empty range: "nothing to do" would hide the mistake.
  .refine((scope) => scope.from === null || scope.to === null || scope.from <= scope.to, {
    error: 'The first day comes after the last one. Swap them.',
  });

function parseScope(from: FormDataEntryValue | string | null, to: FormDataEntryValue | string | null): { scope: RuleScope } | { error: string } {
  const parsed = scopeSchema.safeParse({ from: blankToNull(from), to: blankToNull(to) });
  return parsed.success ? { scope: parsed.data } : { error: parsed.error.issues[0]?.message ?? 'Invalid dates.' };
}

/** How many transactions applying every rule would change. Writes nothing. */
export async function previewRerunAllAction(from: string | null = null, to: string | null = null): Promise<{ wouldChange: number; error?: string }> {
  if (!isSameOrigin(await headers())) return { wouldChange: 0, error: CROSS_ORIGIN_ERROR };
  await requireAdmin();
  const range = parseScope(from, to);
  if ('error' in range) return { wouldChange: 0, error: range.error };
  return { wouldChange: previewRerun(eligibleForRerun(range.scope)).wouldChange };
}

export async function rerunAllAction(_prev: RuleActionState, formData: FormData): Promise<RuleActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  await requireAdmin();
  const range = parseScope(formData.get('from'), formData.get('to'));
  if ('error' in range) return { error: range.error };
  const { changed } = rerunEngine(range.scope);
  revalidateRules();
  return { message: changed === 0 ? 'Nothing needed changing.' : `${transactionsWord(changed)} changed.` };
}
