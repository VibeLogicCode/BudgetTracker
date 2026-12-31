import type { ItemLedgerRow } from '@/lib/loans';
import type { Ledger } from '@/lib/loans/ledger';
import { isLoanRepayment, type LoanDirection } from '@/lib/warranty/constants';

export interface PaymentSplit {
  date: string;
  paymentCents: number;
  interestCents: number;
  principalCents: number;
}

/** How much of each payment went to interest, as the ledger says it: what was on the loan that day. */
export function paymentSplits(ledger: Ledger): PaymentSplit[] {
  return ledger.rows
    .filter((row) => row.kind === 'payment')
    .map((row) => {
      const paymentCents = row.paymentCents ?? 0;
      const interestCents = row.detail?.paidToInterestCents ?? 0;
      return { date: row.date, paymentCents, interestCents, principalCents: paymentCents - interestCents };
    });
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
