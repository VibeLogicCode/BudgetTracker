import type { InterestBasis } from '@/lib/loans/interest';
import { LOAN_DIRECTION_LABELS, type LoanDirection } from '@/lib/warranty/constants';

/** The answers to "Who owes", in the order every form gives them. */
export const WHO_OWES: readonly { value: LoanDirection; label: string }[] = (['lent', 'owed'] as const).map((value) => ({
  value,
  label: LOAN_DIRECTION_LABELS[value],
}));

export type LoanKind = 'people' | 'credit' | 'mortgage' | 'bank';

/**
 * The kinds of loan a person can name. Asked once, when a loan is added, to settle the two things
 * nobody knows the words for: how the rate is charged, and the day interest is added. Not stored.
 */
export const LOAN_KINDS: readonly {
  value: LoanKind;
  label: string;
  basis: InterestBasis;
  /** Interest is added on the day of the regular payment, so what is owed is known as of the last one. */
  byPayment: boolean;
}[] = [
  { value: 'people', label: 'Between people', basis: 'apr_daily', byPayment: false },
  { value: 'credit', label: 'Line of credit', basis: 'apr_daily', byPayment: false },
  { value: 'mortgage', label: 'Mortgage', basis: 'apr_semiannual', byPayment: true },
  { value: 'bank', label: 'Car or bank loan', basis: 'apr_monthly', byPayment: true },
];

/** Whether what is in the rate box is a rate that charges something. "6.5%" is, as the save reads it. */
export const isRate = (typed: string): boolean => Number(typed.trim().replace(/\s*%$/, '')) > 0;

export const rateLabel = (basis: string): string => `Interest, % a ${basis === ('per_month' satisfies InterestBasis) ? 'month' : 'year'}`;
