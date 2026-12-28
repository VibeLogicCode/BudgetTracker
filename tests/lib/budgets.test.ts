import { describe, it, expect, afterEach, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { createSeededTestDb, categoryIdByName, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { budgetFigureSeries, budgetLines, budgetProgress, budgetTotals, categorySpend, categorySpendWithRollupSeries, categoryTransactions, uncategorizedSpend, clearBudget, copyBudgetsFromPreviousMonth, effectiveBudget, flattenBudgetRows, resolveBudget, saveBudgetRow, setRollover, upsertBudget } from '@/lib/budgets';
import { archiveCategory } from '@/lib/categories';
import { nowIso } from '@/lib/clock';
import { assignTransactionToLoan } from '@/lib/loans';
import type { Viewer } from '@/lib/auth/viewer';
import { filterFromQuery } from '@/app/(app)/transactions/filter-params';
import { monthEnd, monthStart } from '@/lib/dates';
import { transactionsHref } from '@/lib/transaction-links';
import { listTransactions } from '@/lib/transactions';
// Lane 1 (2026-08-30 plan): categoryTransactions is split-aware, the same way categorySpend
// (immediately below) already is -- one test proves it by actually splitting a transaction,
// rather than trusting that reusing EFFECTIVE_CATEGORY/EFFECTIVE_AMOUNT was enough.
import { setTransactionSplits } from '@/lib/splits';
import { buildSplitPersonFixture } from '../helpers/split-person-fixture';

let current: TestDb | null = null;
afterEach(() => {
  current?.cleanup();
  current = null;
});

/**
 * task-3 (S-01, controller ruling R11): categoryTransactions gained a required `viewer` and now
 * appends its own owner-scope clause (see src/lib/budgets.ts). Every test in this file predates
 * that and is testing month/category/transfer/split behaviour, not owner scoping -- a plain
 * household-visibility member makes ownerScope(viewer) null (role is a no-op arm here on
 * purpose -- see task-3 fix round 1, Minor 2: this used to be `role: 'admin'`, which returned
 * null because of the ROLE, not the visibility this constant's whole point is to exercise), so
 * the clause this fix added is a no-op for every one of them and none of their existing
 * assertions change.
 */
const HOUSEHOLD_VIEWER: Viewer = { id: 0, role: 'member', visibility: 'household' };

function setup() {
  current = createSeededTestDb();
  const alice = insertTestUser(current.db, { name: 'Alice', username: 'alice' });
  const bob = insertTestUser(current.db, { name: 'Bob', username: 'bob' });
  const joint = insertTestAccount(current.db, { name: 'Joint Chequing' });
  const spend = (over: { categoryId: number | null; amountCents: number; date?: string; attributedUserId?: number | null; isTransfer?: boolean }) => {
    const row = current!.db.get<{ id: number }>(sql`
      insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, category_id, categorization_source, is_transfer, attributed_user_id, created_by, created_at, updated_at)
      values (${joint}, ${over.date ?? '2026-03-10'}, 'X', 'X', ${over.amountCents}, ${over.categoryId}, 'manual', ${over.isTransfer ? 1 : 0}, ${over.attributedUserId ?? null}, ${alice}, ${nowIso()}, ${nowIso()})
      returning id`);
    return row.id;
  };
  return { db: current.db, sqlite: current.sqlite, alice, bob, joint, spend };
}

/**
 * A loan-kind warranty_items row (item 8a fixture), same shape as reports.test.ts's own
 * seedLoanItem -- these tests mirror that file's "loan principal movements are excluded from
 * spend/income" describe block, applied to budgets.ts instead of reports.ts (C-02).
 */
function seedLoanItem(ownerUserId: number, direction: 'owed' | 'lent'): number {
  const now = nowIso();
  const typeId = current!.db.get<{ id: number }>(sql`
    insert into warranty_item_types (name, is_subscription, kind, created_at)
    values (${`Loan type ${Math.random().toString(36).slice(2, 8)}`}, 0, 'loan', ${now})
    returning id`).id;
  return current!.db.get<{ id: number }>(sql`
    insert into warranty_items
      (name, purchase_date, is_lifetime, owner_user_id, type_id, loan_direction, current_balance_cents, balance_updated_at, created_at, updated_at)
    values (${'Test loan'}, '2026-01-01', 0, ${ownerUserId}, ${typeId}, ${direction}, ${5_000_000}, ${now}, ${now}, ${now})
    returning id`).id;
}

describe('resolveBudget', () => {
  it('returns null when no budget was ever set', () => {
    const { db } = setup();
    expect(resolveBudget('household', null, categoryIdByName(db, 'Groceries'), '2026-03')).toBeNull();
  });

  it('applies a budget from its effective month forward', () => {
    const { db } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-02', amountCents: 80000 });

    expect(resolveBudget('household', null, groceries, '2026-01')).toBeNull();
    expect(resolveBudget('household', null, groceries, '2026-02')).toBe(80000);
    expect(resolveBudget('household', null, groceries, '2026-03')).toBe(80000);
    expect(resolveBudget('household', null, groceries, '2027-01')).toBe(80000);
  });

  it('uses the newest row at or before the viewed month', () => {
    const { db } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-01', amountCents: 70000 });
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-05', amountCents: 90000 });
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 80000 });

    expect(resolveBudget('household', null, groceries, '2026-02')).toBe(70000);
    expect(resolveBudget('household', null, groceries, '2026-04')).toBe(80000);
    expect(resolveBudget('household', null, groceries, '2026-06')).toBe(90000);
  });

  it('treats a NULL amount as "cleared from this month forward", distinct from zero', () => {
    const { db } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-01', amountCents: 70000 });
    clearBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-04' });

    expect(resolveBudget('household', null, groceries, '2026-03')).toBe(70000);
    expect(resolveBudget('household', null, groceries, '2026-04')).toBeNull();
    expect(resolveBudget('household', null, groceries, '2026-09')).toBeNull();

    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-06', amountCents: 0 });
    expect(resolveBudget('household', null, groceries, '2026-06')).toBe(0);
  });

  it('keeps household and personal budgets independent', () => {
    const { db, alice, bob } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 80000 });
    upsertBudget({ scope: 'personal', userId: alice, categoryId: groceries, month: '2026-03', amountCents: 20000 });

    expect(resolveBudget('household', null, groceries, '2026-03')).toBe(80000);
    expect(resolveBudget('personal', alice, groceries, '2026-03')).toBe(20000);
    expect(resolveBudget('personal', bob, groceries, '2026-03')).toBeNull();
  });

  it('upserting twice in the same month overwrites rather than duplicating', () => {
    const { db, sqlite } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 80000 });
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 85000 });
    expect((sqlite.prepare('select count(*) as c from budgets').get() as { c: number }).c).toBe(1);
    expect(resolveBudget('household', null, groceries, '2026-03')).toBe(85000);
  });

  it('editing at month M never mutates an earlier row', () => {
    const { db } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-01', amountCents: 70000 });
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-06', amountCents: 95000 });
    expect(resolveBudget('household', null, groceries, '2026-01')).toBe(70000);
    expect(resolveBudget('household', null, groceries, '2026-05')).toBe(70000);
    expect(resolveBudget('household', null, groceries, '2026-06')).toBe(95000);
  });

  it('rejects a malformed month key', () => {
    const { db } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    expect(() => upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-3', amountCents: 100 })).toThrowError(/YYYY-MM/);
  });
});

describe('categorySpend — netting, transfers and attribution', () => {
  it('nets refunds against spend in the same category', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -12000 });
    spend({ categoryId: groceries, amountCents: 2000 }); // refund
    expect(categorySpend('2026-03').get(groceries)).toBe(10000);
  });

  it('excludes transfers entirely', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -5000 });
    spend({ categoryId: groceries, amountCents: -100000, isTransfer: true });
    expect(categorySpend('2026-03').get(groceries)).toBe(5000);
  });

  it('only counts the requested month', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -5000, date: '2026-02-28' });
    spend({ categoryId: groceries, amountCents: -7000, date: '2026-03-01' });
    spend({ categoryId: groceries, amountCents: -9000, date: '2026-03-31' });
    spend({ categoryId: groceries, amountCents: -1000, date: '2026-04-01' });
    expect(categorySpend('2026-03').get(groceries)).toBe(16000);
  });

  it('scopes personal spend on attributed_user_id, not the account owner', () => {
    const { db, alice, bob, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -5000, attributedUserId: alice });
    spend({ categoryId: groceries, amountCents: -3000, attributedUserId: bob });
    spend({ categoryId: groceries, amountCents: -2000, attributedUserId: null });

    expect(categorySpend('2026-03').get(groceries)).toBe(10000);
    expect(categorySpend('2026-03', { attributedUserId: alice }).get(groceries)).toBe(5000);
    expect(categorySpend('2026-03', { attributedUserId: bob }).get(groceries)).toBe(3000);
  });

  it('ignores uncategorized rows', () => {
    const { spend } = setup();
    spend({ categoryId: null, amountCents: -4000 });
    expect(categorySpend('2026-03').size).toBe(0);
  });
});

/**
 * Lane 1 (2026-08-30 plan): the read the Budgets card's "View breakdown" drill-down needs to
 * show a category's own transactions rather than just its total. Written before the
 * implementation (categoryTransactions, below categorySpend in src/lib/budgets.ts) -- every
 * assertion here failed against a stub that returned [] before the real query was written.
 * Scoping mirrors categorySpend's own tests one section up: same household/personal split, same
 * transfer exclusion, same "requires a user" guard for personal scope.
 */
describe('categoryTransactions — the Lane 1 breakdown drill-down', () => {
  it('lists this category\'s own transactions for the month, newest first, with a real merchant name', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -1200, date: '2026-03-05' });
    spend({ categoryId: groceries, amountCents: -3400, date: '2026-03-20' });
    const rows = categoryTransactions('2026-03', groceries, {}, HOUSEHOLD_VIEWER);
    expect(rows.map((r) => r.amountCents)).toEqual([-3400, -1200]);
    expect(rows[0].merchant).toBe('X'); // the spend() fixture's raw_description
    expect(rows[0].date).toBe('2026-03-20');
  });

  it('excludes another category and another month', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const coffee = categoryIdByName(db, 'Coffee');
    spend({ categoryId: coffee, amountCents: -500, date: '2026-03-10' });
    spend({ categoryId: groceries, amountCents: -700, date: '2026-02-10' });
    expect(categoryTransactions('2026-03', groceries, {}, HOUSEHOLD_VIEWER)).toEqual([]);
  });

  it('excludes transfers', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -900, isTransfer: true });
    expect(categoryTransactions('2026-03', groceries, {}, HOUSEHOLD_VIEWER)).toEqual([]);
  });

  it('scopes personal by attributedUserId, same as categorySpend', () => {
    const { db, alice, bob, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -1000, attributedUserId: alice });
    spend({ categoryId: groceries, amountCents: -2000, attributedUserId: bob });
    const rows = categoryTransactions('2026-03', groceries, { scope: 'personal', attributedUserId: alice }, HOUSEHOLD_VIEWER);
    expect(rows.map((r) => r.amountCents)).toEqual([-1000]);
  });

  it('household scope counts every attribution, ignoring attributedUserId if also passed', () => {
    const { db, alice, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -1000, attributedUserId: alice });
    spend({ categoryId: groceries, amountCents: -2000, attributedUserId: null });
    const rows = categoryTransactions('2026-03', groceries, { scope: 'household', attributedUserId: alice }, HOUSEHOLD_VIEWER);
    expect(rows).toHaveLength(2);
  });

  it('throws for personal scope without a user, the same trap categorySpend guards against', () => {
    setup();
    expect(() => categoryTransactions('2026-03', 1, { scope: 'personal' }, HOUSEHOLD_VIEWER)).toThrowError(/requires a user/);
  });

  it('is split-aware: a split part contributes its own category and amount, not the parent transaction\'s', () => {
    const { db, alice, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const restaurants = categoryIdByName(db, 'Restaurants');
    const id = spend({ categoryId: groceries, amountCents: -10000 });
    setTransactionSplits({
      txnId: id,
      parts: [
        { categoryId: groceries, amountCents: -6000 },
        { categoryId: restaurants, amountCents: -4000 },
      ],
      userId: alice,
    });
    expect(categoryTransactions('2026-03', groceries, {}, HOUSEHOLD_VIEWER).map((r) => r.amountCents)).toEqual([-6000]);
    expect(categoryTransactions('2026-03', restaurants, {}, HOUSEHOLD_VIEWER).map((r) => r.amountCents)).toEqual([-4000]);
  });

  /** Spec 2026-10-21 (fix from Budgets) §2.3: what the card needs to offer a fix and name the rule. */
  it('carries the merchant text, the source, the whole transaction amount and the split part id', () => {
    const { db, alice, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const coffee = categoryIdByName(db, 'Coffee');
    const plain = spend({ categoryId: groceries, amountCents: -4217, date: '2026-03-12' });
    const split = spend({ categoryId: groceries, amountCents: -10000, date: '2026-03-05' });
    // spend() stamps 'manual'; a rule-filed row is what the card calls out.
    db.run(sql`update transactions set categorization_source = 'rule' where id = ${plain}`);
    setTransactionSplits({ txnId: split, parts: [{ categoryId: groceries, amountCents: -6000 }, { categoryId: coffee, amountCents: -4000 }], userId: alice });
    const rows = categoryTransactions('2026-03', groceries, {}, HOUSEHOLD_VIEWER);
    expect(rows.map((r) => [r.id, r.amountCents, r.parentAmountCents, r.source, r.splitId === null])).toEqual([
      [plain, -4217, -4217, 'rule', true],
      [split, -6000, -10000, 'manual', false],
    ]);
    expect(rows[0].normalizedMerchant).toBe('X');
  });
});

/** Spec 2026-10-21 §2.2. What Budgets says is not categorized yet: money out with no category. */
describe('uncategorizedSpend', () => {
  const addSplitParts = (txnId: number, categoryId: number, amounts: number[]) => {
    for (const amount of amounts) {
      current!.sqlite
        .prepare('insert into transaction_splits (txn_id, category_id, amount_cents, created_at) values (?, ?, ?, ?)')
        .run(txnId, categoryId, amount, nowIso());
    }
  };

  it('sums money out with no category in the month, leaving out transfers, money in, split rows and other months', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: null, amountCents: -4500 });
    spend({ categoryId: null, amountCents: -1250 });
    spend({ categoryId: null, amountCents: -9900, isTransfer: true });
    spend({ categoryId: null, amountCents: 250000 });
    spend({ categoryId: groceries, amountCents: -3000 });
    spend({ categoryId: null, amountCents: -7000, date: '2026-02-27' });
    addSplitParts(spend({ categoryId: null, amountCents: -6000 }), groceries, [-4000, -2000]);
    expect(uncategorizedSpend('2026-03', { scope: 'household', attributedUserId: null }, HOUSEHOLD_VIEWER)).toEqual({ totalCents: 5750, count: 2, queueShowsSameRows: false });
  });

  it('leaves out money lent on a loan, which is not spending (SPEND_ROW_WHERE)', () => {
    const { spend, alice } = setup();
    const lent = seedLoanItem(alice, 'lent');
    const payout = spend({ categoryId: null, amountCents: -50000 });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: payout, itemId: lent });
    spend({ categoryId: null, amountCents: -800 });
    expect(uncategorizedSpend('2026-03', { scope: 'household', attributedUserId: null }, HOUSEHOLD_VIEWER)).toEqual({ totalCents: 800, count: 1, queueShowsSameRows: true });
  });

  it('a personal scope counts that person only; the household counts everyone', () => {
    const { spend, alice, bob } = setup();
    spend({ categoryId: null, amountCents: -1000, attributedUserId: alice });
    spend({ categoryId: null, amountCents: -2000, attributedUserId: bob });
    spend({ categoryId: null, amountCents: -3000 });
    expect(uncategorizedSpend('2026-03', { scope: 'personal', attributedUserId: alice }, HOUSEHOLD_VIEWER)).toEqual({ totalCents: 1000, count: 1, queueShowsSameRows: true });
    expect(uncategorizedSpend('2026-03', { scope: 'household', attributedUserId: null }, HOUSEHOLD_VIEWER)).toEqual({ totalCents: 6000, count: 3, queueShowsSameRows: true });
  });

  it('a self viewer reads only their own rows, whatever scope is asked for', () => {
    const { spend, alice, bob } = setup();
    spend({ categoryId: null, amountCents: -1000, attributedUserId: alice });
    spend({ categoryId: null, amountCents: -2000, attributedUserId: bob });
    const self: Viewer = { id: alice, role: 'member', visibility: 'self' };
    expect(uncategorizedSpend('2026-03', { scope: 'household', attributedUserId: null }, self)).toEqual({ totalCents: 1000, count: 1, queueShowsSameRows: false });
    expect(uncategorizedSpend('2026-03', { scope: 'personal', attributedUserId: bob }, self)).toEqual({ totalCents: 0, count: 0, queueShowsSameRows: false });
  });

  /** Spec 2026-10-21 (fix from Budgets) §2.7. */
  it('says the review queue shows the same rows only when no counted row is loan-linked and no uncategorized deposit sits in the month', () => {
    const { spend, alice } = setup();
    const ask = () => uncategorizedSpend('2026-03', { scope: 'household', attributedUserId: null }, HOUSEHOLD_VIEWER);
    // (a) two uncategorized spends: the queue lists exactly them
    spend({ categoryId: null, amountCents: -2300 });
    spend({ categoryId: null, amountCents: -1150 });
    expect(ask()).toEqual({ totalCents: 3450, count: 2, queueShowsSameRows: true });
    // (b) a counted repayment on a loan owed is hidden by the queue
    const repayment = spend({ categoryId: null, amountCents: -18000 });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: repayment, itemId: seedLoanItem(alice, 'owed') });
    expect(ask()).toEqual({ totalCents: 21450, count: 3, queueShowsSameRows: false });
  });

  it('an uncategorized deposit in the month alone makes the queue show more than the card counts', () => {
    const { spend } = setup();
    const ask = () => uncategorizedSpend('2026-03', { scope: 'household', attributedUserId: null }, HOUSEHOLD_VIEWER);
    spend({ categoryId: null, amountCents: -2300 });
    spend({ categoryId: null, amountCents: -1150 });
    spend({ categoryId: null, amountCents: 2500 });
    expect(ask()).toEqual({ totalCents: 3450, count: 2, queueShowsSameRows: false });
  });

  it('a zero-amount uncategorized row alone makes the queue show more than the card counts', () => {
    const { spend } = setup();
    spend({ categoryId: null, amountCents: -2300 });
    spend({ categoryId: null, amountCents: 0 });
    expect(uncategorizedSpend('2026-03', { scope: 'household', attributedUserId: null }, HOUSEHOLD_VIEWER)).toEqual({
      totalCents: 2300,
      count: 1,
      queueShowsSameRows: false,
    });
  });

  it('a deposit in another month, another person or a transfer does not count against the flag', () => {
    const { spend, alice, bob } = setup();
    spend({ categoryId: null, amountCents: -2300, attributedUserId: alice });
    spend({ categoryId: null, amountCents: 2500, date: '2026-02-27', attributedUserId: alice });
    spend({ categoryId: null, amountCents: 2500, isTransfer: true, attributedUserId: alice });
    spend({ categoryId: null, amountCents: 2500, attributedUserId: bob });
    expect(uncategorizedSpend('2026-03', { scope: 'personal', attributedUserId: alice }, HOUSEHOLD_VIEWER).queueShowsSameRows).toBe(true);
    expect(uncategorizedSpend('2026-03', { scope: 'household', attributedUserId: null }, HOUSEHOLD_VIEWER).queueShowsSameRows).toBe(false);
  });

  it('a self viewer never gets the queue, because the page ignores review mode for them', () => {
    const { spend, alice } = setup();
    spend({ categoryId: null, amountCents: -2300, attributedUserId: alice });
    const self: Viewer = { id: alice, role: 'member', visibility: 'self' };
    expect(uncategorizedSpend('2026-03', { scope: 'personal', attributedUserId: alice }, self).queueShowsSameRows).toBe(false);
  });

  it('a personal scope needs a person', () => {
    setup();
    expect(() => uncategorizedSpend('2026-03', { scope: 'personal', attributedUserId: null }, HOUSEHOLD_VIEWER)).toThrow();
  });
});

/**
 * v1.56.1. The card's count and the rows its Categorize link opens are one set. A repayment on a loan
 * the household owes is spending (MUST-13.2) and with no category it is in no category's figure, so
 * the card counts it; the review queue hides every loan-linked row, so the link must not land there.
 * The link is read back through the transactions page's own parser and listTransactions.
 */
describe('the Not categorized yet card and its Categorize link list the same rows', () => {
  const MONTH = '2026-03';
  function destination(person: number | null, viewer: Viewer) {
    const href = transactionsHref({ range: { from: monthStart(MONTH), to: monthEnd(MONTH) }, person }, { kind: 'uncategorized-spending' });
    const filter = filterFromQuery(href.slice(href.indexOf('?') + 1), viewer);
    return listTransactions({ ...filter, pageSize: 200 }, viewer);
  }

  function fixture() {
    const { db, spend, alice, bob } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const repayment = spend({ categoryId: null, amountCents: -31500, attributedUserId: alice });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: repayment, itemId: seedLoanItem(alice, 'owed') });
    const payout = spend({ categoryId: null, amountCents: -42000, attributedUserId: alice });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: payout, itemId: seedLoanItem(alice, 'lent') });
    spend({ categoryId: null, amountCents: -1875, attributedUserId: alice });
    spend({ categoryId: null, amountCents: -2640, attributedUserId: bob });
    spend({ categoryId: null, amountCents: -990 });
    spend({ categoryId: null, amountCents: 183000, attributedUserId: alice });
    spend({ categoryId: null, amountCents: -7700, isTransfer: true });
    spend({ categoryId: groceries, amountCents: -4325, attributedUserId: alice });
    spend({ categoryId: null, amountCents: -5150, date: '2026-04-02', attributedUserId: alice });
    const splitRow = spend({ categoryId: null, amountCents: -6000, attributedUserId: alice });
    current!.sqlite
      .prepare('insert into transaction_splits (txn_id, category_id, amount_cents, created_at) values (?, ?, ?, ?)')
      .run(splitRow, groceries, -6000, nowIso());
    return { alice, bob, repayment };
  }

  it('household: the count equals the rows listed, the loan repayment among them', () => {
    const { repayment } = fixture();
    const card = uncategorizedSpend(MONTH, { scope: 'household', attributedUserId: null }, HOUSEHOLD_VIEWER);
    const listed = destination(null, HOUSEHOLD_VIEWER);
    expect(card).toEqual({ totalCents: 31500 + 1875 + 2640 + 990, count: 4, queueShowsSameRows: false });
    expect(listed.total).toBe(card.count);
    expect(-listed.outCents).toBe(card.totalCents);
    expect(listed.rows.map((row) => row.id)).toContain(repayment);
  });

  it('one person: the count equals the rows listed, for a household viewer and for that person seeing only their own', () => {
    const { alice, repayment } = fixture();
    const card = uncategorizedSpend(MONTH, { scope: 'personal', attributedUserId: alice }, HOUSEHOLD_VIEWER);
    expect(card).toEqual({ totalCents: 31500 + 1875, count: 2, queueShowsSameRows: false });
    const listed = destination(alice, HOUSEHOLD_VIEWER);
    expect(listed.total).toBe(card.count);
    expect(-listed.outCents).toBe(card.totalCents);
    expect(listed.rows.map((row) => row.id)).toContain(repayment);

    const self: Viewer = { id: alice, role: 'member', visibility: 'self' };
    const selfCard = uncategorizedSpend(MONTH, { scope: 'personal', attributedUserId: alice }, self);
    const selfListed = destination(alice, self);
    expect(selfCard).toEqual(card);
    expect({ count: selfListed.total, totalCents: -selfListed.outCents }).toEqual({ count: selfCard.count, totalCents: selfCard.totalCents });
    expect(selfListed.rows.map((row) => row.id).sort((a, b) => a - b)).toEqual(listed.rows.map((row) => row.id).sort((a, b) => a - b));
  });
});

describe('budgetProgress', () => {
  it('nests children under parents and rolls their spend up', () => {
    const { db, spend } = setup();
    const food = categoryIdByName(db, 'Food');
    const groceries = categoryIdByName(db, 'Groceries');
    const coffee = categoryIdByName(db, 'Coffee');
    spend({ categoryId: food, amountCents: -1000 });
    spend({ categoryId: groceries, amountCents: -20000 });
    spend({ categoryId: coffee, amountCents: -3000 });

    const rows = budgetProgress('2026-03');
    const foodRow = rows.find((r) => r.categoryId === food)!;
    expect(foodRow.spentCents).toBe(24000);
    expect(foodRow.children.find((c) => c.categoryId === groceries)?.spentCents).toBe(20000);
    expect(foodRow.children.find((c) => c.categoryId === coffee)?.spentCents).toBe(3000);
  });

  /**
   * v1.21.0 item 2 (reported: a parent reading $412.30 over children totalling
   * $97.40, because the direct-to-parent spend counted in the headline but rendered nowhere).
   * `directSpentCents` is the seed foldRollup adds children to -- read back here rather than
   * recomputed, so this pins that it stays exactly the parent's OWN spend, never rolled, while
   * `spentCents` keeps rolling up exactly as it always did (no accounting change, only a new,
   * previously-invisible field naming a number that was already being counted).
   */
  it('directSpentCents exposes a parent\'s own spend separately from its rolled-up total', () => {
    const { db, spend } = setup();
    const food = categoryIdByName(db, 'Food');
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: food, amountCents: -44500 }); // filed straight under Food, no sub-category
    spend({ categoryId: groceries, amountCents: -9740 });

    const foodRow = budgetProgress('2026-03').find((r) => r.categoryId === food)!;
    expect(foodRow.directSpentCents).toBe(44500);
    expect(foodRow.spentCents).toBe(44500 + 9740);
    // A child's own directSpentCents equals its spentCents -- it has no children of its own
    // to distinguish itself from.
    const groceriesRow = foodRow.children.find((c) => c.categoryId === groceries)!;
    expect(groceriesRow.directSpentCents).toBe(groceriesRow.spentCents);
  });

  it('computes remaining and percentage against the resolved limit', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-01', amountCents: 80000 });
    spend({ categoryId: groceries, amountCents: -20000 });

    const row = budgetProgress('2026-03').flatMap((r) => r.children).find((r) => r.categoryId === groceries)!;
    expect(row).toMatchObject({ limitCents: 80000, spentCents: 20000, remainingCents: 60000 });
    expect(row.pct).toBeCloseTo(25, 6);
  });

  it('reports a negative remaining when over budget', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 10000 });
    spend({ categoryId: groceries, amountCents: -15000 });
    const row = budgetProgress('2026-03').flatMap((r) => r.children).find((r) => r.categoryId === groceries)!;
    expect(row.remainingCents).toBe(-5000);
    expect(row.pct).toBeCloseTo(150, 6);
  });

  it('leaves remaining and pct null when there is no limit', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -15000 });
    const row = budgetProgress('2026-03').flatMap((r) => r.children).find((r) => r.categoryId === groceries)!;
    expect(row).toMatchObject({ limitCents: null, remainingCents: null, pct: null });
  });

  it('scopes personal progress by attribution, leaving unattributed spend to the household', () => {
    const { db, alice, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 80000 });
    upsertBudget({ scope: 'personal', userId: alice, categoryId: groceries, month: '2026-03', amountCents: 20000 });
    spend({ categoryId: groceries, amountCents: -5000, attributedUserId: alice });
    spend({ categoryId: groceries, amountCents: -7000, attributedUserId: null });

    const household = budgetProgress('2026-03').flatMap((r) => r.children).find((r) => r.categoryId === groceries)!;
    const personal = budgetProgress('2026-03', 'personal', alice).flatMap((r) => r.children).find((r) => r.categoryId === groceries)!;

    expect(household).toMatchObject({ limitCents: 80000, spentCents: 12000 });
    expect(personal).toMatchObject({ limitCents: 20000, spentCents: 5000 });
  });

  it('totals only the top level so children are not double counted', () => {
    const { db, spend } = setup();
    const food = categoryIdByName(db, 'Food');
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: food, month: '2026-03', amountCents: 100000 });
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 60000 });
    spend({ categoryId: groceries, amountCents: -20000 });

    const rows = budgetProgress('2026-03');
    expect(budgetTotals(rows)).toEqual({ budgetedLimitCents: 100000, budgetedSpentCents: 20000, totalSpentCents: 20000 });
  });

  it('omits an archived category with no limit and no spend', () => {
    const { db, sqlite } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    sqlite.prepare('update categories set is_archived = 1 where id = ?').run(coffee);
    const rows = budgetProgress('2026-03');
    expect(rows.flatMap((r) => r.children).some((c) => c.categoryId === coffee)).toBe(false);
  });

  // v1.12.1 (item S / MON-1): this used to assert `false` unconditionally -- omitting an archived
  // child even when it still carried real spend, which is exactly the compounding half of MON-1
  // (the limit vanished from every total while the spend went on counting against the parent, with
  // no row left to explain why). An archived child with spend is now a read-only row, same as an
  // archived child with a limit.
  it('keeps an archived category that still carries spend, unlike one with neither limit nor spend', () => {
    const { db, sqlite, spend } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    sqlite.prepare('update categories set is_archived = 1 where id = ?').run(coffee);
    spend({ categoryId: coffee, amountCents: -1000 });
    const rows = budgetProgress('2026-03');
    expect(rows.flatMap((r) => r.children).some((c) => c.categoryId === coffee)).toBe(true);
  });
});

describe('copyBudgetsFromPreviousMonth', () => {
  it('writes rows at the viewed month for everything that resolved last month', () => {
    const { db, sqlite } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const coffee = categoryIdByName(db, 'Coffee');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-02', amountCents: 80000 });
    upsertBudget({ scope: 'household', userId: null, categoryId: coffee, month: '2026-01', amountCents: 5000 });

    expect(copyBudgetsFromPreviousMonth('2026-03', 'household', null)).toBe(2);
    const rows = sqlite.prepare("select category_id, amount_cents from budgets where effective_month = '2026-03' order by category_id").all();
    expect(rows).toHaveLength(2);
    expect(resolveBudget('household', null, groceries, '2026-03')).toBe(80000);
  });

  it('copies an ARCHIVED category’s limit too, matching what budgetProgress surfaces', () => {
    const { db, sqlite } = setup();
    const kids = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: kids, month: '2026-02', amountCents: 30000 });
    sqlite.prepare('update categories set is_archived = 1 where id = ?').run(kids);

    // budgetProgress keeps rendering an archived category that still carries spend, so
    // dropping its limit here would have silently reclassified budgeted spend as
    // unbudgeted the month after somebody archived it.
    expect(copyBudgetsFromPreviousMonth('2026-03', 'household', null)).toBe(1);
    expect(resolveBudget('household', null, kids, '2026-03')).toBe(30000);
  });

  it('does not copy a cleared budget', () => {
    const { db } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-01', amountCents: 80000 });
    clearBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-02' });
    expect(copyBudgetsFromPreviousMonth('2026-03', 'household', null)).toBe(0);
  });

  it('overwrites an existing row for the viewed month', () => {
    const { db, sqlite } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-02', amountCents: 80000 });
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 10000 });
    copyBudgetsFromPreviousMonth('2026-03', 'household', null);
    expect(resolveBudget('household', null, groceries, '2026-03')).toBe(80000);
    expect((sqlite.prepare('select count(*) as c from budgets').get() as { c: number }).c).toBe(2);
  });
});

describe('budgetTotals — review finding 1: unbudgeted spend must not pollute the budgeted ratio', () => {
  it('separates budgeted limit/spend (rows with a resolved limit) from total spend (every non-income row)', () => {
    const { db, spend } = setup();
    const food = categoryIdByName(db, 'Food');
    const kids = categoryIdByName(db, 'Kids');
    upsertBudget({ scope: 'household', userId: null, categoryId: food, month: '2026-03', amountCents: 10000 });
    spend({ categoryId: food, amountCents: -8000 });
    spend({ categoryId: kids, amountCents: -32000 }); // Kids never budgeted this month

    const totals = budgetTotals(budgetProgress('2026-03'));
    // Old bug: totalCents mixed ALL non-income spend against ONLY the budgeted limit,
    // reading as "$40,000 of $10,000 budgeted" (400% over) even though $32,000 of that
    // was never budgeted at all.
    expect(totals).toEqual({ budgetedLimitCents: 10000, budgetedSpentCents: 8000, totalSpentCents: 40000 });
  });
});

describe('budgetProgress — review finding 2: archived-category spend', () => {
  // v1.12.1 (item S / MON-1): this used to assert the child was never rendered as its own row --
  // that was the compounding half of the defect (spend rolled up, but the row that would have
  // explained why was suppressed). An archived child that still carries real spend now surfaces
  // as a read-only row, same as one that still carries a limit; the rollup into the parent is
  // unchanged.
  it("rolls an archived child's spend into its live parent, rendering the child as a read-only row", () => {
    const { db, sqlite, spend } = setup();
    const food = categoryIdByName(db, 'Food');
    const groceries = categoryIdByName(db, 'Groceries');
    const coffee = categoryIdByName(db, 'Coffee');
    sqlite.prepare('update categories set is_archived = 1 where id = ?').run(coffee);
    spend({ categoryId: groceries, amountCents: -20000 });
    spend({ categoryId: coffee, amountCents: -3000 });

    const rows = budgetProgress('2026-03');
    const foodRow = rows.find((r) => r.categoryId === food)!;
    expect(foodRow.spentCents).toBe(23000); // groceries (20000) + archived coffee (3000), no longer dropped
    expect(foodRow.children.some((c) => c.categoryId === coffee)).toBe(true);
  });

  it('surfaces an archived top-level category with real spend as a read-only row and folds it into totalSpentCents', () => {
    const { db, sqlite, spend } = setup();
    const kids = categoryIdByName(db, 'Kids');
    sqlite.prepare('update categories set is_archived = 1 where id = ?').run(kids);
    spend({ categoryId: kids, amountCents: -4000 });

    const rows = budgetProgress('2026-03');
    const kidsRow = rows.find((r) => r.categoryId === kids);
    expect(kidsRow).toBeDefined();
    expect(kidsRow).toMatchObject({ isArchived: true, spentCents: 4000, limitCents: null });
    expect(budgetTotals(rows).totalSpentCents).toBe(4000);
  });

  it('does not surface an archived top-level category with no spend this month', () => {
    const { db, sqlite } = setup();
    const kids = categoryIdByName(db, 'Kids');
    sqlite.prepare('update categories set is_archived = 1 where id = ?').run(kids);
    const rows = budgetProgress('2026-03');
    expect(rows.some((r) => r.categoryId === kids)).toBe(false);
  });
});

/**
 * C-01 (task-2-brief.md): `spendByCategory` is each category's own DIRECT spend, never the
 * rollup (see foldRollup in src/lib/budgets.ts) -- a parent whose spending sits entirely in its
 * children read 0 there, so the naive "archived + no direct spend" top-level test used to drop
 * the parent AND, since the walk only ever iterates top-level rows, every live child beneath it
 * too. One click on Settings -> Managers to archive a parent silently zeroed
 * budgetedLimitCents/budgetedSpentCents/totalSpentCents for the whole subtree and killed every
 * budget_threshold alert for it. This is the v1.12.1 / item S / MON-1 bug (archiving making a
 * LIMIT vanish while SPEND kept counting) one level up -- fixed by asking the child predicate's
 * own three-way question about the parent too, over the rollup rather than the direct map.
 */
describe('budgetProgress — C-01: archiving a parent must not erase its live children', () => {
  it('keeps a live child (and its limit) fully counted before and after its parent is archived', () => {
    const { db, spend } = setup();
    const food = categoryIdByName(db, 'Food');
    const groceries = categoryIdByName(db, 'Groceries');
    const restaurants = categoryIdByName(db, 'Restaurants');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 50000 });
    spend({ categoryId: groceries, amountCents: -60000 });
    spend({ categoryId: restaurants, amountCents: -20000 });

    const before = budgetTotals(budgetProgress('2026-03'));
    expect(before).toEqual({ budgetedLimitCents: 50000, budgetedSpentCents: 60000, totalSpentCents: 80000 });

    archiveCategory(food, true);

    const rows = budgetProgress('2026-03');
    const after = budgetTotals(rows);
    // BEFORE the fix this read {budgetedLimitCents: 0, budgetedSpentCents: 0, totalSpentCents: 0}
    // -- Food had no direct spend of its own (all of it sits on Groceries/Restaurants), so the
    // old test dropped Food and took the whole subtree down with it.
    expect(after).toEqual({ budgetedLimitCents: 50000, budgetedSpentCents: 60000, totalSpentCents: 80000 });
    const foodRow = rows.find((r) => r.categoryId === food);
    expect(foodRow?.children.some((c) => c.categoryId === groceries)).toBe(true);
  });

  it('still drops an archived parent whose entire subtree carries neither spend nor a limit (the dead-clutter rule survives)', () => {
    const { db, sqlite } = setup();
    const fees = categoryIdByName(db, 'Fees');
    const bankFees = categoryIdByName(db, 'Bank Fees');
    const interest = categoryIdByName(db, 'Interest');
    sqlite.prepare('update categories set is_archived = 1 where id in (?, ?, ?)').run(fees, bankFees, interest);

    const rows = budgetProgress('2026-03');
    expect(rows.some((r) => r.categoryId === fees)).toBe(false);
  });

  it('keeps an archived parent that carries only a resolved limit of its own (no spend, no surviving child)', () => {
    const { db, sqlite } = setup();
    const kids = categoryIdByName(db, 'Kids'); // seeded with no children
    upsertBudget({ scope: 'household', userId: null, categoryId: kids, month: '2026-03', amountCents: 30000 });
    sqlite.prepare('update categories set is_archived = 1 where id = ?').run(kids);

    const rows = budgetProgress('2026-03');
    const kidsRow = rows.find((r) => r.categoryId === kids);
    expect(kidsRow).toBeDefined();
    expect(kidsRow).toMatchObject({ isArchived: true, limitCents: 30000, spentCents: 0 });
  });
});

/**
 * C-05 (task-2-brief.md): income categories are stripped from `all` before the parent/child
 * walk (finding 7), so a non-income category whose PARENT is itself an income category (e.g.
 * filed directly under "Salary") has no surviving top-level ancestor left in `all` at all, and
 * the walk only ever iterates `parentId === null` rows -- it can never surface on its own
 * either. Half 1's fix treats a category whose parent is absent from `all` as top-level.
 *
 * Inserted directly via SQL: half 2 (src/lib/categories.ts, createCategory) refuses to let a
 * NEW category end up in this exact shape, so this fixture recreates an
 * EXISTING database's pre-fix state -- the same reason other tests in this file reach for
 * `sqlite.prepare(...)` rather than the public mutators for an archived-with-no-guard state.
 */
describe('budgetProgress — C-05: a non-income child under an income parent', () => {
  it('yields a row with its own limit and spend, rather than vanishing entirely', () => {
    const { db, sqlite, spend } = setup();
    const salary = categoryIdByName(db, 'Salary');
    const workExpenses = sqlite
      .prepare('insert into categories (name, parent_id, is_income, sort_order) values (?, ?, 0, 999) returning id')
      .get('Work expenses', salary) as { id: number };

    upsertBudget({ scope: 'household', userId: null, categoryId: workExpenses.id, month: '2026-03', amountCents: 20000 });
    spend({ categoryId: workExpenses.id, amountCents: -12345 });

    const rows = budgetProgress('2026-03');
    const row = rows.find((r) => r.categoryId === workExpenses.id);
    expect(row).toBeDefined();
    expect(row).toMatchObject({ limitCents: 20000, spentCents: 12345 });
    // Nothing else in this fresh, seeded-only fixture spends or budgets, so the totals pin the
    // exact numbers from the brief's measured defect, not just "a row exists somewhere".
    expect(budgetTotals(rows)).toEqual({ budgetedLimitCents: 20000, budgetedSpentCents: 12345, totalSpentCents: 12345 });
  });
});

describe('categorySpend — review finding 3: scope option', () => {
  it('scope "household" counts everyone, ignoring attributedUserId if one is also passed', () => {
    const { db, alice, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -5000, attributedUserId: alice });
    spend({ categoryId: groceries, amountCents: -3000, attributedUserId: null });
    expect(categorySpend('2026-03', { scope: 'household', attributedUserId: alice }).get(groceries)).toBe(8000);
  });

  it('scope "personal" filters to the given attributedUserId', () => {
    const { db, alice, bob, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -5000, attributedUserId: alice });
    spend({ categoryId: groceries, amountCents: -3000, attributedUserId: bob });
    expect(categorySpend('2026-03', { scope: 'personal', attributedUserId: alice }).get(groceries)).toBe(5000);
  });

  it('throws for scope "personal" without a user, the same trap resolveBudget already guards against', () => {
    setup();
    expect(() => categorySpend('2026-03', { scope: 'personal' })).toThrowError(/requires a user/);
  });
});

describe('budgetProgress — review finding 4: personal scope requires a user', () => {
  it('throws instead of silently returning household spend labelled personal', () => {
    setup();
    expect(() => budgetProgress('2026-03', 'personal', null)).toThrowError(/requires a user/);
  });
});

describe('budgetProgress — review finding 5: a $0 limit is not the same as no limit', () => {
  it('reports 100% and overBudget=true when a $0 limit has real spend against it', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 0 });
    spend({ categoryId: groceries, amountCents: -1500 });
    const row = budgetProgress('2026-03').flatMap((r) => r.children).find((r) => r.categoryId === groceries)!;
    expect(row.limitCents).toBe(0);
    expect(row.pct).toBe(100);
    expect(row.overBudget).toBe(true);
    expect(row.remainingCents).toBe(-1500);
  });

  it('reports 0% and overBudget=false for a $0 limit with no spend', () => {
    const { db } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 0 });
    const row = budgetProgress('2026-03').flatMap((r) => r.children).find((r) => r.categoryId === groceries)!;
    expect(row.pct).toBe(0);
    expect(row.overBudget).toBe(false);
  });

  it('keeps pct null and overBudget=false for no limit at all, distinct from an explicit $0 limit', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -1500 });
    const row = budgetProgress('2026-03').flatMap((r) => r.children).find((r) => r.categoryId === groceries)!;
    expect(row.limitCents).toBeNull();
    expect(row.pct).toBeNull();
    expect(row.overBudget).toBe(false);
  });
});

describe('budgetProgress — review finding 7 (folded): income categories are not budgetable rows', () => {
  it('excludes income categories, and their children, from the returned rows entirely', () => {
    const { db, spend } = setup();
    const income = categoryIdByName(db, 'Income');
    const salary = categoryIdByName(db, 'Salary');
    spend({ categoryId: salary, amountCents: 500000 });
    const rows = budgetProgress('2026-03');
    expect(rows.some((r) => r.categoryId === income)).toBe(false);
    expect(rows.flatMap((r) => r.children).some((c) => c.categoryId === salary)).toBe(false);
  });
});

describe('budgetTotals counts limits set on sub-categories (item S / MON-1, ruling P3)', () => {
  it('sums the children when the parent carries no limit of its own', () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const restaurants = categoryIdByName(db, 'Restaurants');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 60000 });
    upsertBudget({ scope: 'household', userId: null, categoryId: restaurants, month: '2026-03', amountCents: 20000 });
    spend({ categoryId: groceries, amountCents: -50000 });
    spend({ categoryId: restaurants, amountCents: -15000 });

    const totals = budgetTotals(budgetProgress('2026-03'));
    // The defect: this used to be 0, and the dashboard said "$0.00 left in budgets" while the
    // page itself rendered both child limits correctly one row down.
    expect(totals.budgetedLimitCents).toBe(80000);
    expect(totals.budgetedSpentCents).toBe(65000);
    expect(totals.totalSpentCents).toBe(65000);
  });

  it('does not double count: a parent with its own limit supersedes its children (ruling P3)', () => {
    const { db, spend } = setup();
    const food = categoryIdByName(db, 'Food');
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: food, month: '2026-03', amountCents: 100000 });
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 60000 });
    spend({ categoryId: groceries, amountCents: -50000 });

    const totals = budgetTotals(budgetProgress('2026-03'));
    // 100000, NOT 160000: the parent's spentCents already rolls the child's in, so adding both
    // limits would compare one pot of spending against two pots of budget.
    expect(totals.budgetedLimitCents).toBe(100000);
    expect(totals.budgetedSpentCents).toBe(50000);
  });

  it('keeps an archived child that still carries a limit and spend', () => {
    const { db, spend } = setup();
    const restaurants = categoryIdByName(db, 'Restaurants');
    upsertBudget({ scope: 'household', userId: null, categoryId: restaurants, month: '2026-03', amountCents: 20000 });
    spend({ categoryId: restaurants, amountCents: -15000 });
    db.run(sql`update categories set is_archived = 1 where id = ${restaurants}`);

    const rows = budgetProgress('2026-03');
    const food = rows.find((row) => row.categoryName === 'Food');
    expect(food?.children.map((child) => child.categoryName)).toContain('Restaurants');
    // The compounding half of MON-1: the spend kept rolling into Food while the limit vanished,
    // so Food read as over budget for no visible reason.
    expect(budgetTotals(rows).budgetedLimitCents).toBe(20000);
  });

  it('drops an archived child that carries neither a limit nor spend', () => {
    const { db } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    db.run(sql`update categories set is_archived = 1 where id = ${coffee}`);

    const food = budgetProgress('2026-03').find((row) => row.categoryName === 'Food');
    expect(food?.children.map((child) => child.categoryName)).not.toContain('Coffee');
  });
});

/** A parent is the sum of the rows under it, and its own stored limit is the "Everything else" row. */
describe('one budget total: the "Everything else" row', () => {
  const MONTH = '2026-03';
  const HOUSEHOLD = { scope: 'household' as const, userId: null };

  function family() {
    const ctx = setup();
    const ids = {
      food: categoryIdByName(ctx.db, 'Food'),
      groceries: categoryIdByName(ctx.db, 'Groceries'),
      restaurants: categoryIdByName(ctx.db, 'Restaurants'),
      coffee: categoryIdByName(ctx.db, 'Coffee'),
    };
    const stored = (categoryId: number, amountCents: number | null, month = MONTH) =>
      upsertBudget({ ...HOUSEHOLD, categoryId, month, amountCents });
    const save = (categoryId: number, amountCents: number | null, month = MONTH) =>
      saveBudgetRow({ ...HOUSEHOLD, categoryId, month, amountCents });
    const read = (month = MONTH) => {
      const rows = budgetProgress(month);
      const parent = rows.find((row) => row.categoryId === ids.food)!;
      const child = (id: number) => parent.children.find((row) => row.categoryId === id)?.limitCents ?? null;
      return {
        rows,
        parent,
        rest: parent.everythingElse,
        // The figures a person sees: Groceries, Restaurants, Everything else, and the parent's sum.
        figures: [child(ids.groceries), child(ids.restaurants), parent.everythingElse?.limitCents ?? null, parent.limitCents],
        total: budgetTotals(rows).budgetedLimitCents,
      };
    };
    return { ...ctx, ...ids, stored, save, read };
  }

  it('a parent limit above its children becomes a row holding the difference', () => {
    const f = family();
    f.stored(f.food, 110_000);
    f.stored(f.groceries, 80_000);
    f.stored(f.restaurants, 20_000);
    const { figures, total, rest } = f.read();
    expect(figures).toEqual([80_000, 20_000, 10_000, 110_000]);
    expect(total).toBe(110_000);
    expect(rest).toMatchObject({ categoryId: f.food, parentId: f.food, categoryName: 'Everything else in Food', children: [] });
  });

  it('children that already pass the parent limit speak for themselves', () => {
    const f = family();
    f.stored(f.food, 90_000);
    f.stored(f.groceries, 80_000);
    f.stored(f.restaurants, 20_000);
    expect(f.read().figures).toEqual([80_000, 20_000, null, 100_000]);
    expect(f.read().total).toBe(100_000);
  });

  it('children that add up to exactly the parent limit leave no row', () => {
    const f = family();
    f.stored(f.food, 100_000);
    f.stored(f.groceries, 100_000);
    expect(f.read().figures).toEqual([100_000, null, null, 100_000]);
  });

  it('a parent with a limit and no budgeted child keeps it through the row', () => {
    const f = family();
    f.stored(f.food, 90_000);
    f.spend({ categoryId: f.food, amountCents: -1_000 });
    f.spend({ categoryId: f.groceries, amountCents: -7_000 });
    const { figures, rest, parent, total } = f.read();
    expect(figures).toEqual([null, null, 90_000, 90_000]);
    expect(rest).toMatchObject({ spentCents: 8_000, remainingCents: 82_000 });
    expect(parent).toMatchObject({ spentCents: 8_000, remainingCents: 82_000 });
    expect(total).toBe(90_000);
  });

  it('a category with no children keeps its own limit on itself', () => {
    const { db } = setup();
    const solo = db.get<{ id: number }>(sql`insert into categories (name, parent_id, is_income, is_archived) values ('Solo', null, 0, 0) returning id`).id;
    saveBudgetRow({ ...HOUSEHOLD, categoryId: solo, month: MONTH, amountCents: 5_000 });
    const row = budgetProgress(MONTH).find((r) => r.categoryId === solo)!;
    expect(row).toMatchObject({ limitCents: 5_000, everythingElse: null, children: [] });
  });

  it('the row measures spending filed straight to the parent and in children with no budget', () => {
    const f = family();
    f.stored(f.food, 100_000);
    f.stored(f.groceries, 60_000);
    f.spend({ categoryId: f.food, amountCents: -1_000 });
    f.spend({ categoryId: f.groceries, amountCents: -20_000 });
    f.spend({ categoryId: f.coffee, amountCents: -3_000 });
    const { rest, parent, rows } = f.read();
    expect(rest).toMatchObject({ limitCents: 40_000, spentCents: 4_000 });
    expect(parent.spentCents).toBe(24_000);
    // Every dollar is in one line, so the lines and the total cannot disagree.
    const lines = budgetLines(rows);
    expect(lines.map((line) => line.categoryName)).toEqual(['Groceries', 'Everything else in Food']);
    expect(budgetTotals(rows)).toEqual({ budgetedLimitCents: 100_000, budgetedSpentCents: 24_000, totalSpentCents: 24_000 });
  });

  it('with no such row, spending no row covers stays out of the budgeted figure', () => {
    const f = family();
    f.stored(f.groceries, 60_000);
    f.spend({ categoryId: f.groceries, amountCents: -20_000 });
    f.spend({ categoryId: f.coffee, amountCents: -3_000 });
    expect(budgetTotals(f.read().rows)).toEqual({ budgetedLimitCents: 60_000, budgetedSpentCents: 20_000, totalSpentCents: 23_000 });
  });

  it('an archived child with a limit still counts', () => {
    const f = family();
    f.stored(f.food, 100_000);
    f.stored(f.groceries, 60_000);
    f.stored(f.restaurants, 30_000);
    archiveCategory(f.restaurants, true);
    expect(f.read().figures).toEqual([60_000, 30_000, 10_000, 100_000]);
    expect(f.read().total).toBe(100_000);
  });

  it('typing $100 for everything else over children that sum to $1,000 makes the parent $1,100', () => {
    const f = family();
    f.save(f.groceries, 80_000);
    f.save(f.restaurants, 20_000);
    f.save(f.food, 10_000);
    expect(f.read().figures).toEqual([80_000, 20_000, 10_000, 110_000]);
    f.save(f.food, null);
    expect(f.read().figures).toEqual([80_000, 20_000, null, 100_000]);
  });

  it('typing in a child moves only that child', () => {
    const f = family();
    f.stored(f.food, 110_000);
    f.stored(f.groceries, 80_000);
    f.stored(f.restaurants, 20_000);
    f.save(f.groceries, 30_000);
    expect(f.read().figures).toEqual([30_000, 20_000, 10_000, 60_000]);
    f.save(f.groceries, 95_000);
    expect(f.read().figures).toEqual([95_000, 20_000, 10_000, 125_000]);
    f.save(f.groceries, null);
    expect(f.read().figures).toEqual([null, 20_000, 10_000, 30_000]);
  });

  it('lowering a child never brings back a parent limit the children had passed', () => {
    const f = family();
    f.stored(f.food, 50_000);
    f.stored(f.groceries, 80_000);
    f.save(f.groceries, 30_000);
    expect(f.read().figures).toEqual([30_000, null, null, 30_000]);
    f.save(f.groceries, null);
    expect(f.read().figures).toEqual([null, null, null, null]);
  });

  it('the first child budget leaves a parent-only limit as it was', () => {
    const f = family();
    f.stored(f.food, 90_000);
    f.save(f.groceries, 60_000);
    expect(f.read().figures).toEqual([60_000, null, 90_000, 150_000]);
  });

  it('a change now leaves earlier months and later months already set alone', () => {
    const f = family();
    f.stored(f.food, 100_000, '2026-01');
    f.stored(f.groceries, 60_000, '2026-01');
    f.stored(f.groceries, 70_000, '2026-05');
    f.stored(f.food, 120_000, '2026-06');
    const at = (month: string) => f.read(month).figures;
    expect(at('2026-05')).toEqual([70_000, null, 30_000, 100_000]);

    f.save(f.restaurants, 25_000, '2026-03');
    expect(at('2026-02')).toEqual([60_000, null, 40_000, 100_000]);
    expect(at('2026-03')).toEqual([60_000, 25_000, 40_000, 125_000]);
    expect(at('2026-05')).toEqual([70_000, 25_000, 30_000, 125_000]);
    expect(at('2026-06')).toEqual([70_000, 25_000, 50_000, 145_000]);

    f.save(f.food, 5_000, '2026-03');
    expect(at('2026-02')).toEqual([60_000, null, 40_000, 100_000]);
    expect(at('2026-03')).toEqual([60_000, 25_000, 5_000, 90_000]);
  });

  it('everything else typed now holds its figure when a child is already set to change later', () => {
    const f = family();
    f.stored(f.groceries, 60_000, '2026-01');
    f.stored(f.groceries, 70_000, '2026-05');
    f.save(f.food, 5_000, '2026-03');
    expect(f.read('2026-04').figures).toEqual([60_000, null, 5_000, 65_000]);
    expect(f.read('2026-06').figures).toEqual([70_000, null, 5_000, 75_000]);
  });

  it('personal and household rows stay apart', () => {
    const f = family();
    f.save(f.food, 10_000);
    saveBudgetRow({ scope: 'personal', userId: f.alice, categoryId: f.food, month: MONTH, amountCents: 2_000 });
    expect(f.read().figures[2]).toBe(10_000);
    expect(budgetTotals(budgetProgress(MONTH, 'personal', f.alice)).budgetedLimitCents).toBe(2_000);
  });

  it('copying last month brings each row over beside a child budgeted this month', () => {
    const f = family();
    f.stored(f.food, 100_000, '2026-02');
    f.stored(f.groceries, 60_000, '2026-02');
    f.save(f.groceries, null, MONTH);
    f.save(f.food, null, MONTH);
    f.save(f.restaurants, 25_000, MONTH);
    expect(copyBudgetsFromPreviousMonth(MONTH, 'household', null)).toBe(2);
    expect(f.read().figures).toEqual([60_000, 25_000, 40_000, 125_000]);
  });

  it('rollover on a parent saves up for its own row, not for its children', () => {
    const f = family();
    f.stored(f.food, 100_000, '2026-01');
    f.stored(f.groceries, 60_000, '2026-01');
    setRollover({ ...HOUSEHOLD, categoryId: f.food, enabled: true, startMonth: '2026-01' });
    f.spend({ categoryId: f.groceries, amountCents: -10_000, date: '2026-02-10' });
    f.spend({ categoryId: f.coffee, amountCents: -15_000, date: '2026-02-10' });
    f.spend({ categoryId: f.food, amountCents: -40_000, date: '2026-01-10' });
    const { rest, parent, total } = f.read();
    // January spent all of its $400 straight on Food; February left $250.
    expect(rest).toMatchObject({ baseLimitCents: 40_000, carryCents: 25_000, limitCents: 65_000 });
    expect(parent).toMatchObject({ baseLimitCents: 100_000, carryCents: 25_000, limitCents: 125_000 });
    expect(total).toBe(125_000);
  });

  it('budgetFigureSeries reads the same figure the parent line shows, month by month', () => {
    const f = family();
    f.stored(f.food, 100_000, '2026-01');
    f.stored(f.groceries, 60_000, '2026-02');
    f.stored(f.restaurants, 70_000, '2026-03');
    const months = ['2025-12', '2026-01', '2026-02', '2026-03'];
    const series = budgetFigureSeries('household', null, f.food, months);
    expect([...series.values()]).toEqual([null, 100_000, 100_000, 130_000]);
    for (const month of months) expect(series.get(month)).toBe(f.read(month).parent.limitCents);
    expect([...budgetFigureSeries('household', null, f.groceries, months).values()]).toEqual([null, null, 60_000, 60_000]);
  });
});

describe('flattenBudgetRows (moved here from notify/evaluate/pace.ts, ruling P2)', () => {
  it('returns parents and children in depth-first order', () => {
    const { db } = setup();
    upsertBudget({
      scope: 'household',
      userId: null,
      categoryId: categoryIdByName(db, 'Groceries'),
      month: '2026-03',
      amountCents: 60000,
    });
    const names = flattenBudgetRows(budgetProgress('2026-03')).map((row) => row.categoryName);
    expect(names.indexOf('Food')).toBeLessThan(names.indexOf('Groceries'));
  });
});

/**
 * C-02 (Task 1). Mirrors tests/lib/reports.test.ts:778-845's "loan principal movements are
 * excluded from spend/income" describe block one for one, applied to budgets.ts's own aggregates
 * instead of reports.ts's -- before this fix, ONLY reports.ts applied NOT_PRINCIPAL_MOVEMENT, so
 * a loan-linked row that had already picked up a category from an import rule read as $0 spend
 * on Reports and thousands of dollars of spend (or a phantom refund) on Budgets, on the same
 * dashboard. Every fixture below files the loan-linked row under Groceries (not left
 * uncategorized), because that is the measured defect: ELIGIBLE (src/lib/categorize/engine.ts)
 * does not exclude loan-linked rows from auto-categorisation, so "gets a category, then gets
 * linked to a loan" is the common path, not an exotic one.
 */
describe('loan principal movements are excluded from budget spend too (C-02)', () => {
  it('a categorized lend-out is not spend', () => {
    const { alice, db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const loanId = seedLoanItem(alice, 'lent');
    const txnId = spend({ categoryId: groceries, amountCents: -450_000, date: '2026-03-10' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: loanId });

    // Before item 8a reached budgets.ts, this read 600000 -- Groceries at $4,500.00 against
    // whatever limit was set, a fabricated overspend.
    expect(categorySpend('2026-03').get(groceries) ?? 0).toBe(0);
  });

  it('being repaid on a lent loan is not a phantom refund that shrinks real spend', () => {
    const { alice, db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const loanId = seedLoanItem(alice, 'lent');
    spend({ categoryId: groceries, amountCents: -5000, date: '2026-03-05' }); // real $50 spend
    const repaymentTxnId = spend({ categoryId: groceries, amountCents: 450_000, date: '2026-03-11' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: repaymentTxnId, itemId: loanId });

    // Before item 8a reached budgets.ts, this netted to -445000 -- Groceries reading a $4,450
    // "refund" vastly larger than anything actually bought, and (via effectiveBudget's rollover
    // walk) manufacturing a phantom carry into next month.
    expect(categorySpend('2026-03').get(groceries)).toBe(5000);
  });

  it('MUST-13.2 still holds: repaying a debt we owe IS spend', () => {
    const { alice, db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const loanId = seedLoanItem(alice, 'owed');
    const txnId = spend({ categoryId: groceries, amountCents: -50_000, date: '2026-03-10' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: loanId });

    // This is the ONE loan movement NOT_PRINCIPAL_MOVEMENT deliberately leaves alone -- a fix
    // that excluded it too would be wrong, not merely incomplete.
    expect(categorySpend('2026-03').get(groceries)).toBe(50_000);
  });

  it('MUST-11.16 tie-break survives the move: a transaction funding two loans stays counted the moment ANY link is an owed repayment', () => {
    const { alice, db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const owedLoanId = seedLoanItem(alice, 'owed');
    const lentLoanId = seedLoanItem(alice, 'lent');
    const txnId = spend({ categoryId: groceries, amountCents: -50_000, date: '2026-03-10' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: owedLoanId });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: lentLoanId });

    expect(categorySpend('2026-03').get(groceries)).toBe(50_000);
  });

  it('the drill-down agrees with the total: categoryTransactions lists exactly the rows categorySpend summed', () => {
    const { alice, db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const loanId = seedLoanItem(alice, 'lent');
    const txnId = spend({ categoryId: groceries, amountCents: -450_000, date: '2026-03-10' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: loanId });

    expect(categorySpend('2026-03').get(groceries) ?? 0).toBe(0);
    expect(categoryTransactions('2026-03', groceries, {}, HOUSEHOLD_VIEWER)).toEqual([]);
  });

  it('budgetTotals(budgetProgress(...)) reflects it: a $4,500 lend-out never inflates the Budgets card', () => {
    const { alice, db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-03', amountCents: 50000 });
    const loanId = seedLoanItem(alice, 'lent');
    const txnId = spend({ categoryId: groceries, amountCents: -450_000, date: '2026-03-10' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: loanId });

    const rows = budgetProgress('2026-03');
    const groceriesRow = rows.flatMap((r) => r.children).find((r) => r.categoryId === groceries)!;
    expect(groceriesRow.spentCents).toBe(0);
    expect(groceriesRow.overBudget).toBe(false);
    expect(budgetTotals(rows)).toMatchObject({ budgetedSpentCents: 0, totalSpentCents: 0 });
  });
});

/**
 * Review C3. budgetProgress asked two questions per category (its limit, and whether it rolls
 * over), and every rollover category then re-ran a 24-month GROUP BY that had already computed
 * every other category's answer in the same pass. Forty categories cost eighty queries plus a
 * series each -- and the dashboard calls this three times per render.
 */
describe('C3: budgetProgress reads in batches, not per category', () => {
  function manyCategories(count: number): number[] {
    const ids: number[] = [];
    for (let index = 0; index < count; index += 1) {
      ids.push(
        current!.db.get<{ id: number }>(sql`
          insert into categories (name, parent_id, is_income, is_archived)
          values (${`Cat ${index}`}, null, 0, 0) returning id`).id,
      );
    }
    return ids;
  }

  /** Statements prepared while `run` executes -- better-sqlite3 exposes no counter. */
  function statements(run: () => void): number {
    let prepared = 0;
    const original = current!.sqlite.prepare.bind(current!.sqlite);
    const spy = vi.spyOn(current!.sqlite, 'prepare').mockImplementation(((text: string) => {
      prepared += 1;
      return original(text);
    }) as TestDb['sqlite']['prepare']);
    try {
      run();
    } finally {
      spy.mockRestore();
    }
    return prepared;
  }

  it('costs a handful of statements for forty budgeted categories', () => {
    setup();
    for (const categoryId of manyCategories(40)) {
      upsertBudget({ scope: 'household', userId: null, categoryId, month: '2026-03', amountCents: 10_000 });
    }
    expect(statements(() => void budgetProgress('2026-03'))).toBeLessThanOrEqual(8);
  });

  /** And the rollover series is one pass across every category that carries one, not one each. */
  it('does not re-run the lookback series per rollover category', () => {
    setup();
    const ids = manyCategories(20);
    for (const categoryId of ids) {
      upsertBudget({ scope: 'household', userId: null, categoryId, month: '2026-01', amountCents: 10_000 });
      setRollover({ scope: 'household', userId: null, categoryId, enabled: true, startMonth: '2026-01' });
    }
    expect(statements(() => void budgetProgress('2026-03'))).toBeLessThanOrEqual(10);
  });

  it('reports the same figures it did before the batching', () => {
    const { spend } = setup();
    const groceries = categoryIdByName(current!.db, 'Groceries');
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: '2026-01', amountCents: 50_000 });
    setRollover({ scope: 'household', userId: null, categoryId: groceries, enabled: true, startMonth: '2026-01' });
    spend({ categoryId: groceries, amountCents: -20_000, date: '2026-01-10' });
    spend({ categoryId: groceries, amountCents: -10_000, date: '2026-02-10' });
    spend({ categoryId: groceries, amountCents: -5_000, date: '2026-03-10' });

    const row = flattenBudgetRows(budgetProgress('2026-03')).find((r) => r.categoryId === groceries)!;
    // January left $300 and February $400 unspent, so March carries $700 on top of its own $500.
    expect(row).toMatchObject({ baseLimitCents: 50_000, carryCents: 70_000, limitCents: 120_000, spentCents: 5_000 });
    // The unbatched path, asked directly, must agree figure for figure.
    expect(effectiveBudget('household', null, groceries, '2026-03')).toEqual({
      baseCents: 50_000,
      carryCents: 70_000,
      effectiveCents: 120_000,
    });
  });
});

/** v1.63.0 (plan 2026-11-12, Lane A, A3). A personal budget counts the parts that are the person's own. */
describe('budgets: a split part person (v1.63.0)', () => {
  it('categorySpend and the rollover series count a part for the person it was set to', () => {
    const fx = buildSplitPersonFixture();
    current = fx.t;
    expect(categorySpend('2026-03', { scope: 'personal', attributedUserId: fx.sam }).get(fx.dining)).toBe(4000);
    expect(categorySpend('2026-03', { scope: 'personal', attributedUserId: fx.alex }).get(fx.dining)).toBeUndefined();
    expect(categorySpend('2026-03', { scope: 'personal', attributedUserId: fx.alex }).get(fx.groceries)).toBe(8000);
    expect([...categorySpendWithRollupSeries('personal', fx.sam, fx.dining, ['2026-02', '2026-03'])]).toEqual([
      ['2026-02', 0],
      ['2026-03', 4000],
    ]);
    expect([...categorySpendWithRollupSeries('personal', fx.alex, fx.dining, ['2026-03'])]).toEqual([['2026-03', 0]]);
  });

  it('categoryTransactions lists the person own part, carrying its splitId', () => {
    const fx = buildSplitPersonFixture();
    current = fx.t;
    expect(categoryTransactions('2026-03', fx.dining, { scope: 'personal', attributedUserId: fx.sam }, fx.admin)).toEqual([
      expect.objectContaining({ id: fx.maple, amountCents: -4000, splitId: fx.parts.dining, parentAmountCents: -15000 }),
    ]);
    expect(categoryTransactions('2026-03', fx.dining, { scope: 'personal', attributedUserId: fx.alex }, fx.admin)).toEqual([]);
    // The household card still holds every part.
    expect(categoryTransactions('2026-03', fx.dining, { scope: 'household' }, fx.admin)).toHaveLength(1);
  });

  it('a self viewer reads only their own parts, and never the whole charge', () => {
    const fx = buildSplitPersonFixture();
    current = fx.t;
    // Alex asking for Sam's card gets nothing, not a rewrite to his own rows.
    expect(categoryTransactions('2026-03', fx.dining, { scope: 'personal', attributedUserId: fx.sam }, fx.self(fx.alex))).toEqual([]);
    const own = categoryTransactions('2026-03', fx.dining, { scope: 'personal', attributedUserId: fx.sam }, fx.self(fx.sam));
    expect(own).toEqual([expect.objectContaining({ id: fx.maple, amountCents: -4000, splitId: fx.parts.dining })]);
    expect(JSON.stringify(own)).not.toContain('-15000');
    // Alex's own Groceries part: his share of the charge, not the -150.00 it was split from.
    const alexGroceries = categoryTransactions('2026-03', fx.groceries, { scope: 'personal', attributedUserId: fx.alex }, fx.self(fx.alex));
    expect(alexGroceries).toEqual([expect.objectContaining({ amountCents: -8000, parentAmountCents: -8000 })]);
  });

  it('with every part following, the personal figures are exactly what v1.62.0 gave', () => {
    const fx = buildSplitPersonFixture({ allFollow: true });
    current = fx.t;
    expect(new Map(categorySpend('2026-03', { scope: 'personal', attributedUserId: fx.alex }))).toEqual(
      new Map([
        [fx.groceries, 8000],
        [fx.dining, 4000],
        [fx.supplies, 3000],
      ]),
    );
    expect(categoryTransactions('2026-03', fx.dining, { scope: 'personal', attributedUserId: fx.alex }, fx.admin)).toEqual([
      expect.objectContaining({ amountCents: -4000, parentAmountCents: -15000 }),
    ]);
    expect(categoryTransactions('2026-03', fx.dining, { scope: 'personal', attributedUserId: fx.alex }, fx.self(fx.alex))).toEqual([
      expect.objectContaining({ amountCents: -4000, parentAmountCents: -15000 }),
    ]);
  });
});
