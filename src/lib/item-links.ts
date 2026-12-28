import { PLACES } from '@/lib/places';
import { ITEM_KIND_LABELS, type ItemKind } from '@/lib/warranty/constants';

/** The page of one bill, loan or warranty. */
export function itemHref(itemId: number): string {
  return `${PLACES.bills.href}/${itemId}`;
}

/** The tab a kind is listed on: a subscription and a contract are bills. */
export function itemPlace(kind: ItemKind): 'bills' | 'loans' | 'warranties' {
  if (kind === 'loan') return 'loans';
  return kind === 'warranty' ? 'warranties' : 'bills';
}

/** What the screens call it: a subscription and a contract are bills. */
export function itemWord(kind: ItemKind): 'Bill' | 'Loan' | 'Warranty' {
  if (kind === 'loan') return 'Loan';
  return kind === 'warranty' ? 'Warranty' : 'Bill';
}

/**
 * The household's own word for an older item ("Mortgage", "Laptop"), or null when its type only
 * repeats the kind. "Loan (2)" is the app's own spare name for a plain loan, so it says nothing either.
 */
export function ownTypeName(typeName: string | null, kind: ItemKind): string | null {
  if (typeName === null) return null;
  const plain = typeName.replace(/ \(\d+\)$/, '').toLowerCase();
  return plain === ITEM_KIND_LABELS[kind].toLowerCase() || plain === itemWord(kind).toLowerCase() ? null : typeName;
}
