import { afterEach, describe, expect, it } from 'vitest';
import { budgetProgress, categorySpend, categoryTransactions, uncategorizedSpend, upsertBudget } from '@/lib/budgets';
import type { Viewer } from '@/lib/auth/viewer';
import { householdInsights } from '@/lib/insights';
import { leftToSpend } from '@/lib/left-to-spend';
import { assignTransactionToLoan } from '@/lib/loans';
import { recurringCharges } from '@/lib/recurring';
import { cashflowForRange, transactionsCsv } from '@/lib/reports';
import { setLoanPart, setTransactionSplits, type SplitPart } from '@/lib/splits';
import { taxDetailRows, taxYearReport } from '@/lib/tax';
import { listTransactions } from '@/lib/transactions';
import { yearEndDetailCsv } from '@/lib/year-end';
import { householdFigures } from '../helpers/household-figures';
import { addItem } from '../helpers/items';
import { household, type Household } from '../helpers/ledger';

/**
 * What counts where when a part of a transaction is on a loan. Every name and figure is invented.
 */
const TODAY = '2026-03-20';
const AT = new Date('2026-03-20T14:00:00.000Z');

let h: Household;
afterEach(() => h.t.cleanup());

function loan(name: string, loanDirection: 'owed' | 'lent', cents = 500_000): number {
  return addItem('loan', {
    name,
    ownerUserId: h.alex.id,
    loanDirection,
    currentBalanceCents: cents,
    balanceUpdatedAt: '2026-01-05T12:00:00.000Z',
    balanceAsOfDate: '2026-01-05',
  });
}
const balance = (itemId: number) =>
  (h.t.sqlite.prepare('select current_balance_cents as cents from warranty_items where id = ?').get(itemId) as { cents: number }).cents;
const taxRelevant = (name: string) => h.t.sqlite.prepare('update categories set tax_relevant = 1 where name = ?').run(name);

/** Four months of pay and groceries, so the usual income and the usual rest of a month have something behind them. */
function history(): void {
  const [salary, groceries] = [h.category('Salary'), h.category('Groceries')];
  for (const month of ['2025-11', '2025-12', '2026-01', '2026-02']) {
    h.add('ACME TOOLS INC', 200_000, { date: `${month}-09`, categoryId: salary, source: 'manual', person: h.alex.id });
    h.add('GREEN GROCER', -40_000, { date: `${month}-12`, categoryId: groceries, source: 'manual', person: h.sam.id });
    h.add('GREEN GROCER', -9_000, { date: `${month}-26`, categoryId: groceries, source: 'manual', person: null });
  }
  upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-01', amountCents: 60_000 });
  upsertBudget({ scope: 'personal', userId: h.sam.id, categoryId: groceries, month: '2026-01', amountCents: 30_000 });
}

interface Mixed {
  merchant: string;
  date: string;
  /** The transaction's own category and person. */
  category: string | null;
  person: 'alex' | 'sam' | 'riley' | null;
  parts: { cents: number; loan?: 'lent' | 'owed'; category?: string; person?: 'alex' | 'sam' | 'riley' | 'household' }[];
}

/** Every direction and sign, with and without a category, with parts for different people, in this month and an earlier one. */
const MIXED: Mixed[] = [
  { merchant: 'ACME TOOLS INC', date: '2026-03-09', category: 'Salary', person: 'alex', parts: [{ cents: 12_000, loan: 'lent' }, { cents: 210_000 }] },
  { merchant: 'CORNER BISTRO', date: '2026-03-10', category: 'Restaurants', person: 'alex', parts: [{ cents: -40_000, loan: 'owed', category: 'Gas' }, { cents: -10_000, category: 'Groceries' }] },
  { merchant: 'CORNER BISTRO', date: '2026-03-11', category: 'Restaurants', person: 'sam', parts: [{ cents: -40_000, loan: 'lent' }, { cents: -10_000 }] },
  { merchant: 'MAPLE TRUST', date: '2026-03-12', category: null, person: null, parts: [{ cents: 25_000, loan: 'owed' }, { cents: 5_000 }] },
  { merchant: 'GREEN GROCER', date: '2026-03-13', category: null, person: 'sam', parts: [{ cents: -3_000, loan: 'lent' }, { cents: -5_000 }] },
  { merchant: 'GREEN GROCER', date: '2026-03-14', category: 'Groceries', person: 'alex', parts: [{ cents: -5_000, loan: 'lent', person: 'sam' }, { cents: -9_000, category: 'Groceries' }, { cents: -6_000, category: 'Restaurants', person: 'riley' }] },
  { merchant: 'STREAMBOX', date: '2026-03-15', category: 'Groceries', person: 'riley', parts: [{ cents: -2_000, loan: 'owed', category: 'Groceries' }, { cents: -1_000, loan: 'owed', category: 'Restaurants', person: 'household' }, { cents: -4_000 }] },
  { merchant: 'GREEN GROCER', date: '2026-02-26', category: 'Groceries', person: 'sam', parts: [{ cents: -30_000, loan: 'lent' }, { cents: -7_000 }] },
  { merchant: 'ACME TOOLS INC', date: '2025-12-20', category: 'Salary', person: 'alex', parts: [{ cents: 60_000, loan: 'owed' }, { cents: 50_000 }] },
];

/** The household with each of those as one transaction in parts, or as the separate transactions its parts amount to. */
function build(as: 'parts' | 'apart'): { lent: number; owed: number } {
  h = household();
  history();
  taxRelevant('Groceries');
  taxRelevant('Salary');
  const loans = { lent: loan('Work expenses', 'lent'), owed: loan('Car loan', 'owed') };
  const person = (name: Mixed['person'] | 'household') => (name === null || name === 'household' ? null : h[name].id);
  const category = (name: string | null | undefined) => (name === null || name === undefined ? null : h.category(name));
  for (const one of MIXED) {
    if (as === 'parts') {
      const total = one.parts.reduce((sum, part) => sum + part.cents, 0);
      const txn = h.add(one.merchant, total, { date: one.date, categoryId: category(one.category), source: one.category === null ? 'none' : 'manual', person: person(one.person) });
      const parts = one.parts.map((part): SplitPart => ({
        amountCents: part.cents,
        categoryId: category(part.category),
        loanItemId: part.loan === undefined ? null : loans[part.loan],
        person: part.person === undefined ? 'follow' : (person(part.person) ?? 'household'),
      }));
      setTransactionSplits({ txnId: txn, parts, userId: h.alex.id, viewer: h.alex, at: AT });
      continue;
    }
    for (const part of one.parts) {
      const filed = part.category ?? one.category;
      const txn = h.add(one.merchant, part.cents, {
        date: one.date,
        categoryId: category(filed),
        source: filed === null ? 'none' : 'manual',
        person: part.person === undefined ? person(one.person) : person(part.person),
      });
      if (part.loan !== undefined) assignTransactionToLoan({ txnId: txn, itemId: loans[part.loan], viewer: h.alex, at: AT });
    }
  }
  return loans;
}

/** The figures that are sums of money, so they cannot depend on how many transactions the money came in. */
const SUMS = [
  'budget', 'budgetTotals', 'categorySpend', 'categorySeries', 'uncategorized', 'incomeLine', 'savings', 'leftToSpend', 'checkIn', 'restOfMonth',
  'suggestions', 'trend', 'range', 'breakdown', 'breakdownWithIncome', 'monthOverMonth', 'yearOverYear', 'people', 'debt', 'netWorth',
] as const;

describe('a transaction in parts counts like its parts would one by one', () => {
  const readers: [string, (of: Household) => { viewer: Viewer; person: number | null }][] = [
    ['the household', (of) => ({ viewer: of.alex, person: null })],
    ['Alex', (of) => ({ viewer: of.alex, person: of.alex.id })],
    ['Sam, asked by Alex', (of) => ({ viewer: of.alex, person: of.sam.id })],
    ['Riley, who sees only their own', (of) => ({ viewer: of.riley, person: of.riley.id })],
  ];

  it.each(readers)('for %s: budget, Home, reports, tax and the loans', (_who, reader) => {
    const read = (as: 'parts' | 'apart') => {
      const loans = build(as);
      const { viewer, person } = reader(h);
      const figures = householdFigures({ today: TODAY, viewer, person });
      const out = {
        ...Object.fromEntries(SUMS.map((key) => [key, figures[key]])),
        balances: [balance(loans.lent), balance(loans.owed)],
        tax: [2025, 2026].map((year) => taxYearReport(year, viewer)),
        taxRows: taxDetailRows(2026, viewer).map((row) => row.amountCents).sort((a, b) => a - b),
        stores: (figures.stores as { merchant: string; spentCents: number }[]).map(({ merchant, spentCents }) => [merchant, spentCents]),
        counted: (({ spentCents, receivedCents }) => ({ spentCents, receivedCents }))(figures.counted as { spentCents: number; receivedCents: number }),
        noCategory: (({ total, spentCents }) => ({ total, spentCents }))(figures.noCategory as { total: number; spentCents: number }),
      };
      h.t.cleanup();
      return out;
    };
    const apart = read('apart');
    const parts = read('parts');
    for (const key of Object.keys(apart) as (keyof typeof apart)[]) expect(parts[key], key).toEqual(apart[key]);
    h = household();
  });
});

/** Pay with the repayment of work expenses in it, $2,220.00 = $2,100.00 + $120.00, put on the loan both ways. */
describe.each(['the short way', 'the dialog'] as const)('a salary with a repayment in it, by %s', (way) => {
  function owners(over: { category?: string | null } = {}) {
    h = household();
    taxRelevant('Salary');
    const work = loan('Work expenses', 'lent', 50_000);
    const salary = h.category('Salary');
    const filed = over.category === undefined ? salary : null;
    const txn = h.add('ACME TOOLS INC', 222_000, { categoryId: filed, source: filed === null ? 'none' : 'manual', person: h.alex.id });
    const before = { income: income(), left: left() };
    if (way === 'the short way') setLoanPart({ txnId: txn, itemId: work, amountCents: 12_000, viewer: h.alex, at: AT });
    else {
      const parts = [{ loanItemId: work, categoryId: null, amountCents: 12_000 }, { categoryId: salary, amountCents: 210_000 }];
      setTransactionSplits({ txnId: txn, parts, userId: h.alex.id, viewer: h.alex, at: AT });
    }
    return { work, txn, salary, before };
  }
  const income = () => cashflowForRange({ from: '2026-03-01', to: '2026-03-31' }, {}, h.alex).incomeCents;
  const left = () => leftToSpend({ month: '2026-03', today: TODAY, ownerUserId: null, viewer: h.alex }).leftCents;

  it('takes $120.00 off the loan and counts $2,100.00 as income everywhere', () => {
    const { work, txn, salary, before } = owners();
    expect(balance(work)).toBe(38_000);
    expect(before).toEqual({ income: 222_000, left: 222_000 });
    expect(income()).toBe(210_000);
    expect(left()).toBe(210_000);
    expect(categorySpend('2026-03').get(salary)).toBe(-210_000);
    expect(categoryTransactions('2026-03', salary, {}, h.alex)).toMatchObject([{ id: txn, amountCents: 210_000, parentAmountCents: 222_000 }]);
    expect(taxYearReport(2026, h.alex)).toMatchObject([{ categoryName: 'Salary', totalCents: -210_000 }]);
    expect(taxDetailRows(2026, h.alex).map((row) => row.amountCents)).toEqual([210_000]);
    expect(yearEndDetailCsv(2026, h.alex)).toContain('2100.00');
    expect(yearEndDetailCsv(2026, h.alex)).not.toMatch(/2220\.00|,-?120\.00/);
    expect(cashflowForRange({ from: '2026-01-01', to: '2026-12-31' }, { attributedUserId: h.alex.id }, h.alex).incomeCents).toBe(210_000);
  });

  it('is still $2,220.00 in the list, and $2,100.00 where only income and spending are asked for', () => {
    const { txn, salary } = owners();
    const list = (filter: Parameters<typeof listTransactions>[0]) => {
      const page = listTransactions(filter, h.alex);
      return { rows: page.rows.map((row) => [row.id, row.amountCents, row.partial]), received: page.receivedCents };
    };
    expect(list({})).toEqual({ rows: [[txn, 222_000, false]], received: 222_000 });
    expect(list({ categoryId: salary })).toEqual({ rows: [[txn, 222_000, false]], received: 222_000 });
    expect(list({ categoryId: salary, spendRowsOnly: true })).toEqual({ rows: [[txn, 210_000, true]], received: 210_000 });
    expect(list({ search: '2220.00' }).rows).toHaveLength(1);
    expect(list({ search: '2100.00', spendRowsOnly: true }).rows).toHaveLength(1);
  });
});

describe('money out with a part on a loan', () => {
  function paid(direction: 'owed' | 'lent') {
    h = household();
    const [car, groceries] = [h.category('Gas'), h.category('Groceries')];
    const item = loan('Car loan', direction, 500_000);
    const txn = h.add('CORNER BISTRO', -50_000, { categoryId: null, person: h.alex.id });
    setTransactionSplits({
      txnId: txn,
      parts: [{ loanItemId: item, categoryId: car, amountCents: -40_000 }, { categoryId: groceries, amountCents: -10_000 }],
      userId: h.alex.id,
      viewer: h.alex,
      at: AT,
    });
    return { item, txn, car, groceries };
  }
  const spend = () => cashflowForRange({ from: '2026-03-01', to: '2026-03-31' }, {}, h.alex).spendCents;

  it('is all spending when it pays back what the household owes', () => {
    const { item, car, groceries } = paid('owed');
    expect(balance(item)).toBe(460_000);
    expect(spend()).toBe(50_000);
    expect([...categorySpend('2026-03')]).toEqual(expect.arrayContaining([[car, 40_000], [groceries, 10_000]]));
    expect(listTransactions({ spendingOnly: true }, h.alex)).toMatchObject({ total: 1, spentCents: -50_000 });
  });

  it('is only the rest when it is money lent', () => {
    const { item, car, groceries, txn } = paid('lent');
    expect(balance(item)).toBe(540_000);
    expect(spend()).toBe(10_000);
    expect([...categorySpend('2026-03')]).toEqual([[groceries, 10_000]]);
    expect(categorySpend('2026-03').get(car)).toBeUndefined();
    expect(listTransactions({ spendingOnly: true }, h.alex)).toMatchObject({ total: 1, spentCents: -10_000, rows: [{ id: txn, amountCents: -10_000, partial: true }] });
  });

  it('is left out where only spending is asked for when nothing is left of it', () => {
    h = household();
    const [work, trip] = [loan('Work expenses', 'lent'), loan('Trip money', 'lent')];
    const txn = h.add('CORNER BISTRO', -50_000, { person: h.alex.id });
    const parts = [{ loanItemId: work, categoryId: null, amountCents: -40_000 }, { loanItemId: trip, categoryId: null, amountCents: -10_000 }];
    setTransactionSplits({ txnId: txn, parts, userId: h.alex.id, viewer: h.alex, at: AT });
    expect(spend()).toBe(0);
    expect(listTransactions({ spendingOnly: true }, h.alex).total).toBe(0);
    expect(listTransactions({ spendRowsOnly: true }, h.alex).total).toBe(0);
    expect(listTransactions({}, h.alex)).toMatchObject({ total: 1, spentCents: -50_000 });
    expect(uncategorizedSpend('2026-03', { scope: 'household', attributedUserId: null }, h.alex)).toEqual({ totalCents: 0, count: 0, allInReview: true });
  });
});

describe('spending with no category', () => {
  it('is the rest only, on the card and in the list its link opens, for the household and for each person', () => {
    h = household();
    const [work, car] = [loan('Work expenses', 'lent'), loan('Car loan', 'owed')];
    const fuel = h.category('Gas');
    h.add('GREEN GROCER', -4_000, { person: h.alex.id });
    const lent = h.add('CORNER BISTRO', -50_000, { person: h.alex.id });
    setLoanPart({ txnId: lent, itemId: work, amountCents: 30_000, viewer: h.alex, at: AT });
    const owed = h.add('CORNER BISTRO', -9_000, { person: h.sam.id });
    const parts = [{ loanItemId: car, categoryId: fuel, amountCents: -6_000 }, { categoryId: null, amountCents: -3_000 }];
    setTransactionSplits({ txnId: owed, parts, userId: h.alex.id, viewer: h.alex, at: AT });

    const read = (person: number | null, viewer = h.alex) => {
      const card = uncategorizedSpend('2026-03', { scope: person === null ? 'household' : 'personal', attributedUserId: person }, viewer);
      const list = listTransactions({ categoryId: 'uncategorized', spendingOnly: true, attributedUserId: person }, viewer);
      expect([list.total, Math.abs(list.spentCents)]).toEqual([card.count, card.totalCents]);
      return card;
    };
    expect(read(null)).toEqual({ totalCents: 27_000, count: 3, allInReview: true });
    expect(read(h.alex.id)).toEqual({ totalCents: 24_000, count: 2, allInReview: true });
    expect(read(h.sam.id)).toEqual({ totalCents: 3_000, count: 1, allInReview: true });
    expect(read(h.riley.id, h.riley)).toEqual({ totalCents: 0, count: 0, allInReview: false });
  });
});

describe('reads of whole charges', () => {
  it('take a charge at what counts of it: recurring charges and unusual ones', () => {
    h = household();
    const work = loan('Work expenses', 'lent');
    const fun = h.category('Restaurants');
    h.add('GREEN GROCER', -5_000, { date: '2025-09-01', categoryId: fun, source: 'manual' });
    const charges = ['2025-10-12', '2025-11-12', '2025-12-12', '2026-01-12', '2026-02-12', '2026-03-12'].map((date) =>
      h.add('STREAMBOX', date === '2026-03-12' ? -61_500 : -1_500, { date, categoryId: fun, source: 'manual', person: h.alex.id }),
    );
    const read = () => ({
      unusual: householdInsights({ today: TODAY, viewer: h.alex, limit: null }).filter((row) => row.merchant === 'STREAMBOX').map((row) => row.amountCents),
      recurring: recurringCharges({ today: TODAY, ownerUserId: null, viewer: h.alex, accountId: null }).known.map((row) => [row.merchant, row.lastAmountCents]),
    });
    expect(read().unusual).toContain(-61_500);

    // Most of the last one was money lent.
    setLoanPart({ txnId: charges[5], itemId: work, amountCents: 60_000, viewer: h.alex, at: AT });
    expect(read()).toEqual({ unusual: [], recurring: [['STREAMBOX', 1_500]] });
  });
});

describe('the export', () => {
  it('writes each part once, and the rest under the category it follows', () => {
    h = household();
    const work = loan('Work expenses', 'lent', 50_000);
    const txn = h.add('ACME TOOLS INC', 222_000, { categoryId: h.category('Salary'), source: 'manual', person: h.alex.id });
    setLoanPart({ txnId: txn, itemId: work, amountCents: 12_000, viewer: h.alex, at: AT });
    const lines = (filter = {}, viewer = h.alex) => transactionsCsv(filter, viewer).trim().split('\r\n').slice(1).map((line) => line.split(',').slice(2, 7));
    expect(lines()).toEqual([
      ['ACME TOOLS INC (split 1/2)', 'ACME TOOLS INC', '120.00', 'Loan: Work expenses', 'Alex'],
      ['ACME TOOLS INC (split 2/2)', 'ACME TOOLS INC', '2100.00', 'Income > Salary', 'Alex'],
    ]);
    // The rows of a list of income and spending add up to that list's own total.
    expect(lines({ spendRowsOnly: true })).toEqual([['ACME TOOLS INC (split 2/2)', 'ACME TOOLS INC', '2100.00', 'Income > Salary', 'Alex']]);
  });

  it('names no loan to someone who cannot see it', () => {
    h = household();
    const work = loan('Work expenses', 'lent', 50_000);
    const txn = h.add('ACME TOOLS INC', 222_000, { categoryId: h.category('Salary'), source: 'manual', person: h.riley.id });
    setLoanPart({ txnId: txn, itemId: work, amountCents: 12_000, viewer: h.alex, at: AT });
    expect(transactionsCsv({}, h.riley)).not.toContain('Work expenses');
    expect(transactionsCsv({}, h.riley)).toContain('120.00,A loan,Riley');
  });
});
