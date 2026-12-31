'use server';

import { headers } from 'next/headers';
import { getDb } from '@/db/client';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser, type SessionUser } from '@/lib/auth/session';
import { isSelfScoped, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { applyRenameRules, setTransactionDisplayName, upsertRenameRule } from '@/lib/categorize/engine';
import { setBillMark } from '@/lib/categorize/bill-marks';
import { keepFiling, setNextTime, storeMemory } from '@/lib/categorize/next-time';
import { ruleOwnedError } from '@/lib/categorize/rules';
import { captureBefore, newestChange, recordChange, undoChanges } from '@/lib/changes';
import {
  assignTransactionToBill,
  assignTransactionToLoan,
  createLoanFromTransaction,
  loanLinksForTransactions,
  ON_ANOTHER_LOAN_ERROR,
  unassignTransactionFromLoan,
  unlinkItemTransaction,
  whatItDid,
} from '@/lib/loans';
import { nowIso } from '@/lib/clock';
import { todayIso } from '@/lib/dates';
import { formatCents } from '@/lib/money';
import { pickForRows } from '@/lib/pick-rows';
import { editProblem, editRows, NO_EDIT_ERROR } from '@/lib/row-edits';
import { setLoanPart, transactionHasSplits } from '@/lib/splits';
import { bulkSetAttribution, displayNameOf, getTransaction, merchantRowIds, transactionOwners, type TransactionRow } from '@/lib/transactions';
import { LOAN_DIRECTIONS } from '@/lib/warranty/constants';
import { getWarrantyItem } from '@/lib/warranty/items';
import { errorText, z } from '@/lib/zod';
import { panelData } from './panel-data';
import { revalidateTransactionPages } from './revalidate';
import type { BillAnswer, PanelData, PartOf, RowEditInput, RowSaved, RowsEditInput, RowsSaved, SavedRow } from './row-types';

/**
 * What the transaction panel and the bulk bar save. Nothing here knows which page the panel is open
 * on: each action takes ids, checks them for the signed-in person, and hands back the transaction
 * as it reads now with the change that Undo takes back.
 */

const GONE_ERROR = 'That transaction no longer exists.';
const INVALID_ERROR = 'Invalid request.';
const SPLIT_OR_TRANSFER_ERROR = 'This one is split into parts or is a transfer, so it has no category of its own.';
const MAX_ROWS = 2000;

const id = z.number().int().positive();

async function signedIn(): Promise<SessionUser | { error: string }> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  return requireUser();
}

/** For everything a self-only member may not do, which is all but a category and a note. */
async function adult(): Promise<SessionUser | { error: string }> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  return isSelfScoped(user) ? { error: SELF_ONLY_ERROR } : user;
}

const no = (error: string) => ({ ok: false as const, error });

function saved(user: SessionUser, rowId: number, at: Date, changeIds: (number | null)[], message = 'Saved'): SavedRow {
  revalidateTransactionPages();
  return { ok: true, message, changeIds: changeIds.filter((one) => one !== null), at: nowIso(at), row: panelData(rowId, user, at) };
}

/** A refusal inside a transaction, thrown so what was already written goes with it. */
class Refused extends Error {}

/** Runs all of it or none of it, and gives a library's thrown refusal back as its sentence. */
function together<T>(work: () => T, fallback: string): T | { error: string } {
  try {
    return getDb().transaction(work);
  } catch (error) {
    return { error: errorText(error, fallback) || fallback };
  }
}

/** The person that goes with an answer: picked in the list first, and saved with it. */
function withPerson(user: SessionUser, rowId: number, personId: number | null | undefined, at: Date): void {
  if (personId === undefined) return;
  const problem = editProblem(user, { personId });
  if (problem !== null) throw new Refused(problem);
  bulkSetAttribution([rowId], personId, at);
}

function named(row: Pick<TransactionRow, 'rawDescription' | 'displayDescription'>): string {
  return displayNameOf(row) || 'No name';
}

export async function loadPanelAction(rowId: number): Promise<{ row: PanelData } | { error: string }> {
  const user = await signedIn();
  if ('error' in user) return user;
  const row = id.safeParse(rowId).success ? panelData(rowId, user, new Date()) : null;
  return row === null ? { error: GONE_ERROR } : { row };
}

const rowEdit = z.object({
  rowId: id,
  categoryId: id.nullable().optional(),
  personId: id.nullable().optional(),
  kind: z.enum(['spending', 'transfer']).optional(),
  note: z.string().max(5000).optional(),
});

/** A category, person, kind or note on one transaction. The library decides what a self-only member may set. */
export async function saveRowAction(input: RowEditInput): Promise<RowSaved> {
  const user = await signedIn();
  if ('error' in user) return no(user.error);
  const parsed = rowEdit.safeParse(input);
  if (!parsed.success) return no(INVALID_ERROR);
  const { rowId, categoryId, ...rest } = parsed.data;
  if (getTransaction(rowId, user) === null) return no(GONE_ERROR);
  const at = new Date();

  // One that waits is answered as Review answers it, so its store remembers.
  if (categoryId !== undefined) {
    const done = pickForRows({ viewer: user, rowIds: [rowId], pick: { categoryId, ...rest }, at });
    if (!done.ok) return done;
    return done.skipped > 0 ? no(SPLIT_OR_TRANSFER_ERROR) : saved(user, rowId, at, done.changeIds);
  }
  const done = editRows({ viewer: user, rowIds: [rowId], edit: rest, at });
  return done.ok ? saved(user, rowId, at, [done.changeId]) : done;
}

const nextTimeInput = z.object({
  rowId: id,
  nextTime: z.discriminatedUnion('mode', [z.object({ mode: z.literal('ask') }), z.object({ mode: z.literal('file'), categoryId: id })]),
});

/** What the store of this purchase does from now on. */
export async function saveNextTimeAction(input: z.infer<typeof nextTimeInput>): Promise<RowSaved> {
  const user = await adult();
  if ('error' in user) return no(user.error);
  const parsed = nextTimeInput.safeParse(input);
  if (!parsed.success) return no(INVALID_ERROR);
  const { rowId, nextTime } = parsed.data;
  const row = getTransaction(rowId, user);
  if (row === null) return no(GONE_ERROR);
  const at = new Date();
  const done = setNextTime({ viewer: user, normalizedMerchant: row.normalizedMerchant, nextTime, at });
  return done.ok ? saved(user, rowId, at, [done.changeId]) : done;
}

/** "Keep filing as X": takes back the app's own switch to asking. */
export async function keepFilingAction(rowId: number): Promise<RowSaved> {
  const user = await adult();
  if ('error' in user) return no(user.error);
  const row = id.safeParse(rowId).success ? getTransaction(rowId, user) : null;
  if (row === null) return no(GONE_ERROR);
  const at = new Date();
  const key = storeMemory([row.normalizedMerchant]).get(row.normalizedMerchant)?.key ?? '';
  if (!keepFiling({ viewer: user, storeKey: key, at }).ok) return no('That store has been changed since. Pick what it does under Next time.');
  return saved(user, rowId, at, [newestChange(user.id)?.id ?? null]);
}

const billInput = z.object({ rowId: id, mark: z.enum(['recurring', 'not_recurring']) });

/** "Is this store a bill?", for every spelling the bank uses for it. The purchase itself does not change. */
export async function saveBillMarkAction(input: { rowId: number; mark: BillAnswer }): Promise<RowSaved> {
  const user = await adult();
  if ('error' in user) return no(user.error);
  const parsed = billInput.safeParse(input);
  if (!parsed.success) return no(INVALID_ERROR);
  const { rowId, mark } = parsed.data;
  const at = new Date();
  const row = panelData(rowId, user, at);
  if (row === null) return no(GONE_ERROR);
  if (row.store === null || row.bill === null) return no('This purchase does not say whether its store is a bill.');
  const { name, merchant } = row.store;
  const said = mark === 'recurring' ? `${name} is now under Bills.` : `${name} is not counted as a bill.`;
  const done = setBillMark({ viewer: user, text: merchant, mark, label: said, at });
  return done.ok ? saved(user, rowId, at, [done.changeId], `Saved. ${said}`) : done;
}

const partInput = z.object({
  rowId: id,
  to: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('loan'), itemId: id, amountCents: z.number().int().optional() }),
    z.object({ kind: z.literal('bill'), itemId: id, installmentId: id }),
    z.object({ kind: z.literal('unlink'), itemId: id }),
  ]),
  personId: id.nullable().optional(),
});

/** What it did to the loan, with what else happened said first. */
function savedOnLoan(first: string | null, input: Parameters<typeof whatItDid>[0]): string {
  const did = whatItDid(input);
  return first === null ? did : did.replace(/^Saved\./, () => `Saved. ${first}`);
}

/** Says which loan or bill a transaction pays, how much of it a loan takes, or that it pays none. */
export async function savePartAction(input: { rowId: number; to: PartOf; personId?: number | null }): Promise<RowSaved> {
  const user = await adult();
  if ('error' in user) return no(user.error);
  const parsed = partInput.safeParse(input);
  if (!parsed.success) return no(INVALID_ERROR);
  const { rowId, to, personId } = parsed.data;
  const row = getTransaction(rowId, user);
  if (row === null) return no(GONE_ERROR);
  const item = getWarrantyItem(to.itemId, user);
  if (item === null) return no('That bill or loan no longer exists.');
  const at = new Date();

  const done = together(() => {
    const before = captureBefore({ rowIds: [rowId] });
    withPerson(user, rowId, personId, at);
    let message = 'Saved';
    let what = to.kind === 'unlink' ? `${named(row)}: no longer part of` : `${named(row)}: part of`;
    if (to.kind === 'unlink') {
      if (!unlinkItemTransaction(to.itemId, rowId, user)) throw new Refused('That link is already gone.');
      // The loan gave the row its name; without the link a rename the household wrote applies again.
      applyRenameRules([rowId]);
    } else if (to.kind === 'bill') {
      const linked = assignTransactionToBill({ txnId: rowId, itemId: to.itemId, installmentId: to.installmentId, at });
      if (!linked.linked) throw new Refused(linked.reason ?? 'That payment could not be saved.');
    } else {
      // It is on one loan at a time, so another one takes it over.
      const left = (loanLinksForTransactions([rowId]).get(rowId) ?? []).filter((link) => link.itemId !== to.itemId);
      const from = left.map((link) => link.itemName).join(' and ');
      const partly = to.amountCents !== undefined && to.amountCents !== Math.abs(row.amountCents);
      if (left.length > 0) what = `${named(row)}: moved from ${from} to`;
      let changed = true;
      if (to.amountCents === undefined) changed = assignTransactionToLoan({ txnId: rowId, itemId: to.itemId, viewer: user, at }).linked;
      else {
        // The whole of it moves by itself. For a part it has to be off the other loan first; parts made by hand stay.
        if (partly && !transactionHasSplits(rowId)) {
          for (const { itemId } of left) if (!unassignTransactionFromLoan({ txnId: rowId, itemId, viewer: user, at })) throw new Refused(ON_ANOTHER_LOAN_ERROR);
        }
        setLoanPart({ txnId: rowId, itemId: to.itemId, amountCents: to.amountCents, viewer: user, at });
        // Only partly on it, the loan's name for the whole transaction is gone again.
        if (partly) what = `${named(getTransaction(rowId, user) ?? row)}: ${formatCents(to.amountCents)} on`;
      }
      const first = left.length === 0 ? null : `It is now on ${item.name} instead of ${from}.`;
      if (changed) message = savedOnLoan(first, { itemId: to.itemId, txnId: rowId, today: todayIso(at) });
    }
    return { message, changeId: recordChange({ userId: user.id, kind: 'part_of', label: `${what} ${item.name}`, before, at }) };
  }, 'Could not save that.');
  return 'error' in done ? no(done.error) : saved(user, rowId, at, [done.changeId], done.message);
}

const loanInput = z.object({
  rowId: id,
  name: z.string().trim().min(1, 'Give the loan a name.').max(80, 'Keep the loan name under 80 characters.'),
  direction: z.enum(LOAN_DIRECTIONS),
  personId: id.nullable().optional(),
});

/** Starts a loan with this transaction as its first entry. Undo or Unlink takes the transaction out again; the loan stays. */
export async function newLoanAction(input: z.infer<typeof loanInput>): Promise<RowSaved> {
  const user = await adult();
  if ('error' in user) return no(user.error);
  const parsed = loanInput.safeParse(input);
  if (!parsed.success) return no(parsed.error.issues[0]?.message ?? INVALID_ERROR);
  const { rowId, name, direction, personId } = parsed.data;
  const row = getTransaction(rowId, user);
  if (row === null) return no(GONE_ERROR);
  const at = new Date();
  const done = together(() => {
    const before = captureBefore({ rowIds: [rowId] });
    // First, because a loan belongs to the person of the purchase it starts from.
    withPerson(user, rowId, personId, at);
    const made = createLoanFromTransaction({ txnId: rowId, name, direction, at }, user);
    const label = `${named(row)}: part of ${made.name}`;
    const message = savedOnLoan(`${made.name} is now under Loans.`, { itemId: made.itemId, txnId: rowId, today: todayIso(at) });
    return { loanId: made.itemId, message, changeId: recordChange({ userId: user.id, kind: 'part_of', label, before, at }) };
  }, 'Could not create that loan.');
  if ('error' in done) return no(done.error);
  return { ...saved(user, rowId, at, [done.changeId], done.message), loanId: done.loanId };
}

const renameInput = z.object({ rowId: id, name: z.string().trim().max(200, 'Keep the name under 200 characters.'), all: z.boolean() });

/**
 * The name shown instead of the bank's text: on this transaction, or on everything from this store
 * now and later. An empty name goes back to what the bank wrote.
 */
export async function renameRowAction(input: z.infer<typeof renameInput>): Promise<RowSaved> {
  const user = await adult();
  if ('error' in user) return no(user.error);
  const parsed = renameInput.safeParse(input);
  if (!parsed.success) return no(parsed.error.issues[0]?.message ?? INVALID_ERROR);
  const { rowId, name, all } = parsed.data;
  const row = getTransaction(rowId, user);
  if (row === null) return no(GONE_ERROR);
  const merchant = row.normalizedMerchant;
  const everywhere = all && name !== '';
  if (everywhere && merchant === '') return no('The bank gave this purchase no name, so only this one can be renamed.');
  const at = new Date();

  const done = together(() => {
    const before = captureBefore({ rowIds: everywhere ? [rowId, ...merchantRowIds(merchant)] : [rowId], merchants: everywhere ? [merchant, name] : [] });
    // For all of them, a name typed on this one alone would otherwise stay.
    setTransactionDisplayName({ transactionId: rowId, displayDescription: everywhere || name === '' ? null : name, userId: user.id, at });
    if (everywhere) {
      const rule = upsertRenameRule({ pattern: merchant, matchType: 'exact', renameTo: name, userId: user.id, actorRole: user.role, at });
      if (!rule.ok) throw new Refused(ruleOwnedError(rule.ownerName, user));
    }
    const label = name === '' ? `${named(row)}: shows the bank’s name again` : `${named(row)}: named ${name}${everywhere ? ', every time' : ''}`;
    return { changeId: recordChange({ userId: user.id, kind: 'rename', label, before, at }) };
  }, 'Could not save that name.');
  return 'error' in done ? no(done.error) : saved(user, rowId, at, [done.changeId]);
}

const undoInput = z.object({ changeIds: z.array(id).min(1).max(100), rowId: id.nullable() });

/** Takes back one press, in the panel or the bulk bar. Only ever the signed-in person's own changes. */
export async function undoAction(input: { changeIds: number[]; rowId: number | null }): Promise<RowSaved> {
  const user = await signedIn();
  if ('error' in user) return no(user.error);
  const parsed = undoInput.safeParse(input);
  if (!parsed.success) return no(INVALID_ERROR);
  const { changeIds, rowId } = parsed.data;
  const at = new Date();
  const done = undoChanges({ viewer: user, changeIds, now: at });
  if (!done.ok) return done;
  revalidateTransactionPages();
  // A self-only member has no Review for it to be back in.
  const message = rowId !== null && done.back.includes(rowId) && !isSelfScoped(user) ? 'Undone. It is back in Review.' : 'Undone.';
  return { ok: true, message, changeIds: [], at: nowIso(at), row: rowId === null ? null : panelData(rowId, user, at) };
}

const rowsEdit = z.object({
  rowIds: z.array(id).min(1, 'Tick at least one transaction.').max(MAX_ROWS),
  categoryId: id.optional(),
  personId: id.nullable().optional(),
  nextTime: z.enum(['file', 'ask']).optional(),
  kind: z.enum(['spending', 'transfer']).optional(),
  note: z.string().max(5000).optional(),
  loanId: id.optional(),
});

/** One answer for every ticked transaction. Undo takes all of it back together. */
export async function saveRowsAction(input: RowsEditInput): Promise<RowsSaved> {
  const user = await adult();
  if ('error' in user) return no(user.error);
  const parsed = rowsEdit.safeParse(input);
  if (!parsed.success) return no(parsed.error.issues[0]?.message ?? INVALID_ERROR);
  const { rowIds: asked, ...pick } = parsed.data;
  // Ids come from a list that may be out of date: what is gone is left out and said.
  const known = transactionOwners([...new Set(asked)]);
  const rowIds = [...new Set(asked)].filter((one) => known.has(one));

  const done = together(() => pickForRows({ viewer: user, rowIds, pick, at: new Date() }), 'Could not save that.');
  if ('error' in done) return no(done.error);
  if (done.changeIds.length === 0) return no(NO_EDIT_ERROR);

  revalidateTransactionPages();
  const { changed, skipped, changeIds } = done;
  if (Object.keys(parsed.data).every((key) => key === 'rowIds' || key === 'nextTime')) {
    return { ok: true, message: 'Their stores ask from now on', changeIds };
  }
  const message = `${count(changed)} changed`;
  return { ok: true, message: skipped === 0 ? message : `${message}, ${skipped} left as ${skipped === 1 ? 'it was' : 'they were'}`, changeIds };
}

function count(many: number): string {
  return `${many} transaction${many === 1 ? '' : 's'}`;
}
