import { revalidatePath } from 'next/cache';
import { PLACES } from '@/lib/places';

/** Every page whose figures or lists a changed transaction shows on. */
export function revalidateTransactionPages(): void {
  for (const place of [PLACES.transactions, PLACES.home, PLACES.budget, PLACES.reports, PLACES.rules]) revalidatePath(place.href);
  // A loan's balance and a bill's paid mark are on the item's own page too.
  revalidatePath(PLACES.bills.href, 'layout');
}
