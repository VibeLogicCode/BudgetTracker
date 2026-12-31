'use server';

import { createHash } from 'node:crypto';
import { headers } from 'next/headers';
import { getDb } from '@/db/client';
import { warrantyReceipts } from '@/db/schema';
import { transactionAccountError } from '@/lib/accounts';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser, type SessionUser } from '@/lib/auth/session';
import { setLastAccountId } from '@/lib/auth/users';
import { canActOnOwner, isSelfScoped, NOT_YOURS_ERROR, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { nowIso } from '@/lib/clock';
import { dayLabel, isIsoDate, todayIso } from '@/lib/dates';
import {
  assignTransactionToLoan,
  attachStatementReceipt,
  countInterestFrom,
  itemLedger,
  loanOnDay,
  rememberStatementCsvColumns,
  restoreLoanAnchor,
  retractLoanAnchor,
  setAfterBalance,
  setLoanAnchor,
  whatItDid,
  type ItemLedgerRow,
} from '@/lib/loans';
import { formatCents, parseAmountToCents } from '@/lib/money';
import { transactionHasSplits } from '@/lib/splits';
import { createManualTransaction, deleteTransaction, getTransaction } from '@/lib/transactions';
import { isLoanRepayment, loanTransactionName } from '@/lib/warranty/constants';
import { getWarrantyItem, type WarrantyItemRow } from '@/lib/warranty/items';
import { writeReceiptFile } from '@/lib/warranty/receipts';
import { sniffReceiptType } from '@/lib/warranty/sniff';
import { failure, idField, ITEM_GONE, revalidateAll, str, type WarrantyActionState } from './action-parts';

/** `from` is the day it counted from before, which is what an Undo needs. */
export interface CountFromState extends WarrantyActionState {
  from?: string;
}

/** What was deleted, as the fields that record it again. */
export interface DeletedState extends WarrantyActionState {
  was?: Record<string, string | number>;
}

const NOT_COME_YET = 'That day has not come yet.';
const NOT_ON_LOAN = 'That payment is no longer part of this loan.';

/** The checks every action here starts with, origin first. */
async function loanFor(formData: FormData): Promise<{ error: string } | { user: SessionUser; item: WarrantyItemRow }> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const id = idField.safeParse(formData.get('itemId'));
  if (!id.success) return { error: 'Invalid request.' };
  const item = getWarrantyItem(id.data, user);
  if (item === null) return { error: ITEM_GONE };
  return { user, item };
}

/** A day something happened on this loan, or why it cannot be one. */
function dayProblem(day: string, item: WarrantyItemRow, missing: string, isUndo = false): string | null {
  const today = todayIso();
  if (!isIsoDate(day)) return missing;
  if (day > today) return NOT_COME_YET;
  // One that was there before the start day was put right comes back all the same.
  if (isUndo) return null;
  return day < item.purchaseDate ? `The loan started on ${dayLabel(item.purchaseDate, today)}. Pick that day or a later one.` : null;
}

interface Payment {
  accountId: number;
  date: string;
  /** In the transaction's own sign: money out is negative. */
  amountCents: number;
  note: string | null;
  afterBalance: boolean;
}

function readPayment(formData: FormData, item: WarrantyItemRow, user: SessionUser): Payment | { error: string } {
  if (item.kind !== 'loan') return { error: 'Only a loan takes payments this way.' };
  const accountId = idField.safeParse(formData.get('accountId'));
  if (!accountId.success) return { error: 'Choose an account.' };
  // v1.58.1: the account is checked the way the quick-add form checks it.
  const refused = transactionAccountError(accountId.data, user);
  if (refused !== null) return { error: refused };

  const what = str(formData, 'what');
  if (what !== 'payment' && what !== 'more') return { error: 'Invalid request.' };
  const cents = Math.abs(parseAmountToCents(str(formData, 'amount').trim()) ?? 0);
  if (cents === 0) return { error: 'Enter how much it was.' };
  const date = str(formData, 'paidOn').trim();
  const wrong = dayProblem(date, item, 'Enter the day it happened.', formData.get('undo') !== null);
  if (wrong !== null) return { error: wrong };

  const note = str(formData, 'note').trim().slice(0, 500);
  return {
    accountId: accountId.data,
    date,
    amountCents: isLoanRepayment(item.loanDirection, -cents) === (what === 'payment') ? -cents : cents,
    note: note.length === 0 ? null : note,
    // One that is typed in after a balance of the same day is news, unless the person says it is in there.
    afterBalance: formData.get('inBalance') === null,
  };
}

/**
 * Writes the transaction and puts it on the loan. A loan payment is spending (MUST-13.2), so it is an
 * ordinary transaction that budgets and reports see too, never a row only the loan knows about.
 */
function savePayment(user: SessionUser, item: WarrantyItemRow, payment: Payment, keep: { categoryId: number | null; personId: number | null }): number {
  const txnId = createManualTransaction({
    accountId: payment.accountId,
    date: payment.date,
    description: loanTransactionName(item.loanDirection, item.name, payment.amountCents),
    amountCents: payment.amountCents,
    categoryId: keep.categoryId,
    attributedUserId: keep.personId,
    isShared: keep.personId === null,
    notes: payment.note,
    userId: user.id,
    actorRole: user.role,
  });
  const { afterBalance } = payment;
  // A name on this loan may have found it first, and that link knows nothing of the balance.
  if (!assignTransactionToLoan({ txnId, itemId: item.id, viewer: user, afterBalance }).linked) {
    setAfterBalance({ itemId: item.id, txnId, after: afterBalance, viewer: user });
  }
  return txnId;
}

/** Records money that moved on a loan and that no bank will send: cash, or from before the first import. */
export async function recordLoanPaymentAction(_prev: WarrantyActionState, formData: FormData): Promise<WarrantyActionState> {
  const on = await loanFor(formData);
  if ('error' in on) return on;
  const { user, item } = on;
  const payment = readPayment(formData, item, user);
  if ('error' in payment) return payment;
  const category = idField.safeParse(formData.get('categoryId'));

  try {
    // An Undo says whose it was, which can be nobody's in particular.
    const person = idField.safeParse(formData.get('personId'));
    const personId = formData.get('undo') === null ? item.ownerUserId : person.success ? person.data : null;
    const keep = { categoryId: category.success ? category.data : null, personId };
    const txnId = getDb().transaction(() => savePayment(user, item, payment, keep));
    setLastAccountId(user.id, payment.accountId);
    revalidateAll(item.id);
    return { message: whatItDid({ itemId: item.id, txnId, today: todayIso() }) };
  } catch (error) {
    return failure(error, 'That was not saved.');
  }
}

/** A payment on this loan that somebody typed in, so that it is theirs to change or take out again. */
function typedPayment(formData: FormData, item: WarrantyItemRow, user: SessionUser): ItemLedgerRow | { error: string } {
  const txnId = idField.safeParse(formData.get('txnId'));
  const row = txnId.success ? itemLedger(item.id, user).rows.find((one) => one.txnId === txnId.data) : undefined;
  if (row === undefined) return { error: NOT_ON_LOAN };
  return row.typed ? row : { error: 'That one can only be unlinked here.' };
}

/**
 * Changes a payment that was typed in. The amount of a transaction never changes in this app, so the old
 * one goes and a new one takes its place, with its category and its person.
 */
export async function changeLoanPaymentAction(_prev: WarrantyActionState, formData: FormData): Promise<WarrantyActionState> {
  const on = await loanFor(formData);
  if ('error' in on) return on;
  const { user, item } = on;
  const row = typedPayment(formData, item, user);
  if ('error' in row) return row;
  const was = getTransaction(row.txnId, user);
  if (was === null) return { error: NOT_ON_LOAN };
  if (transactionHasSplits(row.txnId)) return { error: 'That transaction is split into parts. Undo the split in Transactions first.' };
  const payment = readPayment(formData, item, user);
  if ('error' in payment) return payment;

  try {
    const txnId = getDb().transaction(() => {
      const gone = deleteTransaction({ txnId: row.txnId, userId: user.id, viewer: user });
      if ('error' in gone) throw new Error(gone.error);
      return savePayment(user, item, payment, { categoryId: was.categoryId, personId: was.attributedUserId });
    });
    revalidateAll(item.id);
    return { message: whatItDid({ itemId: item.id, txnId, today: todayIso() }) };
  } catch (error) {
    return failure(error, 'That was not saved.');
  }
}

export async function deleteLoanPaymentAction(_prev: DeletedState, formData: FormData): Promise<DeletedState> {
  const on = await loanFor(formData);
  if ('error' in on) return on;
  const { user, item } = on;
  const row = typedPayment(formData, item, user);
  if ('error' in row) return row;
  const was = getTransaction(row.txnId, user);
  const split = transactionHasSplits(row.txnId);

  try {
    const gone = deleteTransaction({ txnId: row.txnId, userId: user.id, viewer: user });
    if ('error' in gone) return gone;
  } catch (error) {
    return failure(error, 'That was not deleted.');
  }
  revalidateAll(item.id);
  return {
    message: 'Payment deleted. It is gone from Transactions too.',
    // Part of a transaction, or one in parts, would not come back as it was.
    ...(was === null || split
      ? {}
      : {
          was: {
            undo: 'on',
            itemId: item.id,
            accountId: row.accountId,
            personId: was.attributedUserId ?? '',
            what: isLoanRepayment(item.loanDirection, row.wholeCents) ? 'payment' : 'more',
            amount: (Math.abs(row.wholeCents) / 100).toFixed(2),
            paidOn: row.date,
            note: row.notes ?? '',
            ...(row.afterBalance ? {} : { inBalance: 'on' }),
            ...(was.categoryId === null ? {} : { categoryId: was.categoryId }),
          },
        }),
  };
}

/** Says whether a payment came before or after the balance typed in for the same day. */
export async function placeLoanPaymentAction(_prev: WarrantyActionState, formData: FormData): Promise<WarrantyActionState> {
  const on = await loanFor(formData);
  if ('error' in on) return on;
  const { user, item } = on;
  const txnId = idField.safeParse(formData.get('txnId'));
  if (!txnId.success) return { error: 'Invalid request.' };
  try {
    if (!setAfterBalance({ itemId: item.id, txnId: txnId.data, after: str(formData, 'after') === '1', viewer: user })) return { error: NOT_ON_LOAN };
  } catch (error) {
    return failure(error, 'That was not saved.');
  }
  revalidateAll(item.id);
  return { message: whatItDid({ itemId: item.id, txnId: txnId.data, today: todayIso() }) };
}

/**
 * Puts a balance in for a day: what somebody read off a statement, or what two people agree on. It is one
 * line in the loan's history, and what is owed counts from the newest. A file only ever fills the form
 * in: a person confirmed the number that arrives here.
 */
export async function checkBalanceAction(_prev: WarrantyActionState, formData: FormData): Promise<WarrantyActionState> {
  const on = await loanFor(formData);
  if ('error' in on) return on;
  const { user, item } = on;
  if (!canActOnOwner(item.ownerUserId, user)) return { error: NOT_YOURS_ERROR };
  if (item.kind !== 'loan') return { error: 'Only a loan has a balance to check.' };

  const asOfDate = str(formData, 'asOfDate').trim();
  const wrong = dayProblem(asOfDate, item, 'Enter the day of the balance.');
  if (wrong !== null) return { error: wrong };
  const balanceCents = parseAmountToCents(str(formData, 'balance').trim());
  if (balanceCents === null) return { error: 'Enter the balance.' };

  /*
    S4. A PDF is kept with the loan as the evidence behind the figure; a spreadsheet is only read. Where
    the figures came from is said by the form, not guessed from the file: a scanned statement is kept too,
    and its figures were typed.
  */
  const uploaded = formData.get('statement');
  const statement = formData.get('keepStatement') !== null && uploaded instanceof File && uploaded.size > 0 ? uploaded : null;
  const claimed = str(formData, 'prefilledFrom');
  const note = str(formData, 'note').trim().slice(0, 500);
  const columns = readStatementColumns(formData);

  let saved: ReturnType<typeof setLoanAnchor>;
  try {
    saved = setLoanAnchor({
      itemId: item.id,
      asOfDate,
      balanceCents: Math.abs(balanceCents),
      source: 'reconcile',
      actorUserId: user.id,
      leavesOutInterest: formData.get('leavesOutInterest') !== null,
      isCorrection: formData.get('change') !== null,
      note: note.length === 0 ? null : note,
      prefilledFrom: claimed === 'pdf' || claimed === 'csv' ? claimed : null,
    });
    // S3. Remembered once a person has saved with it, so one that was only tried is not offered next time.
    if (columns !== null) rememberStatementCsvColumns(item.id, columns);
  } catch (error) {
    return failure(error, 'That balance was not saved.');
  }

  // A10: the file after the figures, never before. A refused save must not leave a file nothing points at.
  let kept = '';
  if (statement !== null) {
    try {
      const receiptId = await storeStatement(item.id, statement);
      if (receiptId === null) kept = ' The file was not kept: it is not a PDF.';
      else attachStatementReceipt(saved.anchorId, receiptId);
    } catch (error) {
      kept = ' The file could not be kept. Add it under Documents.';
      console.error('[loans] could not keep the statement file', error);
    }
  }

  revalidateAll(item.id);
  return { message: `Balance saved.${balanceWords(item.id, asOfDate, saved.differenceCents)}${kept}` };
}

function balanceWords(itemId: number, day: string, gap: number | null): string {
  const { newerOn } = loanOnDay(itemId, day);
  if (newerOn !== null) return ` The one of ${dayLabel(newerOn, todayIso())} is newer, so what is owed today still counts from that.`;
  if (gap === null) return '';
  return gap === 0 ? ' The app had the same.' : ` It is ${formatCents(Math.abs(gap))} ${gap > 0 ? 'more' : 'less'} than the app had.`;
}

/**
 * S4. Stores an uploaded statement as one of the loan's documents, the way a receipt upload is stored: a
 * name of the server's own, the digest and the size (MUST-4.2). Null when the bytes do not read as a PDF,
 * and nothing is stored then.
 */
async function storeStatement(itemId: number, file: File): Promise<number | null> {
  const buffer = Buffer.from(await file.arrayBuffer());
  if (sniffReceiptType(buffer) !== 'application/pdf') return null;
  const storedFilename = writeReceiptFile(buffer, 'application/pdf');
  return getDb()
    .insert(warrantyReceipts)
    .values({
      warrantyItemId: itemId,
      originalFilename: file.name.slice(0, 200),
      storedFilename,
      mime: 'application/pdf',
      sizeBytes: buffer.byteLength,
      sha256: createHash('sha256').update(buffer).digest('hex'),
      ocrStatus: 'pending',
      createdAt: nowIso(),
    })
    .returning({ id: warrantyReceipts.id })
    .get().id;
}

/** S3. Which column of a spreadsheet was the date and which the balance, as stored JSON. */
function readStatementColumns(formData: FormData): string | null {
  const date = str(formData, 'columnDate').trim();
  const balance = str(formData, 'columnBalance').trim();
  return date.length === 0 || balance.length === 0 ? null : JSON.stringify({ date, balance, interest: null });
}

/** The two halves of one press: a balance taken out of the history, and the Undo that puts it back. */
export async function deleteBalanceAction(_prev: WarrantyActionState, formData: FormData): Promise<WarrantyActionState> {
  const on = await loanFor(formData);
  if ('error' in on) return on;
  const { user, item } = on;
  if (!canActOnOwner(item.ownerUserId, user)) return { error: NOT_YOURS_ERROR };
  const anchorId = idField.safeParse(formData.get('anchorId'));
  if (!anchorId.success) return { error: 'Invalid request.' };
  try {
    const done = retractLoanAnchor({ itemId: item.id, anchorId: anchorId.data, actorUserId: user.id });
    if (done === 'gone') return { error: 'That balance has already been deleted.' };
    if (done === 'only') return { error: 'This is the only balance here, and the loan counts from it. Change it instead.' };
  } catch (error) {
    return failure(error, 'That balance was not deleted.');
  }
  revalidateAll(item.id);
  return { message: 'Balance deleted.' };
}

export async function restoreBalanceAction(_prev: WarrantyActionState, formData: FormData): Promise<WarrantyActionState> {
  const on = await loanFor(formData);
  if ('error' in on) return on;
  const { user, item } = on;
  if (!canActOnOwner(item.ownerUserId, user)) return { error: NOT_YOURS_ERROR };
  const anchorId = idField.safeParse(formData.get('anchorId'));
  if (!anchorId.success) return { error: 'Invalid request.' };
  try {
    if (!restoreLoanAnchor({ itemId: item.id, anchorId: anchorId.data })) return { error: 'That balance is already there.' };
  } catch (error) {
    return failure(error, 'That balance could not be put back.');
  }
  revalidateAll(item.id);
  return { message: 'The balance is back.' };
}

/** Makes a loan's interest count from an earlier day than the one its first rate was given, or back. */
export async function countInterestFromAction(_prev: CountFromState, formData: FormData): Promise<CountFromState> {
  const on = await loanFor(formData);
  if ('error' in on) return on;
  const { user, item } = on;
  const day = str(formData, 'day');
  if (!isIsoDate(day) || item.kind !== 'loan') return { error: 'Invalid request.' };
  const today = todayIso();
  if (day > today) return { error: NOT_COME_YET };

  try {
    const from = countInterestFrom({ itemId: item.id, day, actorUserId: user.id });
    if (from === null) return { error: 'Nothing changed. Reload the page to see the day it counts from now.' };
    revalidateAll(item.id);
    return { message: `Interest is counted from ${dayLabel(day, today)} now.`, ...(from > today ? {} : { from }) };
  } catch (error) {
    return failure(error, 'That was not saved.');
  }
}
