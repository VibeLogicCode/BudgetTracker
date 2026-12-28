import { dayLabel } from '@/lib/dates';
import type { ReviewRow } from '@/lib/review';
import { money } from '../words';

export const plural = (count: number, one: string): string => `${count.toLocaleString('en-CA')} ${one}${count === 1 ? '' : 's'}`;

/** `−$12.50 on Mar 9`: which purchase a button is about, where the button's own words repeat down a list. */
export const which = (row: ReviewRow, today: string): string => `${money(row.amountCents)} on ${dayLabel(row.date, today)}`;

/** What to say when somebody else got there first. */
export const lateWords = (count: number): string =>
  count === 1 ? '1 was already filed or deleted, so it was left alone.' : `${count} were already filed or deleted, so they were left alone.`;
