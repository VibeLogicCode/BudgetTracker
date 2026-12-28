import { formatCents } from '@/lib/money';
import { wholeDollars } from '../bills/words';

/** A figure on this page, in whole dollars: "$1,240", or "−$20" where refunds beat the spending. */
export const dollars = (cents: number): string => wholeDollars(cents).replace('-', '−');

/** A budget as somebody typed it: cents only when there are any. */
export const exactly = (cents: number): string => formatCents(cents).replace(/\.00$/, '');

/** The same, as the text of its field. */
export const asField = (cents: number | null): string => (cents === null ? '' : exactly(cents).replace(/[$,]/g, ''));

/** How far past its budget a row is. Under half a dollar is not past it: it would read "$0 over". */
export function overBy(spentCents: number, limitCents: number): number {
  const over = spentCents - limitCents;
  return over > 50 ? over : 0;
}
