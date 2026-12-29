import { PLACES } from '@/lib/places';

/**
 * The address of the Transactions page: which tab, and every filter and sort of the All tab. The
 * server reads the list from it (filter-params.ts); this is the part links, chips and the Filter
 * sheet share, so it is safe in the browser.
 */
export type Query = Readonly<Record<string, string>>;
export type Tab = 'review' | 'all';

/** One filter as a person sees it, with every parameter that belongs to it: clearing one clears them all. */
export const FILTERS = {
  search: ['q', 'by'],
  account: ['account'],
  category: ['category', 'exact'],
  person: ['person'],
  dates: ['range', 'from', 'to'],
  kind: ['kind', 'spending', 'spend'],
  filedBy: ['source'],
  store: ['store'],
  import: ['import'],
  one: ['id'],
} as const;
export type FilterName = keyof typeof FILTERS;

const FILTER_KEYS: readonly string[] = Object.values(FILTERS).flat();
const KEYS: readonly string[] = [...FILTER_KEYS, 'sort', 'dir', 'via', 'page'];

/** Next's parameters as plain text; a repeated one counts once. */
export function queryOf(params: Record<string, string | string[] | undefined>): Query {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    const first = (Array.isArray(value) ? value[0] : value)?.trim();
    if (first) out[key] = first;
  }
  return out;
}

export const isOn = (query: Query, name: FilterName): boolean => FILTERS[name].some((key) => query[key] !== undefined);

/** Nothing asked for means Review while something waits there. A self-only member has no Review. */
export function tabOf(query: Query, viewer: { selfOnly: boolean; waiting: number }): Tab {
  if (viewer.selfOnly) return 'all';
  if (query.review === '1') return 'review';
  return viewer.waiting === 0 || query.tab === 'all' || KEYS.some((key) => query[key] !== undefined) ? 'all' : 'review';
}

/** The All tab with these parameters changed; null takes one away. Another list starts at its first page. */
export function addressOf(query: Query, changes: Record<string, string | null> = {}): string {
  const next: Record<string, string | null | undefined> = { ...query, page: null, ...changes };
  const params = new URLSearchParams();
  for (const key of KEYS) {
    const value = next[key];
    if (value) params.set(key, value);
  }
  if (!FILTER_KEYS.some((key) => params.has(key))) params.set('tab', 'all');
  return `${PLACES.transactions.href}?${params.toString()}`;
}

/** The changes that clear these filters, to spread before what one of them is set to. */
export const without = (...names: FilterName[]): Record<string, null> =>
  Object.fromEntries(names.flatMap((name) => FILTERS[name].map((key) => [key, null])));

export const withoutAny = (): Record<string, null> => without(...(Object.keys(FILTERS) as FilterName[]));

export const KINDS = { spending: 'Spending', transfer: 'Transfers', in: 'Money in' } as const;
export type KindFilter = keyof typeof KINDS;

/** `spending=1` is how a link behind a figure says it. */
export function kindOf(query: Query): KindFilter | null {
  if (query.kind !== undefined && Object.hasOwn(KINDS, query.kind)) return query.kind as KindFilter;
  return query.spending === '1' ? 'spending' : null;
}

export const FILED_BY = { rule: 'A remembered rule', manual: 'By hand' } as const;
export type FiledBy = keyof typeof FILED_BY;

export const filedByOf = (query: Query): FiledBy | null =>
  query.source !== undefined && Object.hasOwn(FILED_BY, query.source) ? (query.source as FiledBy) : null;

/** What the category filter can say besides a category: still to be answered in Review, or simply none. */
export const NO_CATEGORY: Readonly<Record<string, string>> = { waiting: 'No category yet', uncategorized: 'No category' };

/** The phone has no headings to press, so these stand in for them. */
export const PHONE_SORTS = [
  { value: 'date:desc', label: 'Newest first' },
  { value: 'amount:asc', label: 'Biggest first' },
  { value: 'store:asc', label: 'Store, A to Z' },
] as const;
