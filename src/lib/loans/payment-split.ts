import type { ItemLedgerRow } from '@/lib/loans';
import type { Ledger } from '@/lib/loans/ledger';
import { isLoanRepayment, type LoanDirection } from '@/lib/warranty/constants';

export interface PaymentSplit {
  date: string;
  paymentCents: number;
  interestCents: number;
  principalCents: number;
}

/**
 * How much of each payment went to interest. The ledger only says it per period, so a period's
 * interest is taken from its payments in the order they were made, the way a lender does.
 *
 * The running period is measured against the interest of the whole of it, not the days so far:
 * otherwise the same payment would read differently every morning until the period closes.
 */
export function paymentSplits(ledger: Ledger): PaymentSplit[] {
  const splits: PaymentSplit[] = [];
  let waiting: { date: string; paymentCents: number }[] = [];
  let unpaidInterest = 0;

  const settle = (toInterest: number) => {
    let left = toInterest;
    for (const payment of waiting) {
      const interestCents = Math.min(left, payment.paymentCents);
      left -= interestCents;
      splits.push({ ...payment, interestCents, principalCents: payment.paymentCents - interestCents });
    }
    waiting = [];
  };

  for (const row of ledger.rows) {
    if (row.kind === 'payment') waiting.push({ date: row.date, paymentCents: row.paymentCents ?? 0 });
    if (row.kind !== 'interest') continue;
    const paid = row.detail?.paidToInterestCents ?? 0;
    unpaidInterest += (row.interestCents ?? 0) - paid;
    settle(paid);
  }
  settle(unpaidInterest + ledger.interestThisPeriodCents);
  return splits;
}

/** A linked payment with its split, or with nulls where the loan's interest was not being worked out. */
export type LoanPaymentLine = ItemLedgerRow & { interestCents: number | null; principalCents: number | null };

/** Payments from before the newest statement have no split: that statement already holds them. */
export function loanPaymentLines(rows: readonly ItemLedgerRow[], ledger: Ledger | null, direction: LoanDirection): LoanPaymentLine[] {
  const open = ledger === null ? [] : paymentSplits(ledger);
  const take = (row: ItemLedgerRow): PaymentSplit | null => {
    const sameDay = open.filter((split) => split.date === row.date);
    const found = sameDay.find((split) => split.paymentCents === Math.abs(row.amountCents)) ?? sameDay[0];
    if (found === undefined) return null;
    open.splice(open.indexOf(found), 1);
    return found;
  };
  return rows.map((row) => {
    const split = isLoanRepayment(direction, row.amountCents) ? take(row) : null;
    return { ...row, interestCents: split?.interestCents ?? null, principalCents: split?.principalCents ?? null };
  });
}
