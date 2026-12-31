import { dayLabel, monthLabel } from '@/lib/dates';
import { formatRateBps } from '@/lib/money';
import type { InterestBasis } from '@/lib/loans/interest';
import type { ItemKind, LoanDirection } from '@/lib/warranty/constants';

/** "4.65%", and "5%" for a round one. */
export const rateWords = (bps: number) => `${Number(formatRateBps(bps))}%`;

const percentWords = (fraction: number) => `${Math.round(fraction * 100)}% paid off`;

/** "44% paid off, done by May 2046", or as much of it as is known. */
export function payoffWords(fraction: number | null, payoffMonth: string | null): string {
  const done = payoffMonth === null ? null : `done by ${monthLabel(payoffMonth)}`;
  const line = [fraction === null ? null : percentWords(fraction), done].filter((part) => part !== null).join(', ');
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/** The line under the figure on a loan's page: "44% paid off. Done by May 2046 at 4.65%." */
export function loanWords({
  fraction,
  payoffMonth,
  rateBps,
  basis,
}: {
  fraction: number | null;
  payoffMonth: string | null;
  rateBps: number | null;
  basis: InterestBasis | null;
}): string {
  const free = basis === 'none';
  const rate = free || rateBps === null ? null : `${rateWords(rateBps)}${basis === 'per_month' ? ' a month' : ''}`;
  const lines: string[] = [];
  if (fraction !== null) lines.push(percentWords(fraction));
  if (payoffMonth !== null) lines.push(`Done by ${monthLabel(payoffMonth)}${rate === null ? '' : ` at ${rate}`}`);
  else if (rate !== null) lines.push(`The rate is ${rate}`);
  if (free) lines.push('No interest');
  return lines.map((line) => `${line}.`).join(' ');
}

/** When cover ends, read on `today`. */
export function endsWords(item: { isLifetime: boolean; expiryDate: string | null }, today: string): string {
  if (item.isLifetime) return 'Lifetime';
  if (item.expiryDate === null) return 'No end date';
  return `${item.expiryDate < today ? 'Ended' : 'Ends'} ${dayLabel(item.expiryDate, today)}`;
}

/** "3rd", for a day of the month. */
export function ordinal(day: number): string {
  const tens = day % 100;
  const last = tens >= 11 && tens <= 13 ? 0 : day % 10;
  return `${day}${last === 1 ? 'st' : last === 2 ? 'nd' : last === 3 ? 'rd' : 'th'}`;
}

/** "10th of each month, the day it started": when a loan's interest is added. */
export function addedOn(day: number, isStart = false): string {
  if (day === 31 && !isStart) return 'Last day of each month';
  return `${ordinal(day)} of each month${isStart ? ', the day it started' : ''}`;
}

/** The names of the facts that every kind of item has, in that kind's own words. */
export interface FactWords {
  payee: string;
  started: string;
  ends: string;
  /** For the field that takes a number of months. */
  length: string;
  noEnd: string;
}

export function factWords(kind: ItemKind, direction: LoanDirection = 'owed'): FactWords {
  if (kind === 'warranty') return { payee: 'Store', started: 'Bought', ends: 'Ends', length: 'Lasts, in months', noEnd: 'Lifetime' };
  if (kind === 'loan') {
    return {
      payee: direction === 'lent' ? 'Borrower' : 'Lender',
      started: 'Started',
      ends: 'Term ends',
      length: 'Term, in months',
      noEnd: 'No set term',
    };
  }
  return {
    payee: 'Paid to',
    started: 'Started',
    ends: kind === 'subscription' ? 'Cancel by' : 'Ends',
    length: 'Runs for, in months',
    noEnd: 'No end date',
  };
}
