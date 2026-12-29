'use server';

import { headers } from 'next/headers';
import { getDb } from '@/db/client';
import { getOrCreateCashAccount, transactionAccountError } from '@/lib/accounts';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { listAttributablePeople, setLastAccountId } from '@/lib/auth/users';
import { isSelfScoped, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { isCategoryArchived, listCategories } from '@/lib/categories';
import { boundsProblem } from '@/lib/categorize/amount-bounds';
import {
  ALWAYS_ASK_NO_RULE,
  ARCHIVED_CATEGORY_NO_RULE,
  buildContext,
  createRulesFromRow,
  previewRulesFromRow,
  RULE_FROM_ROW_NEEDS_AN_OUTCOME,
} from '@/lib/categorize/engine';
import { AMOUNT_BOUND_ORDER_ERROR, ruleOwnedError } from '@/lib/categorize/rules';
import { purchaseAsks, storeName } from '@/lib/categorize/stores';
import { captureBefore, recordChange } from '@/lib/changes';
import { nowIso } from '@/lib/clock';
import { isIsoDate } from '@/lib/dates';
import { dismissSetAsideRow, releaseSetAsideRow } from '@/lib/import/set-aside';
import { formatCents, parseAmountToCents } from '@/lib/money';
import { getSplits, setTransactionSplits, UNKNOWN_SPLIT_PERSON_ERROR } from '@/lib/splits';
import {
  bulkSetAttribution,
  createManualTransaction,
  deleteTransaction,
  displayNameOf,
  getTransaction,
  MAX_SPLIT_PARTS,
  merchantRowIds,
  TRANSACTION_NOTE_MAX_CHARS,
} from '@/lib/transactions';
import { errorText, z } from '@/lib/zod';
import { revalidateTransactionPages } from './revalidate';

export interface ActionState {
  error?: string;
  message?: string;
  /** The changes undoAction takes back, when the action records any. */
  changeIds?: number[];
  /** The transaction it added. */
  rowId?: number;
  /** When it was done, by the server's clock, when a page has to tell it from an older read. */
  at?: string;
}

const SPLIT_ROW_ERROR = 'That transaction has splits and cannot be recategorized this way.';

/** One transaction typed in by hand. A plus in front of the amount arrives as `direction: income`. */
export async function manualEntryAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const rawAmount = String(formData.get('amount') ?? '');
  const amountCents = parseAmountToCents(rawAmount);
  if (amountCents === null) return { error: 'Amount is not a number.' };

  const direction = String(formData.get('direction') ?? 'spend');
  const signed = direction === 'income' ? Math.abs(amountCents) : -Math.abs(amountCents);

  const accountRaw = String(formData.get('accountId') ?? '');
  const accountId = accountRaw === 'cash' ? getOrCreateCashAccount(user.id, user.name) : Number(accountRaw);
  const accountError = transactionAccountError(accountId, user);
  if (accountError !== null) return { error: accountError };

  const date = String(formData.get('date') ?? '');
  if (!isIsoDate(date)) return { error: 'Date must be YYYY-MM-DD.' };

  const categoryRaw = String(formData.get('categoryId') ?? '');
  const attributedRaw = String(formData.get('attributedUserId') ?? '');
  const rawNote = String(formData.get('notes') ?? '').trim();

  let rowId: number;
  try {
    rowId = createManualTransaction({
      accountId,
      date,
      description: String(formData.get('description') ?? ''),
      amountCents: signed,
      categoryId: categoryRaw === '' ? null : Number(categoryRaw),
      attributedUserId: attributedRaw === '' ? null : Number(attributedRaw),
      notes: rawNote.length === 0 ? null : rawNote,
      userId: user.id,
      actorRole: user.role,
    });
  } catch (error) {
    return { error: errorText(error, 'Could not save the transaction.') };
  }
  // The next one typed in starts on this account.
  setLastAccountId(user.id, accountId);
  revalidateTransactionPages();
  return { message: 'Transaction added.', rowId };
}

const splitPartSchema = z
  .object({
    categoryId: z.number().int().positive().nullable(),
    /** The loan it is a payment on. */
    loanItemId: z.number().int().positive().nullable().optional(),
    amountCents: z.number().int(),
    note: z.string().trim().max(TRANSACTION_NOTE_MAX_CHARS).nullable().optional(),
    /** Left out, a part belongs to whoever the transaction does. */
    person: z.union([z.literal('follow'), z.literal('household'), z.number().int().positive()]).optional(),
  })
  .refine((part) => part.categoryId !== null || part.loanItemId != null);
const splitPartsSchema = z.array(splitPartSchema).max(MAX_SPLIT_PARTS);

/**
 * Saves the parts of a split, or none to take the split away. The library decides what a split may
 * be, and its own sentence goes back, since a person needs it to fix the form. `personId`, a person
 * or `household`, is who the whole purchase is for, when that was picked before it was split.
 */
export async function saveSplitsAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const txnIdParsed = z.coerce.number().int().positive().safeParse(formData.get('txnId'));
  if (!txnIdParsed.success) return { error: 'Invalid request.' };

  const row = getTransaction(txnIdParsed.data, user);
  if (row === null) return { error: 'That transaction no longer exists.' };
  const existing = getSplits(txnIdParsed.data);
  const personParsed = z.union([z.literal('household'), z.coerce.number().int().positive()]).optional().safeParse(formData.get('personId') ?? undefined);
  if (!personParsed.success) return { error: 'Invalid request.' };
  const personId = personParsed.data === 'household' ? null : personParsed.data;

  let rawParts: unknown;
  try {
    rawParts = JSON.parse(String(formData.get('parts') ?? '[]'));
  } catch {
    return { error: 'Could not read the split parts.' };
  }

  const partsParsed = splitPartsSchema.safeParse(rawParts);
  if (!partsParsed.success) return { error: 'Invalid split parts.' };
  const parts = partsParsed.data.map((part) => ({
    categoryId: part.categoryId,
    loanItemId: part.loanItemId ?? null,
    amountCents: part.amountCents,
    note: part.note ?? null,
    person: part.person ?? ('follow' as const),
  }));

  // Anyone here now, or whoever a part already belongs to: somebody who has left keeps theirs.
  const allowed = new Set<number>(listAttributablePeople().map((person) => person.id));
  for (const part of existing) {
    if (part.personSet === true && part.attributedUserId != null) allowed.add(part.attributedUserId);
  }
  if (parts.some((part) => typeof part.person === 'number' && !allowed.has(part.person))) {
    return { error: UNKNOWN_SPLIT_PERSON_ERROR };
  }
  if (typeof personId === 'number' && !allowed.has(personId)) return { error: UNKNOWN_SPLIT_PERSON_ERROR };

  const at = new Date();
  let changeId: number | null;
  try {
    changeId = getDb().transaction(() => {
      const before = captureBefore({ rowIds: [row.id] });
      if (personId !== undefined) bulkSetAttribution([row.id], personId, at);
      setTransactionSplits({ txnId: row.id, parts, userId: user.id, viewer: user, at });
      const label = `${displayNameOf(row)}: ${parts.length === 0 ? 'no longer split' : `split into ${parts.length} parts`}`;
      return recordChange({ userId: user.id, kind: 'split', label, before, at });
    });
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not save the split.' };
  }

  revalidateTransactionPages();
  return { message: parts.length === 0 ? 'Split deleted.' : 'Split saved.', changeIds: changeId === null ? [] : [changeId], at: nowIso(at) };
}

/** Deletes one transaction for good. Who may delete an imported one, and what it was tied to, the library decides. */
export async function deleteTransactionAction(formData: FormData): Promise<ActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const parsed = z.coerce.number().int().positive().safeParse(formData.get('transactionId'));
  if (!parsed.success) return { error: 'Invalid request.' };

  const result = deleteTransaction({ txnId: parsed.data, userId: user.id, viewer: user });
  if ('error' in result) return { error: result.error };

  revalidateTransactionPages();
  return { message: 'Transaction deleted.' };
}

const setAsideIdSchema = z.coerce.number().int().positive();

/** "Keep both": a purchase held back at import becomes a transaction, as that import would have written it. */
export async function keepPossibleDuplicateAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const parsed = setAsideIdSchema.safeParse(formData.get('setAsideId'));
  if (!parsed.success) return { error: 'Invalid request.' };

  const at = new Date();
  const result = releaseSetAsideRow({ id: parsed.data, userId: user.id, viewer: user, at });
  if ('error' in result) return { error: result.error };

  revalidateTransactionPages();
  return { message: 'Kept both rows.', at: nowIso(at) };
}

/** "Delete this one": a purchase held back at import is left out for good, by later imports too. */
export async function dismissPossibleDuplicateAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const parsed = setAsideIdSchema.safeParse(formData.get('setAsideId'));
  if (!parsed.success) return { error: 'Invalid request.' };

  const at = new Date();
  const result = dismissSetAsideRow({ id: parsed.data, userId: user.id, viewer: user, at });
  if ('error' in result) return { error: result.error };

  revalidateTransactionPages();
  return { message: 'Deleted the possible duplicate.', at: nowIso(at) };
}

/** "1 transaction" / "2 transactions", so a sentence built from counts reads like English. */
function rowWord(count: number, word: string): string {
  return count === 1 ? word : `${word}s`;
}

const RULE_AMOUNT_INPUT_MAX_CHARS = 32;

const ruleAmountField = z.string().max(RULE_AMOUNT_INPUT_MAX_CHARS, { error: 'That amount is not a number.' }).trim();

const ruleFromRowFields = z.object({
  normalizedMerchant: z.string().trim().min(1).max(200),
  /** '' on either side is "open on that side"; the checkbox being off sends both empty. */
  amountMin: ruleAmountField,
  amountMax: ruleAmountField,
  /** '' means "leave the category as it is" -- distinct from any category id. */
  categoryId: z.string().trim().refine((v) => v === '' || /^\d+$/.test(v), { error: 'Pick a category.' }),
  /** '' leaves the person as it is, 'household' sets Shared, digits are a person. */
  person: z.string().trim().refine((v) => v === '' || v === 'household' || /^\d+$/.test(v), {
    error: 'Invalid person selection.',
  }),
});

interface ParsedRuleFromRow {
  normalizedMerchant: string;
  amountMinCents: number | null;
  amountMaxCents: number | null;
  categoryId?: number;
  attributedUserId?: number | null;
}

function parseRuleFromRow(formData: FormData): { ok: true; value: ParsedRuleFromRow } | { ok: false; error: string } {
  const parsed = ruleFromRowFields.safeParse({
    normalizedMerchant: formData.get('normalizedMerchant') ?? '',
    amountMin: formData.get('amountMin') ?? '',
    amountMax: formData.get('amountMax') ?? '',
    categoryId: formData.get('categoryId') ?? '',
    person: formData.get('person') ?? '',
  });
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid request.' };

  const amountMinCents = parsed.data.amountMin === '' ? null : parseAmountToCents(parsed.data.amountMin);
  const amountMaxCents = parsed.data.amountMax === '' ? null : parseAmountToCents(parsed.data.amountMax);
  if ((parsed.data.amountMin !== '' && amountMinCents === null) || (parsed.data.amountMax !== '' && amountMaxCents === null)) {
    return { ok: false, error: 'That amount is not a number.' };
  }
  if (boundsProblem(amountMinCents, amountMaxCents) !== null) return { ok: false, error: AMOUNT_BOUND_ORDER_ERROR };

  const categoryId = parsed.data.categoryId === '' ? undefined : Number(parsed.data.categoryId);
  const attributedUserId =
    parsed.data.person === '' ? undefined : parsed.data.person === 'household' ? null : Number(parsed.data.person);
  if (categoryId === undefined && attributedUserId === undefined) {
    return { ok: false, error: RULE_FROM_ROW_NEEDS_AN_OUTCOME };
  }
  return { ok: true, value: { normalizedMerchant: parsed.data.normalizedMerchant, amountMinCents, amountMaxCents, categoryId, attributedUserId } };
}

/** What "Only about this much" in the panel would change, in one sentence; writes nothing. */
export async function previewRowRuleAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = parseRuleFromRow(formData);
  if (!parsed.ok) return { error: parsed.error };

  const preview = previewRulesFromRow({ ...parsed.value, userId: user.id, actorRole: user.role });
  const bounded = parsed.value.amountMinCents !== null || parsed.value.amountMaxCents !== null;
  const scope = bounded
    ? `${preview.merchantRows} ${rowWord(preview.merchantRows, 'transaction')} from this store, ${preview.matchingRows} of them about this much`
    : `${preview.matchingRows} ${rowWord(preview.matchingRows, 'transaction')} from this store`;
  const changes: string[] = [];
  if (parsed.value.categoryId !== undefined) {
    changes.push(`${preview.categoryChanges} would change category`);
  }
  if (parsed.value.attributedUserId !== undefined) {
    changes.push(`${preview.personChanges} would change person`);
  }
  return { message: `${scope}. ${changes.join('; ')}.` };
}

/** A rule for this store that also says about how much, or whose it is: the two answers under Next time cannot. */
export async function createRulesFromRowAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = parseRuleFromRow(formData);
  if (!parsed.ok) return { error: parsed.error };

  const { normalizedMerchant } = parsed.value;
  const at = new Date();
  let result;
  let changeId: number | null = null;
  try {
    result = getDb().transaction(() => {
      const before = captureBefore({ rowIds: merchantRowIds(normalizedMerchant), merchants: [normalizedMerchant] });
      const made = createRulesFromRow({ ...parsed.value, userId: user.id, actorRole: user.role, at });
      if (made.ok) changeId = recordChange({ userId: user.id, kind: 'rule', label: ruleFromRowLabel(parsed.value), before, at });
      return made;
    });
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not save that.' };
  }
  if (!result.ok) return { error: result.reason === 'owned_by_another' ? ruleOwnedError(result.ownerName, user) : SPLIT_ROW_ERROR };

  revalidateTransactionPages();
  const parts: string[] = [];
  if (parsed.value.categoryId !== undefined) {
    parts.push(`Filed ${result.categoryChanged} ${rowWord(result.categoryChanged, 'transaction')}.`);
  }
  if (parsed.value.attributedUserId !== undefined) {
    parts.push(`Set the person on ${result.personChanged} ${rowWord(result.personChanged, 'transaction')}.`);
  }
  if (result.splitsSkipped > 0) {
    // A split keeps its parts, so the count above is short by these.
    parts.push(`Left ${result.splitsSkipped} split ${rowWord(result.splitsSkipped, 'transaction')} alone.`);
  }
  if (parsed.value.categoryId !== undefined && isCategoryArchived(parsed.value.categoryId)) {
    parts.push(ARCHIVED_CATEGORY_NO_RULE);
  }
  if (parsed.value.categoryId !== undefined && purchaseAsks(parsed.value.normalizedMerchant, null, buildContext())) {
    parts.push(ALWAYS_ASK_NO_RULE);
  }
  return { message: parts.join(' '), changeIds: changeId === null ? [] : [changeId], at: nowIso(at) };
}

/** `Corner Bistro, $40.00 to $60.00: files as Groceries, person set to Sam`. */
function ruleFromRowLabel(rule: ParsedRuleFromRow): string {
  const { normalizedMerchant, amountMinCents: min, amountMaxCents: max, categoryId, attributedUserId: person } = rule;
  const about = min === null && max === null ? '' : `, ${formatCents(min ?? 0)} to ${max === null ? 'any amount' : formatCents(max)}`;
  const does: string[] = [];
  if (categoryId !== undefined) does.push(`files as ${listCategories({ includeArchived: true }).find((one) => one.id === categoryId)?.name ?? 'that category'}`);
  if (person !== undefined) {
    does.push(`person set to ${person === null ? 'Shared' : (listAttributablePeople().find((one) => one.id === person)?.name ?? '')}`);
  }
  return `${storeName(normalizedMerchant, buildContext())}${about}: ${does.join(', ')}`;
}
