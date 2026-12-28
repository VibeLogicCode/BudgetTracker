'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { transactionAccountError } from '@/lib/accounts';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { setLastAccountId } from '@/lib/auth/users';
import { canActOnOwner, isSelfScoped, NOT_YOURS_ERROR, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { billsFor } from '@/lib/bills-list';
import { UNDO_EXPIRED_ERROR, UNDO_MINUTES, UNDO_NOTHING_ERROR } from '@/lib/changes';
import { nowIso } from '@/lib/clock';
import { isIsoDate, todayIso } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { itemHref } from '@/lib/item-links';
import { formatCents } from '@/lib/money';
import { PLACES } from '@/lib/places';
import { deleteTransaction } from '@/lib/transactions';
import {
  BILL_ARCHIVED_CATEGORY_NOTE,
  findInstallmentItem,
  INSTALLMENT_DUE_SOON_DAYS,
  listInstallments,
  markInstallmentPaid,
  recordInstallmentPayment,
  typedPaymentOf,
  undoInstallmentPaid,
} from '@/lib/warranty/installments';
import { getWarrantyItem } from '@/lib/warranty/items';
import { z } from '@/lib/zod';

export interface PayState {
  error?: string;
  message?: string;
  /** What an Undo needs: the due date, and the transaction when one was added with it. */
  installmentId?: number;
  txnId?: number;
}

const GONE = 'That due date no longer exists.';
const ALREADY_PAID = 'That one is already marked paid.';
const idField = z.coerce.number().int().positive();

function revalidatePaid(itemId: number): void {
  for (const place of [PLACES.bills, PLACES.home, PLACES.transactions, PLACES.budget, PLACES.reports]) revalidatePath(place.href);
  revalidatePath(itemHref(itemId));
}

/**
 * Marks one due date of a bill paid. The bank usually sends the payment by itself, so a transaction
 * is added only when the person asks for one.
 */
export async function markBillPaidAction(_prev: PayState, formData: FormData): Promise<PayState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const id = idField.safeParse(formData.get('installmentId'));
  if (!id.success) return { error: 'Invalid request.' };
  const target = findInstallmentItem(id.data);
  const item = target === null ? null : getWarrantyItem(target.itemId, user);
  if (target === null || item === null) return { error: GONE };

  const today = todayIso(new Date(), readEnv().tz);
  const due = listInstallments(item.id, today, INSTALLMENT_DUE_SOON_DAYS).find((row) => row.id === id.data);
  if (due === undefined) return { error: GONE };
  if (due.paidAt !== null) return { error: ALREADY_PAID };

  const paidOn = String(formData.get('paidOn') ?? '').trim();
  if (!isIsoDate(paidOn)) return { error: 'Enter the day it was paid.' };
  if (paidOn > today) return { error: 'The day it was paid cannot be after today.' };

  if (formData.get('addTransaction') === null) {
    // Noon, so the day reads the same in every time zone a household lives in.
    if (!markInstallmentPaid(id.data, paidOn === today ? nowIso() : `${paidOn}T12:00:00.000Z`)) return { error: GONE };
    revalidatePaid(item.id);
    return { message: `${item.name} marked paid.`, installmentId: id.data };
  }

  // It writes a transaction in the owner's name, so it is the owner's or an admin's to do.
  if (!canActOnOwner(target.ownerUserId, user)) return { error: NOT_YOURS_ERROR };
  const accountId = idField.safeParse(formData.get('accountId'));
  if (!accountId.success) return { error: 'Choose the account it was paid from.' };
  const refused = transactionAccountError(accountId.data, user);
  if (refused !== null) return { error: refused };

  const asTransfer = billsFor({ today, ownerUserId: null, viewer: user }).paidByTransfer.has(item.id);
  const result = recordInstallmentPayment({
    installmentId: id.data,
    accountId: accountId.data,
    userId: user.id,
    today: paidOn,
    actorRole: user.role,
    asTransfer,
  });
  if (!result.ok) {
    if (result.reason === 'gone') return { error: GONE };
    if (result.reason === 'no_account') return { error: 'Choose the account it was paid from.' };
    if (result.reason === 'rule_owned') return { error: result.error };
    if (result.reason === 'linked_elsewhere') {
      return { error: 'A loan takes payments that look like this one, so nothing was added. Mark it paid without a transaction.' };
    }
    return { error: ALREADY_PAID };
  }
  setLastAccountId(user.id, accountId.data);
  revalidatePaid(item.id);
  const message = `${item.name} marked paid, and a ${formatCents(due.amountCents)} ${asTransfer ? 'transfer' : 'transaction'} added.`;
  return {
    message: result.categoryLeftForReview ? `${message} ${BILL_ARCHIVED_CATEGORY_NOTE}` : message,
    installmentId: id.data,
    txnId: result.transactionId,
  };
}

/** Takes back a mark made a moment ago, together with the transaction it added. */
export async function undoBillPaidAction(_prev: PayState, formData: FormData): Promise<PayState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const id = idField.safeParse(formData.get('installmentId'));
  if (!id.success) return { error: 'Invalid request.' };
  const target = findInstallmentItem(id.data);
  const item = target === null ? null : getWarrantyItem(target.itemId, user);
  if (item === null) return { error: GONE };
  const due = listInstallments(item.id, todayIso(), INSTALLMENT_DUE_SOON_DAYS).find((row) => row.id === id.data);
  if (due === undefined || due.paidAt === null) return { error: UNDO_NOTHING_ERROR };

  if (due.paidTxnId === null) {
    undoInstallmentPaid(id.data);
  } else {
    // Only the transaction this very mark added. One the bank sent is not this Undo's to delete.
    const asked = idField.safeParse(formData.get('txnId'));
    const typed = typedPaymentOf(id.data);
    if (!asked.success || typed === null || typed.txnId !== asked.data) return { error: UNDO_NOTHING_ERROR };
    if (Date.now() > Date.parse(typed.addedAt) + UNDO_MINUTES * 60_000) return { error: UNDO_EXPIRED_ERROR };
    const deleted = deleteTransaction({ txnId: typed.txnId, userId: user.id, viewer: user });
    if ('error' in deleted) return deleted;
  }
  revalidatePaid(item.id);
  return { message: `${item.name} is not marked paid any more.` };
}
