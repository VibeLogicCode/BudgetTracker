import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Viewer } from '@/lib/auth/viewer';
import { archiveCategory, createCategory } from '@/lib/categories';
import { transactionsCsv } from '@/lib/reports';
import { setLoanPart, setTransactionSplits } from '@/lib/splits';
import { bulkSetNotes, listTransactions, type TransactionFilter } from '@/lib/transactions';
import { addItem } from '../helpers/items';
import { household, type Household } from '../helpers/ledger';

/** The search box finds purchases by category, with the Category filter's own answer. Every name and figure is invented. */
let h: Household;
beforeEach(() => {
  h = household();
});
afterEach(() => h.t.cleanup());

const page = (filter: TransactionFilter, viewer: Viewer = h.alex) => listTransactions({ pageSize: 200, ...filter }, viewer);
const found = (search: string, viewer?: Viewer, over: TransactionFilter = {}) => page({ search, ...over }, viewer).rows.map((row) => row.id).sort((a, b) => a - b);
const filtered = (name: string, viewer?: Viewer, over: TransactionFilter = {}) =>
  page({ categoryId: h.category(name), ...over }, viewer).rows.map((row) => row.id).sort((a, b) => a - b);
const buy = (store: string, cents: number, category: string | null, person: number | null = null) =>
  h.add(store, cents, { categoryId: category === null ? null : h.category(category), source: 'manual', person });
const divide = (txnId: number, parts: [category: string, cents: number, person?: number | 'household'][]) =>
  setTransactionSplits({
    txnId,
    parts: parts.map(([name, amountCents, person]) => ({ categoryId: h.category(name), amountCents, ...(person === undefined ? {} : { person }) })),
    userId: h.alex.id,
  });

describe('searching by category', () => {
  it('finds what the Category filter lists, beside the store and note matches', () => {
    const filed = buy('CORNER BISTRO', -4_200, 'Groceries');
    const store = buy('MAPLE GROCER', -3_100, 'General');
    const noted = buy('STREAMBOX', -1_500, 'Coffee');
    bulkSetNotes([noted], 'groceries for the trip');
    const other = buy('FUEL STOP 12', -6_000, 'Gas');

    expect(filtered('Groceries')).toEqual([filed]);
    expect(found('groc')).toEqual([filed, store, noted]);
    expect(found('  GROCERIES ')).toEqual([filed, noted]);
    expect(found('gas')).toEqual([other]);
    expect(found('zzz')).toEqual([]);
  });

  it('a link about a store lists that store, not a category that has its name', () => {
    const store = buy('GAS', -4_000, 'Groceries');
    const filed = buy('FUEL STOP 12', -6_000, 'Gas');
    expect(found('GAS')).toEqual([store, filed]);
    expect(found('GAS', undefined, { searchStoresOnly: true })).toEqual([store]);
  });

  it("a group's name finds everything in the group", () => {
    const own = buy('FARM STAND', -900, 'Food');
    const inside = [buy('MAPLE GROCER', -3_100, 'Groceries'), buy('CORNER BISTRO', -4_200, 'Restaurants'), buy('BEAN HOUSE', -450, 'Coffee')];
    buy('FUEL STOP 12', -6_000, 'Gas');

    expect(found('food')).toEqual([own, ...inside]);
    expect(found('food')).toEqual(filtered('Food'));
    // One category of the group is only itself.
    expect(found('restaur')).toEqual([inside[1]]);
  });

  it('a split purchase is found by the categories of its parts, not by the one it had before', () => {
    const id = buy('CORNER BISTRO', -10_000, 'Restaurants');
    divide(id, [
      ['Groceries', -6_000],
      ['Clothing', -4_000],
    ]);
    expect(found('groceries')).toEqual([id]);
    expect(found('cloth')).toEqual([id]);
    expect(found('restaurants')).toEqual([]);
    expect(filtered('Restaurants')).toEqual([]);
  });

  it('a part that follows its transaction has the category of the transaction, and a part on a loan without one has none', () => {
    const work = addItem('loan', { name: 'Work expenses', ownerUserId: h.alex.id, loanDirection: 'lent', currentBalanceCents: 50_000, balanceUpdatedAt: '2026-01-05T12:00:00.000Z', balanceAsOfDate: '2026-01-05' });
    const follows = buy('ACME TOOLS INC', 222_000, 'Salary');
    setLoanPart({ txnId: follows, itemId: work, amountCents: 12_000, viewer: h.alex });
    expect(found('salary')).toEqual([follows]);

    // Both parts say what they are, so what the transaction was filed under finds nothing.
    const divided = buy('RIVER TOOLS INC', 100_000, 'Other Income');
    setTransactionSplits({
      txnId: divided,
      parts: [
        { categoryId: null, loanItemId: work, amountCents: 10_000 },
        { categoryId: h.category('Salary'), amountCents: 90_000 },
      ],
      userId: h.alex.id,
      viewer: h.alex,
    });
    expect(found('salary')).toEqual([follows, divided]);
    expect(found('other inc')).toEqual([]);
  });

  it('an archived category still finds its old purchases', () => {
    const id = buy('CORNER BISTRO', -4_200, 'Clothing');
    archiveCategory(h.category('Clothing'), true);
    expect(found('clothing')).toEqual([id]);
    expect(found('shopping')).toEqual([id]);
  });

  it('a word that is both a store and a category lists the purchase once, and counts it once', () => {
    const both = buy('COFFEE CORNER', -450, 'Coffee');
    const split = buy('COFFEE AND CLOTH', -3_000, null);
    divide(split, [
      ['Coffee', -1_000],
      ['Coffee', -2_000],
    ]);
    const list = page({ search: 'coffee' });
    expect(list.rows.map((row) => row.id).sort((a, b) => a - b)).toEqual([both, split]);
    expect([list.total, list.outCents, list.spentCents]).toEqual([2, -3_450, -3_450]);
  });

  it('reads % and _ as themselves, and a name with an accent in any case', () => {
    const sale = createCategory({ name: '50% off', parentId: null });
    const accented = createCategory({ name: 'Épicerie', parentId: null });
    const a = h.add('CORNER BISTRO', -4_200, { categoryId: sale, source: 'manual' });
    const b = h.add('STREAMBOX', -1_500, { categoryId: accented, source: 'manual' });
    expect(found('50%')).toEqual([a]);
    expect(found('%')).toEqual([a]);
    expect(found('_')).toEqual([]);
    expect(found('épice')).toEqual([b]);
    expect(found('ÉPICE')).toEqual([b]);
  });
});

describe('who may see what', () => {
  /** A charge of Alex's: Groceries is Alex's, Clothing is Riley's, Coffee is shared. */
  function shared() {
    const id = buy('CORNER BISTRO', -10_000, 'Restaurants', h.alex.id);
    divide(id, [
      ['Groceries', -5_000],
      ['Clothing', -3_000, h.riley.id],
      ['Coffee', -2_000, 'household'],
    ]);
    return id;
  }

  it('a self-only member is answered from their own purchases and parts', () => {
    const id = shared();
    const theirs = buy('MAPLE MARKET', -900, 'Groceries', h.riley.id);
    buy('RIVER MARKET', -700, 'Clothing', h.sam.id);
    expect(found('clothing', h.riley)).toEqual([id]);
    expect(page({ search: 'clothing' }, h.riley).rows[0]?.amountCents).toBe(-3_000);
    expect(found('groceries', h.riley)).toEqual([theirs]);
    expect(found('coffee', h.riley)).toEqual([]);
    expect(found('restaurants', h.riley)).toEqual([]);
    expect(found('food', h.riley)).toEqual([theirs]);
  });

  it("a person filter is answered from that person's parts, and Shared from the shared ones", () => {
    const id = shared();
    for (const [name, person] of [
      ['groceries', h.alex.id],
      ['clothing', h.riley.id],
      ['coffee', 'unattributed'],
    ] as const) {
      for (const attributedUserId of [h.alex.id, h.sam.id, h.riley.id, 'unattributed'] as const) {
        expect([name, attributedUserId, found(name, h.alex, { attributedUserId })]).toEqual([name, attributedUserId, attributedUserId === person ? [id] : []]);
      }
    }
  });
});

describe('the totals and the export', () => {
  it('agree with the rows, alone and together with other filters', () => {
    buy('MAPLE MARKET', -3_100, 'Groceries', h.sam.id);
    buy('RIVER MARKET', 600, 'Groceries', h.alex.id);
    h.add('MOVED', -5_000, { categoryId: h.category('Groceries'), source: 'manual', isTransfer: true });
    const split = buy('CORNER BISTRO', -10_000, null, h.alex.id);
    divide(split, [
      ['Groceries', -6_000],
      ['Clothing', -4_000, h.sam.id],
    ]);
    buy('FUEL STOP 12', -6_000, 'Gas');

    const others: TransactionFilter[] = [{}, { attributedUserId: h.sam.id }, { transferView: 'none' }, { spendingOnly: true }, { spendRowsOnly: true }, { moneyInOnly: true }, { from: '2027-01-01' }];
    for (const over of others) {
      const bySearch = page({ search: 'groceries', ...over });
      const byFilter = page({ categoryId: h.category('Groceries'), ...over });
      expect(bySearch).toEqual(byFilter);
      const sum = (sign: 1 | -1) => bySearch.rows.filter((row) => Math.sign(row.amountCents) === sign).reduce((total, row) => total + row.amountCents, 0);
      expect([bySearch.total, bySearch.outCents, bySearch.inCents]).toEqual([bySearch.rows.length, sum(-1) + 0, sum(1)]);
      expect(transactionsCsv({ search: 'groceries', ...over }, h.alex)).toBe(transactionsCsv({ categoryId: h.category('Groceries'), ...over }, h.alex));
    }
    expect(page({ search: 'groceries' }).total).toBe(4);
    // Another category beside the search asks for both.
    expect(found('groceries', h.alex, { categoryId: h.category('Clothing') })).toEqual([split]);
  });
});
