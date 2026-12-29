import { isSelfScoped, ownerScope, type Viewer } from '@/lib/auth/viewer';
import { buildContext } from '@/lib/categorize/engine';
import { storeNameOfKey } from '@/lib/categorize/stores';
import type { CategoryLike } from '@/lib/category-order';
import type { ResolvedRange } from '@/lib/date-range';
import { dayLabel, monthEnd, monthLabel, monthOf, monthStart } from '@/lib/dates';
import { getImport } from '@/lib/import/commit';
import { waitingAmong } from '@/lib/row-edits';
import { effectivePartPerson } from '@/lib/split-person';
import { sharesOf, splitsForTransactions, type SplitRow } from '@/lib/splits';
import { displayNameOf, listTransactions, OTHER_ACCOUNT_LABEL, type TransactionRow } from '@/lib/transactions';
import { addressOf, FILED_BY, filedByOf, isOn, KINDS, kindOf, NO_CATEGORY, without, type FilterName, type Query } from './address';
import { readFilter, readSort, type Sort } from './filter-params';
import type { Named } from './row-types';
import { SHARED } from './words';

/** One line of the All tab, as this viewer may see it. */
export interface AllRow {
  id: number;
  name: string;
  day: string;
  /** Empty where this person may not know it. */
  accountName: string;
  amountCents: number;
  /** The whole charge, when the amount is only one person's part of it. */
  wholeCents: number | null;
  /** What stands where the category would, when there is none to pick: Transfer, Split. */
  instead: string | null;
  categoryId: number | null;
  /** Still in Review; `categoryId` is then only a guess. */
  waiting: boolean;
  hasNote: boolean;
  /** False for somebody else's transaction, which a self-only member sees only their part of. */
  mayOpen: boolean;
}

export interface Chip {
  label: string;
  value: string;
  /** The same list without this filter. */
  href: string;
}

export interface AllData {
  rows: AllRow[];
  total: number;
  page: number;
  pageCount: number;
  moneyInCents: number;
  moneyOutCents: number;
  /** The dates the list covers: `March 2026`, `This month`, `All dates`. */
  period: string;
  sort: Sort;
  chips: Chip[];
  /** Opened at once, for an address that names one transaction. */
  openId: number | null;
}

export interface FilterNames {
  accounts: readonly Named[];
  categories: readonly CategoryLike[];
  people: readonly Named[];
}

export function loadAll(input: { viewer: Viewer; query: Query; range: ResolvedRange | null; today: string; names: FilterNames }): AllData {
  const { viewer, query, range, today, names } = input;
  const own = ownerScope(viewer);
  const filter = readFilter(query, range, own);
  const list = listTransactions(filter, viewer);
  const ids = list.rows.map((row) => row.id);
  const splits = splitsForTransactions(ids);
  const shares = sharesOf(ids, viewer);
  const waiting = waitingAmong(ids);
  const nameOf = (id: number | null) => (id === null ? 'No category' : (names.categories.find((one) => one.id === id)?.name ?? 'Another category'));

  const rows = list.rows.map((row): AllRow => {
    const mayOpen = own === null || row.attributedUserId === own;
    return {
      id: row.id,
      name: displayNameOf(row) || 'No name',
      day: dayLabel(row.date, today),
      accountName: row.accountName === OTHER_ACCOUNT_LABEL ? '' : row.accountName,
      amountCents: row.amountCents,
      wholeCents: row.partial === true ? (row.parentAmountCents ?? null) : null,
      // One with only a part on a loan has the category of the rest, and so has a split that still waits for one.
      instead: mayOpen && (waiting.has(row.id) || shares.get(row.id)?.divided === false) ? null : insteadOfCategory(row, splits.get(row.id) ?? [], mayOpen ? null : own, nameOf),
      categoryId: row.categoryId,
      waiting: waiting.has(row.id),
      hasNote: row.notes !== null && row.notes !== '',
      mayOpen,
    };
  });

  return {
    rows,
    total: list.total,
    page: list.page,
    pageCount: list.pageCount,
    moneyInCents: list.receivedCents,
    moneyOutCents: list.spentCents,
    period: periodLabel(range, today),
    sort: readSort(query),
    chips: chipsOf(query, range, today, names, isSelfScoped(viewer)),
    openId: filter.id != null && rows.some((row) => row.id === filter.id && row.mayOpen) ? filter.id : null,
  };
}

/** `partOf` is the self-only member who sees this one only through a part of theirs: they read that part's own category. */
function insteadOfCategory(row: TransactionRow, parts: SplitRow[], partOf: number | null, nameOf: (id: number | null) => string): string | null {
  if (row.isTransfer) return 'Transfer';
  if (parts.length === 0) return null;
  if (partOf === null) return 'Split';
  const mine = parts.filter((part) => effectivePartPerson(part, row.attributedUserId) === partOf);
  return [...new Set(mine.map((part) => (part.loanItemId != null && part.categoryId === null ? 'A loan' : nameOf(part.categoryId ?? row.categoryId))))].join(', ');
}

function periodLabel(range: ResolvedRange | null, today: string): string {
  if (range === null) return 'All dates';
  if (range.preset !== 'custom') return range.label;
  const month = monthOf(range.from);
  if (range.from === monthStart(month) && range.to === monthEnd(month)) return monthLabel(month);
  return `${dayLabel(range.from, today)} to ${dayLabel(range.to, today)}`;
}

/** Each filter that is on, in words, with the address that takes it off again. The search box shows its own words. */
function chipsOf(query: Query, range: ResolvedRange | null, today: string, names: FilterNames, selfOnly: boolean): Chip[] {
  const named = (all: readonly Named[], id: string | undefined, gone: string) => all.find((one) => String(one.id) === id)?.name ?? gone;
  const kind = kindOf(query);
  const filedBy = filedByOf(query);
  const words: Record<Exclude<FilterName, 'search'>, [label: string, value: string | null]> = {
    account: ['Account', named(names.accounts, query.account, 'Another account')],
    category: [
      'Category',
      NO_CATEGORY[query.category ?? ''] ??
        `${named(names.categories, query.category, 'Another category')}${query.exact === '1' && names.categories.some((one) => String(one.parentId) === query.category) ? ', not its sub-categories' : ''}`,
    ],
    // A self-only member's list is always their own, whoever the address names.
    person: ['Person', selfOnly ? null : query.person === 'unattributed' ? SHARED : named(names.people, query.person, 'Somebody else')],
    dates: ['Dates', range === null ? null : periodLabel(range, today)],
    kind: ['Kind', kind !== null ? KINDS[kind] : query.spend === '1' ? 'Counts in the budget' : null],
    filedBy: ['Filed by', filedBy === null ? null : FILED_BY[filedBy]],
    store: ['Store', selfOnly || query.store === undefined ? (query.store ?? null) : storeNameOfKey(query.store, buildContext())],
    import: ['Import', (selfOnly ? null : getImport(Number(query.import))?.filename) ?? 'One import'],
    one: ['Showing', 'One transaction'],
  };
  return (Object.keys(words) as (keyof typeof words)[]).flatMap((name) => {
    const [label, value] = words[name];
    return isOn(query, name) && value !== null ? [{ label, value, href: addressOf(query, without(name)) }] : [];
  });
}
