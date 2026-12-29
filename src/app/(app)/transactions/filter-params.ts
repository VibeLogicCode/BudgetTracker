import type { ResolvedRange } from '@/lib/date-range';
import type { SortDirection, TransactionFilter, TransactionSort } from '@/lib/transactions';
import { filedByOf, kindOf, type Query } from './address';

/** Rows on one page of the list. */
export const PAGE_SIZE = 50;

/** Typed against the union, so a new sort fails to compile here until this reads it. */
const SORTS: Record<TransactionSort, true> = { date: true, store: true, account: true, amount: true, category: true };

const num = (value: string | undefined): number | null => (value !== undefined && /^\d+$/.test(value) ? Number(value) : null);

export interface Sort {
  by: TransactionSort;
  direction: SortDirection;
}

export function readSort(query: Query): Sort {
  if (query.sort === undefined || !Object.hasOwn(SORTS, query.sort)) return { by: 'date', direction: 'desc' };
  return { by: query.sort as TransactionSort, direction: query.dir === 'asc' ? 'asc' : 'desc' };
}

/**
 * The All tab's address as the filter the list is read with. Anything it does not know reads as not
 * asked for, never as an error. `ownerId` is a self-only member's own id, and always wins over a
 * person in the address.
 */
export function readFilter(query: Query, range: ResolvedRange | null, ownerId: number | null): TransactionFilter {
  const { person, category } = query;
  const kind = kindOf(query);
  const sort = readSort(query);
  return {
    accountId: num(query.account),
    categoryId: category === 'uncategorized' ? 'uncategorized' : num(category),
    reviewOnly: category === 'waiting',
    // A category means its sub-categories too, unless the address says this one alone.
    categoryExact: query.exact === '1',
    attributedUserId: ownerId ?? (person === 'unattributed' ? 'unattributed' : num(person)),
    from: range?.from ?? null,
    to: range?.to ?? null,
    search: query.q ?? null,
    searchStoresOnly: query.by === 'store',
    transferView: kind === 'transfer' ? 'only' : 'all',
    spendingOnly: kind === 'spending',
    moneyInOnly: kind === 'in',
    // What a budget category adds up: no transfers and no loan principal, but a refund stays.
    spendRowsOnly: query.spend === '1',
    source: filedByOf(query) ?? undefined,
    importId: num(query.import),
    store: query.store ?? null,
    id: num(query.id),
    sort: sort.by,
    direction: sort.direction,
    page: num(query.page) ?? 1,
    pageSize: PAGE_SIZE,
  };
}
