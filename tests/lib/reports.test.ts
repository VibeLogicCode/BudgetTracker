import { describe, it, expect, afterEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { createSeededTestDb, categoryIdByName, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import type { Viewer } from '@/lib/auth/viewer';
import {
  UNATTRIBUTED_LABEL,
  cashflowForRange,
  cashflowTrend,
  trimLeadingEmptyMonths,
  categoryBreakdown,
  categoryMonthOverMonth,
  largestPurchases,
  personSpendSplit,
  savingsRate,
  toCsv,
  topMerchants,
  transactionsCsv,
  type MonthTrendRow,
} from '@/lib/reports';
import { nowIso } from '@/lib/clock';
import { netSpentCents } from '@/lib/money';
import { upsertRuleFromCorrection } from '@/lib/categorize/rules';
import { assignTransactionToLoan } from '@/lib/loans';
import { setTransactionSplits } from '@/lib/splits';
import { HOUSEHOLD_VIEWER } from '@/lib/auth/viewer';
import { buildSplitPersonFixture } from '../helpers/split-person-fixture';
import { buildYearEndFixture, type YearEndFixture } from '../helpers/year-end-fixture';

// v1.13.0 ruling R2: every aggregate under test here now takes a viewer as its last argument.
// A household viewer's ownerScope() is always null, so passing this constant reproduces the
// pre-v1.13.0 unscoped behaviour every one of these pre-existing tests already assumes.
const HOUSEHOLD: Viewer = { id: 1, role: 'admin', visibility: 'household' };

let current: TestDb | null = null;
afterEach(() => {
  current?.cleanup();
  current = null;
});

function setup() {
  current = createSeededTestDb();
  const alice = insertTestUser(current.db, { name: 'Alice', username: 'alice' });
  const bob = insertTestUser(current.db, { name: 'Bob', username: 'bob' });
  const account = insertTestAccount(current.db, { name: 'Joint Chequing' });

  const add = (over: {
    categoryId: number | null;
    amountCents: number;
    date?: string;
    attributedUserId?: number | null;
    isTransfer?: boolean;
    merchant?: string;
  }) => {
    const merchant = over.merchant ?? 'TIM HORTONS';
    const row = current!.db.get<{ id: number }>(sql`
      insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, category_id, categorization_source, is_transfer, attributed_user_id, created_by, created_at, updated_at)
      values (${account}, ${over.date ?? '2026-03-10'}, ${merchant}, ${merchant}, ${over.amountCents}, ${over.categoryId}, 'manual', ${over.isTransfer ? 1 : 0}, ${over.attributedUserId ?? null}, ${alice}, ${nowIso()}, ${nowIso()})
      returning id`);
    return row.id;
  };
  return { db: current.db, sqlite: current.sqlite, alice, bob, account, add };
}

/**
 * A loan-kind warranty_items row (item 8a fixture). `loan_direction` is spelled out explicitly on
 * every insert -- unlike some other loan fixtures in this repo that omit it to prove the column
 * DEFAULT -- because these tests exist specifically to tell 'owed' and 'lent' apart.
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

const MARCH = { from: '2026-03-01', to: '2026-03-31' };

describe('categoryBreakdown', () => {
  it('nets refunds and excludes transfers', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: groceries, amountCents: -12000 });
    add({ categoryId: groceries, amountCents: 2000 });
    add({ categoryId: groceries, amountCents: -99999, isTransfer: true });

    const rows = categoryBreakdown(MARCH, HOUSEHOLD);
    expect(rows.find((r) => r.categoryId === groceries)?.spentCents).toBe(10000);
  });

  it('includes an Uncategorized bucket with a null id', () => {
    const { add } = setup();
    add({ categoryId: null, amountCents: -4000 });
    const rows = categoryBreakdown(MARCH, HOUSEHOLD);
    expect(rows.find((r) => r.categoryId === null)).toMatchObject({ categoryName: 'Uncategorized', spentCents: 4000 });
  });

  it('excludes income categories by default and can include them', () => {
    const { db, add } = setup();
    const salary = categoryIdByName(db, 'Salary');
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: salary, amountCents: 500000 });
    add({ categoryId: groceries, amountCents: -12000 });

    expect(categoryBreakdown(MARCH, HOUSEHOLD).some((r) => r.categoryId === salary)).toBe(false);
    const withIncome = categoryBreakdown({ ...MARCH, includeIncome: true }, HOUSEHOLD);
    expect(withIncome.find((r) => r.categoryId === salary)?.spentCents).toBe(-500000);
  });

  it('rolls children into their parent when asked', () => {
    const { db, add } = setup();
    const food = categoryIdByName(db, 'Food');
    const groceries = categoryIdByName(db, 'Groceries');
    const coffee = categoryIdByName(db, 'Coffee');
    add({ categoryId: food, amountCents: -1000 });
    add({ categoryId: groceries, amountCents: -20000 });
    add({ categoryId: coffee, amountCents: -3000 });

    const flat = categoryBreakdown(MARCH, HOUSEHOLD);
    expect(flat.find((r) => r.categoryId === food)?.spentCents).toBe(1000);

    const rolled = categoryBreakdown({ ...MARCH, rollup: true }, HOUSEHOLD);
    expect(rolled.find((r) => r.categoryId === food)?.spentCents).toBe(24000);
    expect(rolled.some((r) => r.categoryId === groceries)).toBe(false);
  });

  /**
   * v1.21.0 plan, item 2 (reports half). With rollup off, the direct-to-parent bucket used to
   * be emitted under the parent's own plain name -- reading exactly like the parent's TOTAL
   * ($1,000) when it is only the slice never assigned to a sub-category, while Groceries and
   * Coffee sat right beside it also named for themselves. Same vocabulary as the Budgets
   * breakdown's "Not in a sub-category" row (budgets-client.tsx) fixes both readings at once.
   * The ROLLED bucket is unaffected -- it already IS "parent plus every child", so it keeps
   * Food's own name.
   *
   * The label is QUALIFIED with the category's name here ("Food -- not in a sub-category") while
   * the Budgets card's row says only "Not in a sub-category". Deliberate, not drift: on Budgets
   * that row renders nested INSIDE Food's own breakdown, so the enclosing card already says which
   * category it belongs to. These rows land in FLAT lists with no such enclosure -- the weekly
   * digest (src/lib/notify/evaluate/digest.ts) is the only non-rollup consumer today -- where a
   * bare label would name no category at all, saying strictly less than the plain name it
   * replaced.
   */
  it('names the flat, direct-to-parent bucket "Not in a sub-category"; the rolled bucket keeps the parent\'s own name', () => {
    const { db, add } = setup();
    const food = categoryIdByName(db, 'Food');
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: food, amountCents: -1000 });
    add({ categoryId: groceries, amountCents: -20000 });

    const flat = categoryBreakdown(MARCH, HOUSEHOLD);
    expect(flat.find((r) => r.categoryId === food)?.categoryName).toBe('Food — not in a sub-category');
    expect(flat.find((r) => r.categoryId === groceries)?.categoryName).toBe('Groceries');

    const rolled = categoryBreakdown({ ...MARCH, rollup: true }, HOUSEHOLD);
    expect(rolled.find((r) => r.categoryId === food)?.categoryName).toBe('Food');
  });

  /**
   * F-01 (v1.31.0). The `— not in a sub-category` NAME above is not enough for a caller that has
   * to build a drill-down link for the row: a link that asks for `?category=<parentId>` without
   * `exact=1` lists the parent AND every child, which is a strictly larger set than the amount
   * beside the link. `direct` is that same judgement as a field, so the Reports and Income cards
   * read it instead of re-deriving "is this id somebody's parentId" from the category tree (or,
   * worse, string-matching the em dash in the label).
   */
  it('flags the direct-to-parent bucket, so a drill-down link can ask for that category ALONE', () => {
    const { db, add } = setup();
    const food = categoryIdByName(db, 'Food');
    const groceries = categoryIdByName(db, 'Groceries');
    const kids = categoryIdByName(db, 'Kids');
    add({ categoryId: food, amountCents: -1000 });
    add({ categoryId: groceries, amountCents: -20000 });
    add({ categoryId: kids, amountCents: -1500 });
    add({ categoryId: null, amountCents: -900 });

    const flat = categoryBreakdown(MARCH, HOUSEHOLD);
    expect(flat.find((r) => r.categoryId === food)?.direct).toBe(true);
    expect(flat.find((r) => r.categoryId === groceries)?.direct).toBe(false);
    // A childless top-level category's bucket IS everything under it, so it is not "direct".
    expect(flat.find((r) => r.categoryId === kids)?.direct).toBe(false);
    expect(flat.find((r) => r.categoryId === null)?.direct).toBe(false);

    // Rolled up, a parent's bucket already IS parent-plus-children, so nothing is direct-only.
    const rolled = categoryBreakdown({ ...MARCH, rollup: true }, HOUSEHOLD);
    expect(rolled.find((r) => r.categoryId === food)?.direct).toBe(false);
  });

  /**
   * F-04 (v1.31.0), the read the "Income by source" card is built on. Rollup is deliberately OFF
   * for it: the seeded tree files payroll under Income > Salary, so a rolled-up read answers
   * "income: $6,000" -- the single figure the dashboard already shows and the exact question the
   * card exists to break apart.
   */
  it('with income included and rollup off, gives one row per income source', () => {
    const { db, add } = setup();
    const income = categoryIdByName(db, 'Income');
    const salary = categoryIdByName(db, 'Salary');
    const other = categoryIdByName(db, 'Other Income');
    add({ categoryId: salary, amountCents: 500000 });
    add({ categoryId: other, amountCents: 30000 });
    add({ categoryId: income, amountCents: 7000 });
    add({ categoryId: categoryIdByName(db, 'Groceries'), amountCents: -12000 });

    const rows = categoryBreakdown({ ...MARCH, includeIncome: true }, HOUSEHOLD).filter((r) => r.isIncome);
    expect(rows.map((r) => [r.categoryName, r.spentCents, r.direct])).toEqual(
      expect.arrayContaining([
        ['Salary', -500000, false],
        ['Other Income', -30000, false],
        ['Income — not in a sub-category', -7000, true],
      ]),
    );
    expect(rows).toHaveLength(3);
  });

  /** A top-level category with no children (the seeded 'Kids' category has none) has nothing to
   *  disambiguate it from, so it keeps its plain name even with rollup off. */
  it('a childless top-level category keeps its plain name, flat', () => {
    const { db, add } = setup();
    const kids = categoryIdByName(db, 'Kids');
    add({ categoryId: kids, amountCents: -1500 });

    const flat = categoryBreakdown(MARCH, HOUSEHOLD);
    expect(flat.find((r) => r.categoryId === kids)?.categoryName).toBe('Kids');
  });

  it('respects the date range and the person filter', () => {
    const { db, alice, bob, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: groceries, amountCents: -1000, date: '2026-02-28' });
    add({ categoryId: groceries, amountCents: -2000, date: '2026-03-01', attributedUserId: alice });
    add({ categoryId: groceries, amountCents: -3000, date: '2026-03-31', attributedUserId: bob });
    add({ categoryId: groceries, amountCents: -4000, date: '2026-04-01' });

    expect(categoryBreakdown(MARCH, HOUSEHOLD).find((r) => r.categoryId === groceries)?.spentCents).toBe(5000);
    expect(categoryBreakdown({ ...MARCH, attributedUserId: alice }, HOUSEHOLD).find((r) => r.categoryId === groceries)?.spentCents).toBe(2000);
  });

  it('sorts by spend, highest first', () => {
    const { db, add } = setup();
    add({ categoryId: categoryIdByName(db, 'Coffee'), amountCents: -1000 });
    add({ categoryId: categoryIdByName(db, 'Groceries'), amountCents: -9000 });
    const rows = categoryBreakdown(MARCH, HOUSEHOLD);
    expect(rows[0].categoryName).toBe('Groceries');
  });
});

describe('cashflowTrend', () => {
  it('separates income from spend and excludes transfers', () => {
    const { db, add } = setup();
    const salary = categoryIdByName(db, 'Salary');
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: salary, amountCents: 500000, date: '2026-03-01' });
    add({ categoryId: groceries, amountCents: -120000, date: '2026-03-05' });
    add({ categoryId: null, amountCents: -30000, date: '2026-03-06' });
    add({ categoryId: null, amountCents: -900000, date: '2026-03-07', isTransfer: true });

    const trend = cashflowTrend(3, { endMonth: '2026-03' }, HOUSEHOLD);
    expect(trend.map((r) => r.month)).toEqual(['2026-01', '2026-02', '2026-03']);
    const march = trend[2];
    expect(march.incomeCents).toBe(500000);
    expect(march.spendCents).toBe(150000);
    expect(march.netCents).toBe(350000);
  });

  it('never lets a refund inflate income', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: groceries, amountCents: 5000, date: '2026-03-05' });
    const march = cashflowTrend(1, { endMonth: '2026-03' }, HOUSEHOLD)[0];
    expect(march.incomeCents).toBe(0);
    expect(march.spendCents).toBe(-5000);
  });

  it('emits zero-filled months with no activity', () => {
    setup();
    const trend = cashflowTrend(12, { endMonth: '2026-03' }, HOUSEHOLD);
    expect(trend).toHaveLength(12);
    expect(trend[0].month).toBe('2025-04');
    expect(trend.every((r) => r.incomeCents === 0 && r.spendCents === 0)).toBe(true);
  });

  it('can scope to one person', () => {
    const { db, alice, bob, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: groceries, amountCents: -10000, date: '2026-03-05', attributedUserId: alice });
    add({ categoryId: groceries, amountCents: -20000, date: '2026-03-06', attributedUserId: bob });
    add({ categoryId: groceries, amountCents: -30000, date: '2026-03-07', attributedUserId: null });

    expect(cashflowTrend(1, { endMonth: '2026-03' }, HOUSEHOLD)[0].spendCents).toBe(60000);
    expect(cashflowTrend(1, { endMonth: '2026-03', attributedUserId: alice }, HOUSEHOLD)[0].spendCents).toBe(10000);
    expect(cashflowTrend(1, { endMonth: '2026-03', attributedUserId: 'unattributed' }, HOUSEHOLD)[0].spendCents).toBe(30000);
  });
});

/**
 * v1.60.0 item 2. With no category, a credit cannot be told from income (decision 9), so it no
 * longer nets against spending: Spent is categorized spending net of its refunds plus
 * uncategorized money out in full, and the credit is its own figure. Net is the cash difference,
 * exactly what v1.59.1 gave.
 */
describe('cashflowTrend: uncategorized money in never reduces Spent (v1.60.0 item 2)', () => {
  function seedMarch() {
    const ctx = setup();
    const salary = categoryIdByName(ctx.db, 'Salary');
    const groceries = categoryIdByName(ctx.db, 'Groceries');
    ctx.add({ categoryId: salary, amountCents: 100_000, date: '2026-03-01', merchant: 'PAYROLL' });
    ctx.add({ categoryId: null, amountCents: -8_000, date: '2026-03-04', merchant: 'MAPLE GROCER' });
    ctx.add({ categoryId: null, amountCents: 2_500, date: '2026-03-06', merchant: 'MAPLE GROCER' });
    ctx.add({ categoryId: groceries, amountCents: -4_000, date: '2026-03-08', merchant: 'MAPLE GROCER' });
    ctx.add({ categoryId: groceries, amountCents: 1_000, date: '2026-03-09', merchant: 'MAPLE GROCER' });
    return { ...ctx, salary, groceries };
  }

  it('Spent counts uncategorized money out only, a categorized refund still nets, and Net is unchanged', () => {
    seedMarch();
    const [march] = cashflowTrend(1, { endMonth: '2026-03' }, HOUSEHOLD);
    // 80.00 uncategorized out + (40.00 - 10.00 refund) categorized = 110.00.
    expect(march).toEqual({ month: '2026-03', incomeCents: 100_000, uncategorizedInCents: 2_500, spendCents: 11_000, netCents: 91_500 });
    // v1.59.1's Net: income minus every non-income row netted together.
    expect(march.netCents).toBe(100_000 - netSpentCents(-8_000 + 2_500 - 4_000 + 1_000));
  });

  it('a transfer is still in no figure, and a self viewer gets only their own uncategorized money in', () => {
    const { alice, bob, add } = seedMarch();
    add({ categoryId: null, amountCents: 50_000, date: '2026-03-10', isTransfer: true });
    add({ categoryId: null, amountCents: 1_200, date: '2026-03-11', attributedUserId: alice });
    add({ categoryId: null, amountCents: 3_400, date: '2026-03-12', attributedUserId: bob });
    expect(cashflowTrend(1, { endMonth: '2026-03' }, HOUSEHOLD)[0].uncategorizedInCents).toBe(2_500 + 1_200 + 3_400);
    const aliceSelf: Viewer = { id: alice, role: 'member', visibility: 'self' };
    expect(cashflowTrend(1, { endMonth: '2026-03', attributedUserId: bob }, aliceSelf)[0]).toMatchObject({
      uncategorizedInCents: 1_200,
      spendCents: 0,
      netCents: 1_200,
    });
  });

  it('a month holding only an uncategorized credit is real history, so the leading trim keeps it', () => {
    const { db, add } = setup();
    add({ categoryId: null, amountCents: 5_000, date: '2026-02-10' });
    add({ categoryId: categoryIdByName(db, 'Groceries'), amountCents: -3_000, date: '2026-03-05' });
    const trimmed = trimLeadingEmptyMonths(cashflowTrend(3, { endMonth: '2026-03' }, HOUSEHOLD));
    expect(trimmed.map((row) => row.month)).toEqual(['2026-02', '2026-03']);
    expect(trimmed[0]).toEqual({ month: '2026-02', incomeCents: 0, uncategorizedInCents: 5_000, spendCents: 0, netCents: 5_000 });
  });

  it('trimLeadingEmptyMonths keeps a leading row whose only figure is uncategorized money in', () => {
    const quiet = { incomeCents: 0, uncategorizedInCents: 0, spendCents: 0, netCents: 0 };
    const rows: MonthTrendRow[] = [
      { month: '2026-01', ...quiet },
      { month: '2026-02', ...quiet, uncategorizedInCents: 700, netCents: 700 },
      { month: '2026-03', ...quiet },
    ];
    expect(trimLeadingEmptyMonths(rows).map((row) => row.month)).toEqual(['2026-02', '2026-03']);
  });
});

/**
 * v1.60.0 item 4. One range, the same buckets and scope rule as cashflowTrend, from the same query
 * helper -- the Dashboard's "vs Feb 1-18" reads it.
 */
describe('cashflowForRange (v1.60.0 item 4)', () => {
  /** Transfers, a split, a refund, uncategorized rows both ways, and two people. */
  function seedMixed() {
    const ctx = setup();
    const salary = categoryIdByName(ctx.db, 'Salary');
    const groceries = categoryIdByName(ctx.db, 'Groceries');
    const gas = categoryIdByName(ctx.db, 'Gas');
    ctx.add({ categoryId: salary, amountCents: 300_000, date: '2026-03-01', attributedUserId: ctx.alice, merchant: 'PAYROLL' });
    ctx.add({ categoryId: groceries, amountCents: -12_000, date: '2026-03-03', attributedUserId: ctx.bob, merchant: 'MAPLE GROCER' });
    ctx.add({ categoryId: groceries, amountCents: 2_000, date: '2026-03-05', attributedUserId: ctx.bob, merchant: 'MAPLE GROCER' });
    ctx.add({ categoryId: null, amountCents: -6_500, date: '2026-03-12', attributedUserId: ctx.alice, merchant: 'FUEL STOP 12' });
    ctx.add({ categoryId: null, amountCents: 4_200, date: '2026-03-15', attributedUserId: ctx.alice, merchant: 'E-TRANSFER' });
    ctx.add({ categoryId: null, amountCents: -90_000, date: '2026-03-16', isTransfer: true, merchant: 'TO SAVINGS' });
    const split = ctx.add({ categoryId: groceries, amountCents: -10_000, date: '2026-03-20', attributedUserId: ctx.alice, merchant: 'MAPLE GROCER' });
    setTransactionSplits({
      txnId: split,
      parts: [
        { categoryId: groceries, amountCents: -7_000 },
        { categoryId: gas, amountCents: -3_000 },
      ],
      userId: ctx.alice,
    });
    ctx.add({ categoryId: null, amountCents: 1_500, date: '2026-03-28', attributedUserId: ctx.bob, merchant: 'E-TRANSFER' });
    return ctx;
  }

  it('over a whole month equals that month of cashflowTrend, for every scope and a self viewer', () => {
    const { alice, bob } = seedMixed();
    const aliceSelf: Viewer = { id: alice, role: 'member', visibility: 'self' };
    const cases: [PersonScopeArg, Viewer][] = [
      [undefined, HOUSEHOLD],
      [alice, HOUSEHOLD],
      [bob, HOUSEHOLD],
      ['unattributed', HOUSEHOLD],
      [bob, aliceSelf],
    ];
    for (const [attributedUserId, viewer] of cases) {
      const { month: _month, ...trendRow } = cashflowTrend(1, { endMonth: '2026-03', attributedUserId }, viewer)[0];
      void _month;
      expect(cashflowForRange(MARCH, { attributedUserId }, viewer)).toEqual(trendRow);
    }
  });

  it('counts only the rows inside the range', () => {
    seedMixed();
    expect(cashflowForRange({ from: '2026-03-01', to: '2026-03-15' }, {}, HOUSEHOLD)).toEqual({
      incomeCents: 300_000,
      uncategorizedInCents: 4_200,
      // 120.00 - 20.00 refund + 65.00 uncategorized out; the split on the 20th is outside.
      spendCents: 16_500,
      netCents: 300_000 + 4_200 - 16_500,
    });
  });

  it('a self viewer reads their own rows whatever person the call names', () => {
    const { alice, bob } = seedMixed();
    const aliceSelf: Viewer = { id: alice, role: 'member', visibility: 'self' };
    expect(cashflowForRange(MARCH, { attributedUserId: bob }, aliceSelf)).toEqual(cashflowForRange(MARCH, { attributedUserId: alice }, HOUSEHOLD));
  });

  it('spans months when the range does', () => {
    const { add } = seedMixed();
    add({ categoryId: null, amountCents: -1_000, date: '2026-02-27' });
    const twoMonths = cashflowForRange({ from: '2026-02-01', to: '2026-03-31' }, {}, HOUSEHOLD);
    const [feb, mar] = cashflowTrend(2, { endMonth: '2026-03' }, HOUSEHOLD);
    expect(twoMonths.spendCents).toBe(feb.spendCents + mar.spendCents);
    expect(twoMonths.netCents).toBe(feb.netCents + mar.netCents);
  });
});

type PersonScopeArg = number | 'unattributed' | null | undefined;

describe('categoryMonthOverMonth', () => {
  it('returns one row per category with a value for every month in the range', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const coffee = categoryIdByName(db, 'Coffee');
    add({ categoryId: groceries, amountCents: -10000, date: '2026-01-05' });
    add({ categoryId: groceries, amountCents: -12000, date: '2026-02-05' });
    add({ categoryId: coffee, amountCents: -2000, date: '2026-02-05' });

    const result = categoryMonthOverMonth({ fromMonth: '2026-01', toMonth: '2026-03' }, HOUSEHOLD);
    expect(result.months).toEqual(['2026-01', '2026-02', '2026-03']);
    const groceriesRow = result.rows.find((r) => r.categoryId === groceries)!;
    expect(groceriesRow.byMonth).toEqual({ '2026-01': 10000, '2026-02': 12000, '2026-03': 0 });
    expect(groceriesRow.totalCents).toBe(22000);
    expect(result.rows[0].categoryId).toBe(groceries); // biggest total first
    expect(result.rows.find((r) => r.categoryId === coffee)?.byMonth['2026-01']).toBe(0);
  });

  it('honours the limit', () => {
    const { db, add } = setup();
    add({ categoryId: categoryIdByName(db, 'Groceries'), amountCents: -10000, date: '2026-01-05' });
    add({ categoryId: categoryIdByName(db, 'Coffee'), amountCents: -2000, date: '2026-01-05' });
    add({ categoryId: categoryIdByName(db, 'Gas'), amountCents: -5000, date: '2026-01-05' });
    expect(categoryMonthOverMonth({ fromMonth: '2026-01', toMonth: '2026-01', limit: 2 }, HOUSEHOLD).rows).toHaveLength(2);
  });

  it('stays continuous across a year boundary', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: groceries, amountCents: -5000, date: '2025-11-15' });
    add({ categoryId: groceries, amountCents: -6000, date: '2025-12-20' });
    add({ categoryId: groceries, amountCents: -7000, date: '2026-01-05' });
    add({ categoryId: groceries, amountCents: -8000, date: '2026-02-01' });

    const result = categoryMonthOverMonth({ fromMonth: '2025-11', toMonth: '2026-02' }, HOUSEHOLD);
    expect(result.months).toEqual(['2025-11', '2025-12', '2026-01', '2026-02']);
    const row = result.rows.find((r) => r.categoryId === groceries)!;
    expect(row.byMonth).toEqual({ '2025-11': 5000, '2025-12': 6000, '2026-01': 7000, '2026-02': 8000 });
    expect(row.totalCents).toBe(26000);
  });
});

describe('personSpendSplit', () => {
  it('buckets by attribution and gives unattributed spend its own bucket', () => {
    const { db, alice, bob, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: groceries, amountCents: -10000, attributedUserId: alice });
    add({ categoryId: groceries, amountCents: -20000, attributedUserId: bob });
    add({ categoryId: groceries, amountCents: -30000, attributedUserId: null });
    add({ categoryId: null, amountCents: -5000, attributedUserId: null });

    const split = personSpendSplit(MARCH, HOUSEHOLD);
    expect(UNATTRIBUTED_LABEL).toBe('Household/unattributed');
    expect(split.find((r) => r.userId === alice)).toMatchObject({ label: 'Alice', spentCents: 10000 });
    expect(split.find((r) => r.userId === bob)).toMatchObject({ label: 'Bob', spentCents: 20000 });
    expect(split.find((r) => r.userId === null)).toMatchObject({ label: UNATTRIBUTED_LABEL, spentCents: 35000 });
  });

  it('always includes the unattributed bucket, even at zero', () => {
    const { db, alice, add } = setup();
    add({ categoryId: categoryIdByName(db, 'Groceries'), amountCents: -10000, attributedUserId: alice });
    expect(personSpendSplit(MARCH, HOUSEHOLD).find((r) => r.userId === null)).toMatchObject({ spentCents: 0 });
  });

  it('excludes income and transfers', () => {
    const { db, alice, add } = setup();
    add({ categoryId: categoryIdByName(db, 'Salary'), amountCents: 500000, attributedUserId: alice });
    add({ categoryId: categoryIdByName(db, 'Groceries'), amountCents: -900000, attributedUserId: alice, isTransfer: true });
    add({ categoryId: categoryIdByName(db, 'Groceries'), amountCents: -1000, attributedUserId: alice });
    expect(personSpendSplit(MARCH, HOUSEHOLD).find((r) => r.userId === alice)?.spentCents).toBe(1000);
  });

  it('always returns the unattributed bucket, even at zero (item A, ruling P2)', () => {
    // Deliberate: a bucket that disappears at zero hides the difference between "nobody
    // unattributed" and "we stopped counting". reports-client.tsx's empty state is gated on every
    // row being zero BECAUSE of this, not the other way round.
    setup();
    const rows = personSpendSplit({ from: '2099-01-01', to: '2099-01-31' }, HOUSEHOLD);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ userId: null, label: UNATTRIBUTED_LABEL, spentCents: 0 });
  });
});

describe('topMerchants', () => {
  it('ranks merchants by net spend with a transaction count', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: groceries, amountCents: -10000, merchant: 'LOBLAWS' });
    add({ categoryId: groceries, amountCents: -12000, merchant: 'LOBLAWS' });
    add({ categoryId: groceries, amountCents: 2000, merchant: 'LOBLAWS' });
    add({ categoryId: groceries, amountCents: -5000, merchant: 'METRO' });

    const rows = topMerchants({ ...MARCH, limit: 5 }, HOUSEHOLD);
    expect(rows[0]).toMatchObject({ normalizedMerchant: 'LOBLAWS', spentCents: 20000, count: 3 });
    expect(rows[1]).toMatchObject({ normalizedMerchant: 'METRO', spentCents: 5000, count: 1 });
  });

  it('drops merchants whose net is zero or negative and honours the limit', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: groceries, amountCents: 3000, merchant: 'REFUND ONLY' });
    add({ categoryId: groceries, amountCents: -1000, merchant: 'A' });
    add({ categoryId: groceries, amountCents: -2000, merchant: 'B' });
    const rows = topMerchants({ ...MARCH, limit: 1 }, HOUSEHOLD);
    expect(rows).toHaveLength(1);
    expect(rows[0].normalizedMerchant).toBe('B');
  });
});

/**
 * v1.21.0 plan, item 8b. `topMerchants` groups and displays `transactions.normalized_merchant`,
 * while a rename rule (`merchant_rules`, rule_kind = 'rename') writes `display_description` +
 * `display_source = 'rename'` on the matching transactions themselves -- so a `contains WALMART
 * -> Walmart` rule already relabels the Transactions list but did nothing here, and a big-box
 * store with several store-number suffixes still showed up as one row per suffix. These tests
 * fold the report's buckets through the SAME rename rules at read time.
 */
describe('topMerchants — folded through rename rules (item 8b, 2026-08-30 plan)', () => {
  it('merges every raw normalized-merchant bucket a rename rule resolves into one row, summing spend and charge counts', () => {
    const { db, alice, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertRuleFromCorrection({
      pattern: 'WALMART',
      matchType: 'contains',
      ruleKind: 'rename',
      categoryId: null,
      renameTo: 'Walmart',
      createdBy: alice,
      actorRole: 'admin',
    });
    add({ categoryId: groceries, amountCents: -1000, merchant: 'WALMART 1234' });
    add({ categoryId: groceries, amountCents: -2000, merchant: 'WALMART 5678' });
    add({ categoryId: groceries, amountCents: -500, merchant: 'WALMART 5678' });

    const rows = topMerchants({ ...MARCH, limit: 5 }, HOUSEHOLD);
    // ONE row, not three -- the two raw store-number buckets folded into the rule's own name.
    expect(rows.filter((r) => r.normalizedMerchant === 'Walmart')).toHaveLength(1);
    expect(rows.find((r) => r.normalizedMerchant === 'Walmart')).toMatchObject({ spentCents: 3500, count: 3 });
    // The raw, unfolded keys are gone -- nothing is left double-counted under its old name.
    expect(rows.some((r) => r.normalizedMerchant === 'WALMART 1234')).toBe(false);
    expect(rows.some((r) => r.normalizedMerchant === 'WALMART 5678')).toBe(false);
  });

  /**
   * The specific case the brief asks to be reported on: two DIFFERENT rule patterns pointing at
   * the same canonical name must still land in ONE bucket, not two, since the fold keys on the
   * resolved display name rather than on which rule produced it.
   */
  it('folds two different rule patterns that both resolve to the same name into one bucket', () => {
    const { db, alice, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertRuleFromCorrection({
      pattern: 'WALMART',
      matchType: 'contains',
      ruleKind: 'rename',
      categoryId: null,
      renameTo: 'Walmart',
      createdBy: alice,
      actorRole: 'admin',
    });
    upsertRuleFromCorrection({
      pattern: 'WAL-MART',
      matchType: 'contains',
      ruleKind: 'rename',
      categoryId: null,
      renameTo: 'Walmart',
      createdBy: alice,
      actorRole: 'admin',
    });
    add({ categoryId: groceries, amountCents: -1000, merchant: 'WALMART 1234' });
    add({ categoryId: groceries, amountCents: -2500, merchant: 'WAL-MART 9999' });

    const rows = topMerchants({ ...MARCH, limit: 5 }, HOUSEHOLD);
    expect(rows.filter((r) => r.normalizedMerchant === 'Walmart')).toHaveLength(1);
    expect(rows.find((r) => r.normalizedMerchant === 'Walmart')).toMatchObject({ spentCents: 3500, count: 2 });
  });

  /**
   * Folded by RULE, not by the stored `display_description`: a transaction renamed BY HAND keeps
   * its own label and is deliberately skipped by the rename engine (display_source stays
   * 'manual', see src/lib/categorize/engine.ts:793) -- but its normalized_merchant still matches
   * the rule exactly like every other row at that store, so it must still fold into the SAME
   * vendor bucket rather than being torn off into its own row under the hand-typed label.
   */
  it('a hand-renamed transaction still folds into the rule-resolved bucket, not off on its own', () => {
    const { db, alice, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertRuleFromCorrection({
      pattern: 'WALMART',
      matchType: 'contains',
      ruleKind: 'rename',
      categoryId: null,
      renameTo: 'Walmart',
      createdBy: alice,
      actorRole: 'admin',
    });
    add({ categoryId: groceries, amountCents: -1000, merchant: 'WALMART 1234' });
    const handRenamedId = add({ categoryId: groceries, amountCents: -750, merchant: 'WALMART 1234' });
    current!.db.run(
      sql`update transactions set display_description = ${'My own label'}, display_source = 'manual' where id = ${handRenamedId}`,
    );

    const rows = topMerchants({ ...MARCH, limit: 5 }, HOUSEHOLD);
    expect(rows.filter((r) => r.normalizedMerchant === 'Walmart')).toHaveLength(1);
    expect(rows.find((r) => r.normalizedMerchant === 'Walmart')).toMatchObject({ spentCents: 1750, count: 2 });
    expect(rows.some((r) => r.normalizedMerchant === 'My own label')).toBe(false);
  });

  it('a raw key with no matching rule keeps its own normalized name, unaffected', () => {
    const { db, alice, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    upsertRuleFromCorrection({
      pattern: 'WALMART',
      matchType: 'contains',
      ruleKind: 'rename',
      categoryId: null,
      renameTo: 'Walmart',
      createdBy: alice,
      actorRole: 'admin',
    });
    add({ categoryId: groceries, amountCents: -1000, merchant: 'WALMART 1234' });
    add({ categoryId: groceries, amountCents: -4000, merchant: 'METRO' });

    const rows = topMerchants({ ...MARCH, limit: 5 }, HOUSEHOLD);
    expect(rows.find((r) => r.normalizedMerchant === 'METRO')).toMatchObject({ spentCents: 4000, count: 1 });
  });
});

describe('topMerchants — split-aware income filter and sum (v1.7.0 review fix)', () => {
  // DEFECT regression (adversarial review, 2026-08-22): topMerchants joined `categories` on
  // the PARENT's own transactions.categoryId and summed transactions.amountCents directly --
  // neither is split-aware. A split never updates the parent's own category_id (splits.ts
  // ruling 1/2), so a charge filed under an income category and then corrected by a split
  // had its whole amount silently excluded forever, and even a same-category split's income
  // parts (if any) were never separated from its expense parts. The fix keeps grouping by
  // merchant (identity does not change) but joins categories on EFFECTIVE_CATEGORY and sums
  // EFFECTIVE_AMOUNT, so each split PART decides its own inclusion.

  it('a charge filed under an income category before splitting is no longer dropped -- it appears with the summed EXPENSE total', () => {
    const { db, add } = setup();
    const salary = categoryIdByName(db, 'Salary'); // isIncome = true
    const groceries = categoryIdByName(db, 'Groceries');
    const gas = categoryIdByName(db, 'Gas');
    // Filed (wrongly, before splitting) under Salary -- exactly the mistake splitting exists
    // to correct. The parent's own category_id never changes once split, so a reader keying
    // its income test off transactions.categoryId sees "Salary" forever.
    const id = add({ categoryId: salary, amountCents: -10000, merchant: 'COSTCO' });
    setTransactionSplits({
      txnId: id,
      parts: [
        { categoryId: groceries, amountCents: -6000 },
        { categoryId: gas, amountCents: -4000 },
      ],
      userId: 1,
    });

    const rows = topMerchants({ ...MARCH, limit: 5 }, HOUSEHOLD);
    const costco = rows.find((r) => r.normalizedMerchant === 'COSTCO');
    expect(costco).toBeDefined();
    expect(costco).toMatchObject({ spentCents: 10000, count: 1 });
  });

  it('a 3-part split reports a count of 1 charge at that merchant, never 3 (the join-multiplies-rows trap)', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const coffee = categoryIdByName(db, 'Coffee');
    const restaurants = categoryIdByName(db, 'Restaurants');
    const id = add({ categoryId: groceries, amountCents: -9000, merchant: 'COSTCO' });
    setTransactionSplits({
      txnId: id,
      parts: [
        { categoryId: groceries, amountCents: -5000 },
        { categoryId: coffee, amountCents: -3000 },
        { categoryId: restaurants, amountCents: -1000 },
      ],
      userId: 1,
    });

    const rows = topMerchants({ ...MARCH, limit: 5 }, HOUSEHOLD);
    const costco = rows.find((r) => r.normalizedMerchant === 'COSTCO')!;
    expect(costco.count).toBe(1);
    expect(costco.spentCents).toBe(9000);
  });

  it('a split with one income part and two expense parts counts only the expense total', () => {
    const { db, add } = setup();
    const salary = categoryIdByName(db, 'Salary');
    const groceries = categoryIdByName(db, 'Groceries');
    const gas = categoryIdByName(db, 'Gas');
    const id = add({ categoryId: groceries, amountCents: -10000, merchant: 'COSTCO' });
    setTransactionSplits({
      txnId: id,
      parts: [
        { categoryId: salary, amountCents: -2000 },
        { categoryId: groceries, amountCents: -5000 },
        { categoryId: gas, amountCents: -3000 },
      ],
      userId: 1,
    });

    const rows = topMerchants({ ...MARCH, limit: 5 }, HOUSEHOLD);
    const costco = rows.find((r) => r.normalizedMerchant === 'COSTCO')!;
    // Only the two expense parts ($50 + $30) -- the $20 income part is excluded WITHOUT
    // taking the expense parts down with it.
    expect(costco.spentCents).toBe(8000);
    expect(costco.count).toBe(1);
  });

  it("an unsplit transaction's row is unchanged, including its count", () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: groceries, amountCents: -4500, merchant: 'METRO' });

    const rows = topMerchants({ ...MARCH, limit: 5 }, HOUSEHOLD);
    expect(rows.find((r) => r.normalizedMerchant === 'METRO')).toMatchObject({ spentCents: 4500, count: 1 });
  });

  it('still groups by merchant, not by merchant+category -- a split across categories stays ONE row', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const coffee = categoryIdByName(db, 'Coffee');
    const id = add({ categoryId: groceries, amountCents: -8000, merchant: 'COSTCO' });
    setTransactionSplits({
      txnId: id,
      parts: [
        { categoryId: groceries, amountCents: -5000 },
        { categoryId: coffee, amountCents: -3000 },
      ],
      userId: 1,
    });

    const rows = topMerchants({ ...MARCH, limit: 10 }, HOUSEHOLD);
    expect(rows.filter((r) => r.normalizedMerchant === 'COSTCO')).toHaveLength(1);
  });
});

describe('savingsRate (v1.7.0 Task 14)', () => {
  it('sums income, spend and net across the rows and rounds net/income to a whole percent', () => {
    const rows: MonthTrendRow[] = [
      { month: '2026-01', incomeCents: 500000, spendCents: 300000, netCents: 200000, uncategorizedInCents: 0 },
      { month: '2026-02', incomeCents: 500000, spendCents: 450000, netCents: 50000, uncategorizedInCents: 0 },
    ];
    expect(savingsRate(rows)).toEqual({ incomeCents: 1000000, spendCents: 750000, netCents: 250000, pct: 25 });
  });

  it('rounds to the nearest whole percent rather than truncating', () => {
    // 100000 / 300000 = 33.33...%, must round to 33, not truncate to 33 by luck of the draw --
    // covered separately below with a case that would fail under truncation vs rounding.
    const rows: MonthTrendRow[] = [{ month: '2026-01', incomeCents: 300000, spendCents: 200000, netCents: 100000, uncategorizedInCents: 0 }];
    expect(savingsRate(rows).pct).toBe(33);
  });

  it('a negative net (spent more than earned) reports a negative percentage, never clamped to zero', () => {
    const rows: MonthTrendRow[] = [{ month: '2026-01', incomeCents: 100000, spendCents: 150000, netCents: -50000, uncategorizedInCents: 0 }];
    expect(savingsRate(rows).pct).toBe(-50);
  });

  it('is null, never a division-by-zero artifact, when there is no income', () => {
    const rows: MonthTrendRow[] = [{ month: '2026-01', incomeCents: 0, spendCents: 20000, netCents: -20000, uncategorizedInCents: 0 }];
    const rate = savingsRate(rows);
    expect(rate.pct).toBeNull();
    expect(rate.incomeCents).toBe(0);
    expect(rate.spendCents).toBe(20000);
    expect(rate.netCents).toBe(-20000);
  });

  it('is null when income sums negative too, not just at exactly zero', () => {
    const rows: MonthTrendRow[] = [{ month: '2026-01', incomeCents: -5000, spendCents: 1000, netCents: -6000, uncategorizedInCents: 0 }];
    expect(savingsRate(rows).pct).toBeNull();
  });

  it('an empty series is all zeros with no income to divide by', () => {
    expect(savingsRate([])).toEqual({ incomeCents: 0, spendCents: 0, netCents: 0, pct: null });
  });
});

describe('csv export', () => {
  it('quotes commas, quotes and newlines per RFC 4180', () => {
    const csv = toCsv(
      [
        { a: 'plain', b: 'has,comma' },
        { a: 'has"quote', b: 'has\nnewline' },
      ],
      [
        { key: 'a', header: 'Column A' },
        { key: 'b', header: 'Column B' },
      ],
    );
    expect(csv).toBe('Column A,Column B\r\nplain,"has,comma"\r\n"has""quote","has\nnewline"\r\n');
  });

  it('renders null and undefined as empty cells', () => {
    const csv = toCsv([{ a: null, b: undefined, c: 0 }], [
      { key: 'a', header: 'A' },
      { key: 'b', header: 'B' },
      { key: 'c', header: 'C' },
    ]);
    expect(csv).toBe('A,B,C\r\n,,0\r\n');
  });

  it('quotes a single field containing a comma, a quote and a newline all at once', () => {
    const csv = toCsv(
      [{ a: 'safe', b: 'weird, "quoted"\nvalue' }],
      [
        { key: 'a', header: 'A' },
        { key: 'b', header: 'B' },
      ],
    );
    expect(csv).toBe('A,B\r\nsafe,"weird, ""quoted""\nvalue"\r\n');
  });

  it('neutralises spreadsheet formula triggers with a leading apostrophe', () => {
    const csv = toCsv(
      [
        { v: '=SUM(1)' },
        { v: '+1+1' },
        { v: '-cmd|calc' },
        { v: '@import' },
        { v: '\tleading tab' },
      ],
      [{ key: 'v', header: 'V' }],
    );
    const lines = csv.trim().split('\r\n');
    expect(lines[1]).toBe(`'=SUM(1)`);
    expect(lines[2]).toBe(`'+1+1`);
    expect(lines[3]).toBe(`'-cmd|calc`);
    expect(lines[4]).toBe(`'@import`);
    expect(lines[5]).toBe(`'\tleading tab`);
  });

  it('guards a cell that starts with a carriage return', () => {
    const csv = toCsv([{ v: '\r=SUM(1)' }], [{ key: 'v', header: 'V' }]);
    expect(csv.split('\r\n')[1]).toBe(`"'\r=SUM(1)"`);
  });

  it('keeps RFC quoting on top of the guard when the field also needs quoting', () => {
    const csv = toCsv([{ v: '=SUM(1,2)' }], [{ key: 'v', header: 'V' }]);
    expect(csv.trim().split('\r\n')[1]).toBe(`"'=SUM(1,2)"`);
  });

  it('leaves plain negative numbers alone so the Amount column still sums', () => {
    const csv = toCsv([{ v: '-45.00' }, { v: '+3' }, { v: '-1.5e3' }], [{ key: 'v', header: 'V' }]);
    const lines = csv.trim().split('\r\n');
    expect(lines[1]).toBe('-45.00');
    expect(lines[2]).toBe('+3');
    expect(lines[3]).toBe('-1.5e3');
  });

  it('guards a formula smuggled into a transaction note, and still exports a negative amount as a number', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const id = add({ categoryId: groceries, amountCents: -4500, merchant: 'LOBLAWS', date: '2026-03-05' });
    db.run(sql`update transactions set notes = ${'=SUM(1)'} where id = ${id}`);

    const csv = transactionsCsv({ from: '2026-03-01', to: '2026-03-31' }, HOUSEHOLD);
    const row = csv.trim().split('\r\n')[1];
    expect(row).toContain(`'=SUM(1)`);
    expect(row).not.toContain(',=SUM(1)');
    expect(row).toContain('-45.00');
    expect(row).not.toContain(`'-45.00`);
  });

  it('exports the filtered transactions view with readable columns', () => {
    const { db, alice, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: groceries, amountCents: -12345, attributedUserId: alice, merchant: 'LOBLAWS', date: '2026-03-05' });
    add({ categoryId: null, amountCents: -500, merchant: 'UNKNOWN SHOP', date: '2026-03-06' });

    const csv = transactionsCsv({ from: '2026-03-01', to: '2026-03-31' }, HOUSEHOLD);
    const lines = csv.trim().split('\r\n');
    expect(lines[0]).toBe('Date,Account,Description,Merchant,Amount,Category,Person,Transfer,Source,Notes');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('2026-03-06');
    expect(lines[1]).toContain('-5.00');
    expect(lines[1]).toContain('Uncategorized');
    expect(lines[2]).toContain('Alice');
    expect(lines[2]).toContain('-123.45');
  });
});

describe('transactionsCsv — splits (v1.7.0 Task 4)', () => {
  it('an unsplit row stays byte-identical to the pre-split format', () => {
    const { db, alice, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    add({ categoryId: groceries, amountCents: -12345, attributedUserId: alice, merchant: 'LOBLAWS', date: '2026-03-05' });

    const csv = transactionsCsv({ from: '2026-03-01', to: '2026-03-31' }, HOUSEHOLD);
    expect(csv).toBe(
      'Date,Account,Description,Merchant,Amount,Category,Person,Transfer,Source,Notes\r\n' +
        '2026-03-05,Joint Chequing,LOBLAWS,LOBLAWS,-123.45,Food > Groceries,Alice,no,manual,\r\n',
    );
  });

  it('a 3-part split emits one row per part, each with its own amount, category and a description suffix', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const coffee = categoryIdByName(db, 'Coffee');
    const gas = categoryIdByName(db, 'Gas');
    const id = add({ categoryId: groceries, amountCents: -10000, merchant: 'COSTCO', date: '2026-03-05' });
    setTransactionSplits({
      txnId: id,
      userId: 1,
      parts: [
        { categoryId: groceries, amountCents: -5000 },
        { categoryId: coffee, amountCents: -3000, note: 'birthday cake' },
        { categoryId: gas, amountCents: -2000 },
      ],
    });

    const csv = transactionsCsv({ from: '2026-03-01', to: '2026-03-31' }, HOUSEHOLD);
    const lines = csv.trim().split('\r\n');
    expect(lines).toHaveLength(4); // header + 3 parts, never the parent's own lump row
    expect(lines[1]).toBe(
      '2026-03-05,Joint Chequing,COSTCO (split 1/3),COSTCO,-50.00,Food > Groceries,Household/unattributed,no,manual,',
    );
    expect(lines[2]).toBe(
      '2026-03-05,Joint Chequing,COSTCO (split 2/3),COSTCO,-30.00,Food > Coffee,Household/unattributed,no,manual,birthday cake',
    );
    expect(lines[3]).toBe(
      '2026-03-05,Joint Chequing,COSTCO (split 3/3),COSTCO,-20.00,Transport > Gas,Household/unattributed,no,manual,',
    );
  });

  it('neutralises a formula-triggering leading = in a split part note, same as any other note', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const coffee = categoryIdByName(db, 'Coffee');
    const id = add({ categoryId: groceries, amountCents: -10000, merchant: 'COSTCO', date: '2026-03-05' });
    setTransactionSplits({
      txnId: id,
      userId: 1,
      parts: [
        { categoryId: groceries, amountCents: -6000, note: '=SUM(1)' },
        { categoryId: coffee, amountCents: -4000 },
      ],
    });

    const csv = transactionsCsv({ from: '2026-03-01', to: '2026-03-31' }, HOUSEHOLD);
    const lines = csv.trim().split('\r\n');
    expect(lines[1]).toContain(`'=SUM(1)`);
    expect(lines[1]).not.toContain(',=SUM(1)');
    // The guard didn't accidentally eat the rest of the row.
    expect(lines[1]).toContain('-60.00');
  });
});

/** v1.63.0 (plan 2026-11-12, Lane A, A6). A part row names the part's own person. */
describe('transactionsCsv: a split part person (v1.63.0)', () => {
  const HEADER = 'Date,Account,Description,Merchant,Amount,Category,Person,Transfer,Source,Notes';

  it('writes each part under its own person, and the unsplit row as before', () => {
    const fx = buildSplitPersonFixture();
    current = fx.t;
    expect(transactionsCsv({ from: '2026-03-01', to: '2026-03-31' }, fx.admin).trim().split('\r\n')).toEqual([
      HEADER,
      '2026-03-12,Joint chequing,FUEL STOP 12,FUEL STOP 12,-61.30,Transport,Sam,no,manual,',
      '2026-03-09,Joint chequing,MAPLE GROCER (split 1/3),MAPLE GROCER,-80.00,Food > Groceries,Alex,no,manual,',
      '2026-03-09,Joint chequing,MAPLE GROCER (split 2/3),MAPLE GROCER,-40.00,Dining,Sam,no,manual,',
      `2026-03-09,Joint chequing,MAPLE GROCER (split 3/3),MAPLE GROCER,-30.00,Household supplies,${UNATTRIBUTED_LABEL},no,manual,`,
    ]);
  });

  it('under a person filter writes only that person own parts', () => {
    const fx = buildSplitPersonFixture();
    current = fx.t;
    expect(transactionsCsv({ from: '2026-03-01', to: '2026-03-31', attributedUserId: fx.sam }, fx.admin).trim().split('\r\n')).toEqual([
      HEADER,
      '2026-03-12,Joint chequing,FUEL STOP 12,FUEL STOP 12,-61.30,Transport,Sam,no,manual,',
      '2026-03-09,Joint chequing,MAPLE GROCER (split 2/3),MAPLE GROCER,-40.00,Dining,Sam,no,manual,',
    ]);
    expect(
      transactionsCsv({ from: '2026-03-01', to: '2026-03-31', attributedUserId: 'unattributed' }, fx.admin).trim().split('\r\n'),
    ).toEqual([
      HEADER,
      `2026-03-09,Joint chequing,MAPLE GROCER (split 3/3),MAPLE GROCER,-30.00,Household supplies,${UNATTRIBUTED_LABEL},no,manual,`,
    ]);
  });

  it('a self viewer gets their own parts only, numbered among themselves, and no other name', () => {
    const fx = buildSplitPersonFixture();
    current = fx.t;
    const csv = transactionsCsv({ from: '2026-03-01', to: '2026-03-31' }, fx.self(fx.sam));
    expect(csv.trim().split('\r\n')).toEqual([
      HEADER,
      '2026-03-12,Joint chequing,FUEL STOP 12,FUEL STOP 12,-61.30,Transport,Sam,no,manual,',
      // v1.63.0 fix round: the charge is Alex's, so its account name does not reach Sam either.
      '2026-03-09,—,MAPLE GROCER (split 1/1),MAPLE GROCER,-40.00,Dining,Sam,no,manual,',
    ]);
    expect(csv).not.toContain('Alex');
    expect(csv).not.toContain('-150.00');
  });
});

describe('loan principal movements are excluded from spend/income (item 8a, 2026-08-30 plan)', () => {
  it('lending money out is excluded from spend entirely -- not counted, not netted as a refund', () => {
    const { alice, add } = setup();
    const loanId = seedLoanItem(alice, 'lent');
    const txnId = add({ categoryId: null, amountCents: -450_000, merchant: 'E TRANSFER', date: '2026-03-10' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: loanId });

    expect(cashflowTrend(1, { endMonth: '2026-03' }, HOUSEHOLD)[0]).toMatchObject({
      incomeCents: 0,
      spendCents: 0,
      netCents: 0,
    });
    expect(categoryBreakdown(MARCH, HOUSEHOLD)).toEqual([]);
    expect(topMerchants({ ...MARCH, limit: 5 }, HOUSEHOLD)).toEqual([]);
  });

  it('being repaid on a lent loan is excluded -- not income, and not a phantom refund that shrinks real spend', () => {
    const { db, alice, add } = setup();
    const loanId = seedLoanItem(alice, 'lent');
    add({ categoryId: categoryIdByName(db, 'Groceries'), amountCents: -5000, date: '2026-03-05' });
    const repaymentTxnId = add({ categoryId: null, amountCents: 450_000, merchant: 'E TRANSFER', date: '2026-03-11' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: repaymentTxnId, itemId: loanId });

    // Before item 8a this repayment's positive amount netted straight into the same aggregate as
    // the $50.00 grocery spend, so the month would have reported net spend of -$5$4,450.00 -- a
    // fake refund vastly larger than anything the household actually bought.
    const march = cashflowTrend(1, { endMonth: '2026-03' }, HOUSEHOLD)[0];
    expect(march.spendCents).toBe(5000);
    expect(march.incomeCents).toBe(0);
  });

  it('borrowing on an owed loan is excluded from spend/income the same way', () => {
    const { alice, add } = setup();
    const loanId = seedLoanItem(alice, 'owed');
    const txnId = add({ categoryId: null, amountCents: 600_000, merchant: 'BANK LOAN', date: '2026-03-10' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: loanId });

    expect(cashflowTrend(1, { endMonth: '2026-03' }, HOUSEHOLD)[0]).toMatchObject({
      incomeCents: 0,
      spendCents: 0,
      netCents: 0,
    });
  });

  it('repaying a loan you OWE stays counted as spend -- MUST-13.2, unaffected by item 8a', () => {
    const { db, alice, add } = setup();
    const loanId = seedLoanItem(alice, 'owed');
    const groceries = categoryIdByName(db, 'Groceries');
    const txnId = add({ categoryId: groceries, amountCents: -50_000, merchant: 'CAR LOAN CO', date: '2026-03-10' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: loanId });

    expect(cashflowTrend(1, { endMonth: '2026-03' }, HOUSEHOLD)[0].spendCents).toBe(50_000);
    expect(categoryBreakdown(MARCH, HOUSEHOLD).find((r) => r.categoryId === groceries)?.spentCents).toBe(50_000);
    expect(topMerchants({ ...MARCH, limit: 5 }, HOUSEHOLD).find((r) => r.normalizedMerchant === 'CAR LOAN CO')).toMatchObject({
      spentCents: 50_000,
    });
  });

  it('MUST-11.16 tie-break: a transaction funding two loans stays counted the moment ANY link is an owed repayment', () => {
    const { alice, add, db } = setup();
    const owedLoanId = seedLoanItem(alice, 'owed');
    const lentLoanId = seedLoanItem(alice, 'lent');
    const txnId = add({ categoryId: null, amountCents: -50_000, merchant: 'COMBINED PAYMENT', date: '2026-03-10' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: owedLoanId });
    // Since 2.3.0 a second loan takes a transaction over. One that is on two from before is still there.
    db.run(sql`
      insert into loan_payments (txn_id, item_id, amount_cents, applied_cents, source, created_at)
      values (${txnId}, ${lentLoanId}, 50000, 50000, 'manual', '2026-03-10T12:00:00.000Z')`);

    expect(cashflowTrend(1, { endMonth: '2026-03' }, HOUSEHOLD)[0].spendCents).toBe(50_000);
  });
});

/** v1.63.0 (plan 2026-11-12, B6). The Year in review card's largest purchases. */
describe('largestPurchases (v1.63.0)', () => {
  let fx: YearEndFixture | null = null;
  afterEach(() => {
    fx?.cleanup();
    fx = null;
  });
  const YEAR = { from: '2026-01-01', to: '2026-12-31' };
  const shape = (rows: ReturnType<typeof largestPurchases>) => rows.map((row) => [row.description, row.categoryName, row.spentCents]);

  it('admin: one row per charge, largest first; no refund, transfer, income or other year', () => {
    fx = buildYearEndFixture();
    expect(shape(largestPurchases(YEAR, fx.viewers.admin))).toEqual([
      ['CITY CLINIC', 'Medical', 12000],
      ['COMMUNITY FUND', 'Split', 10000],
      ['MAPLE GROCER', 'Groceries', 8000],
      ['PHARMACY PLUS', 'Pharmacy', 4217],
    ]);
    expect(largestPurchases(YEAR, fx.viewers.admin)[0]).toMatchObject({ id: fx.txn.clinic, date: '2026-04-14' });
  });

  it("self viewer Alex: his own charges, and his part of a shared one", () => {
    fx = buildYearEndFixture();
    expect(shape(largestPurchases(YEAR, fx.viewers.self(fx.alex)))).toEqual([
      ['MAPLE GROCER', 'Groceries', 8000],
      ['COMMUNITY FUND', 'Charity', 6000],
      ['PHARMACY PLUS', 'Pharmacy', 4217],
    ]);
  });

  it('keeps the limit, and orders equal amounts by id', () => {
    fx = buildYearEndFixture();
    const second = fx.t.db.get<{ id: number }>(sql`
      insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, category_id,
        categorization_source, is_transfer, attributed_user_id, created_by, created_at, updated_at)
      values (${fx.account}, '2026-07-01', 'CITY CLINIC', 'CITY CLINIC', -12000, ${fx.medical}, 'manual', 0, ${fx.sam}, ${fx.admin}, ${nowIso()}, ${nowIso()})
      returning id`).id;
    expect(largestPurchases({ ...YEAR, limit: 2 }, fx.viewers.admin).map((row) => row.id)).toEqual([fx.txn.clinic, second]);
  });
});
