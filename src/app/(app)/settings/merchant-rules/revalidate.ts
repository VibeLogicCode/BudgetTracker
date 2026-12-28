import { revalidatePath } from 'next/cache';
import { PLACES } from '@/lib/places';

/** A rule decides categories, names, people and transfers, so every page that shows one is redrawn. */
export function revalidateRules(): void {
  for (const place of [PLACES.rules, PLACES.transactions, PLACES.home, PLACES.budget, PLACES.bills, PLACES.reports]) revalidatePath(place.href);
}

export function transactionsWord(count: number): string {
  return `${count} ${count === 1 ? 'transaction' : 'transactions'}`;
}
