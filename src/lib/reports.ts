import { and, eq, gte, lte, sql, type SQL } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { categories, transactions, transactionSplits, users } from '@/db/schema';
import { ownerScope, type Viewer } from '@/lib/auth/viewer';
import { listCategories } from '@/lib/categories';
import { resolveRename } from '@/lib/categorize/engine';
import { listRules } from '@/lib/categorize/rules';
import { addMonths, monthEnd, monthOf, monthRange, monthStart, todayIso } from '@/lib/dates';
import { netSpentCents } from '@/lib/money';
import { savingsRate, type SavingsRate } from '@/lib/savings-rate';
import { effectivePartPerson } from '@/lib/split-person';
import { EFFECTIVE_AMOUNT, EFFECTIVE_CATEGORY, EFFECTIVE_PERSON, partPersonClause, partsMeant, splitsForTransactions, type SplitRow } from '@/lib/splits';
import { SPEND_PART_WHERE } from '@/lib/spend-where';
import { visibleLoanLinksForTransactions, type LoanLink } from '@/lib/loans';
import { descriptionFor, listTransactions, moneyMeant, type TransactionFilter } from '@/lib/transactions';

export interface DateRange {
  from: string;
  to: string;
}

export const UNATTRIBUTED_LABEL = 'Household/unattributed';

type PersonScope = number | 'unattributed' | null | undefined;

/**
 * v1.63.0 (plan 2026-11-12, A3): every reader below joins transaction_splits, so a person's figure
 * is their PARTS -- partPersonClause filters on each joined row's EFFECTIVE_PERSON (a part set to
 * someone else counts for them, a following part for the transaction's person). The per-person
 * figures therefore still partition the household's, as the digest's lines need: `= id` per person
 * and `IS NULL` for Household are exhaustive and disjoint over EFFECTIVE_PERSON too.
 */
function personClause(scope: PersonScope): SQL | null {
  if (scope === undefined || scope === null) return null;
  return partPersonClause(scope);
}

/**
 * v1.13.0 ruling R2: a self viewer's person scope is THEIR OWN id, whatever the URL asked for.
 *
 * This is the one place in reports.ts that knows about visibility. Every exported aggregate below
 * runs its requested scope through it before building a clause, so a page cannot forget -- and
 * `viewer` is a required parameter on every one, so a NEW aggregate cannot forget either: it will
 * not compile until its author decides what scope it is reading.
 */
function scopeFor(requested: PersonScope, viewer: Viewer): PersonScope {
  const own = ownerScope(viewer);
  return own === null ? requested : own;
}

function rangeClauses(range: DateRange, scope: PersonScope): SQL[] {
  const clauses: SQL[] = [
    gte(transactions.date, range.from),
    lte(transactions.date, range.to),
    // Transfers are excluded from every report series, and so is a loan-principal movement
    // (item 8a) -- see NOT_PRINCIPAL_MOVEMENT's own docblock (@/lib/spend-where) for exactly
    // which of the four loan movements that is, and which one (repaying a debt we owe) it
    // deliberately leaves alone. Part by part: every caller joins the splits.
    ...SPEND_PART_WHERE,
  ];
  const person = personClause(scope);
  if (person) clauses.push(person);
  return clauses;
}

/**
 * v1.60.0 item 2: CASHFLOW_BUCKET's spend rule, for the figures that sum spend without its income
 * arm. With no category a credit cannot be told from income (decision 9), so an uncategorized row
 * counts only when it is money out; a categorized credit is a refund and still nets against its own
 * category. Per joined row, so a split part is judged by its own category and amount.
 */
const NOT_UNCATEGORIZED_IN = sql`(${EFFECTIVE_CATEGORY} is not null or ${EFFECTIVE_AMOUNT} <= 0)`;

export interface CategoryBreakdownRow {
  categoryId: number | null;
  categoryName: string;
  parentId: number | null;
  isIncome: boolean;
  spentCents: number;
  /**
   * F-01 (v1.31.0): true only for a NON-rollup bucket keyed by a category that is somebody
   * else's parent -- the `— not in a sub-category` rows below. It is the same judgement the
   * label already encodes, exposed as a field because a caller building a drill-down link needs
   * it as a boolean: `?category=<parentId>` lists the parent AND every child, so a direct row's
   * link must add `exact=1` or it shows a strictly larger set than the amount beside it claims
   * (see transactionsHref, src/lib/transaction-links.ts). Exposed rather than re-derived at each
   * card, because "is this id somebody's parentId" living in three files is how the two would
   * eventually disagree -- and the alternative, string-matching the em dash in `categoryName`,
   * makes a display string load-bearing for a query.
   *
   * Always false with `rollup: true`: a rolled bucket already IS parent-plus-every-child, which
   * is exactly what a plain `?category=<id>` means.
   */
  direct: boolean;
}

export function categoryBreakdown(
  input: DateRange & { attributedUserId?: PersonScope; rollup?: boolean; includeIncome?: boolean },
  viewer: Viewer,
): CategoryBreakdownRow[] {
  const scope = scopeFor(input.attributedUserId, viewer);
  // Split-aware (spec 2026-08-22, v1.7.0, Task 3): a split transaction is counted once, at
  // its parts' own categories/amounts (EFFECTIVE_CATEGORY/EFFECTIVE_AMOUNT, src/lib/splits.ts)
  // via the LEFT JOIN below, never at its own lump category/amount and never at both.
  // v1.60.0 item 2: the Uncategorized bucket is money out only, so these rows sum to cashflow Spent.
  const rows = getDb()
    .select({ categoryId: EFFECTIVE_CATEGORY, total: sql<number>`sum(${EFFECTIVE_AMOUNT})` })
    .from(transactions)
    .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
    .where(and(...rangeClauses(input, scope), NOT_UNCATEGORIZED_IN))
    .groupBy(EFFECTIVE_CATEGORY)
    .all();

  const all = listCategories({ includeArchived: true });
  const byId = new Map(all.map((row) => [row.id, row]));
  const spendByCategory = new Map<number | null, number>();
  for (const row of rows) spendByCategory.set(row.categoryId, netSpentCents(row.total ?? 0));

  const result: CategoryBreakdownRow[] = [];
  // `direct` and the "not in a sub-category" LABEL are one decision, so they are made in one
  // place: a row that is a parent's own direct slice is named for that and flagged for it, and
  // there is no way to produce one without the other.
  const emit = (categoryId: number | null, spentCents: number, direct = false) => {
    const category = categoryId === null ? null : byId.get(categoryId);
    const isIncome = category?.isIncome ?? false;
    if (!input.includeIncome && isIncome) return;
    const name = category?.name ?? 'Uncategorized';
    result.push({
      categoryId,
      categoryName: direct ? `${name} — not in a sub-category` : name,
      parentId: category?.parentId ?? null,
      isIncome,
      spentCents,
      direct,
    });
  };

  if (input.rollup) {
    const rolled = new Map<number | null, number>();
    for (const [categoryId, spent] of spendByCategory) {
      if (categoryId === null) {
        rolled.set(null, (rolled.get(null) ?? 0) + spent);
        continue;
      }
      const category = byId.get(categoryId);
      const target = category?.parentId ?? categoryId;
      rolled.set(target, (rolled.get(target) ?? 0) + spent);
    }
    // Rolled-up reports are already correct here (v1.21.0 plan, item 2): a rolled bucket for an
    // actual parent already IS "parent plus every child", so its own name is exactly right and
    // gets no override.
    for (const [categoryId, spent] of rolled) emit(categoryId, spent);
  } else {
    // v1.21.0 plan, item 2: with rollup off, a bucket keyed by a PARENT category id (money spent
    // directly on Health, say, never on Pharmacy/Dental/Fitness) is only that direct slice, not
    // the parent's total -- but emitting it under the parent's own plain name reads exactly like
    // the total, the same lie item 2 already fixed on the Budgets breakdown (BudgetCategoryCard's
    // "Not in a sub-category" row, budgets-client.tsx). One vocabulary fixes both surfaces: this
    // uses the SAME label, verbatim, only for a parent category that ALSO carries at least one
    // child -- `parentIds` below is exactly "category ids that are somebody's parentId". A
    // top-level category with no children (e.g. a household's own 'Kids' bucket) has nothing to
    // disambiguate it from, so it keeps its plain name.
    //
    // The label is QUALIFIED with the category's own name here, unlike the Budgets card's bare
    // "Not in a sub-category". That is not drift: on Budgets the row is rendered nested INSIDE the
    // parent's own breakdown, so the enclosing card already says which category it belongs to.
    // This function's rows land in FLAT lists with no such enclosure -- the weekly digest
    // (src/lib/notify/evaluate/digest.ts) is its only non-rollup consumer today -- where a bare
    // "Not in a sub-category" line would name no category at all and be strictly less informative
    // than the plain name it replaced. Same vocabulary, carried into a context that has to say
    // what it is about.
    const parentIds = new Set(all.filter((category) => category.parentId !== null).map((category) => category.parentId as number));
    for (const [categoryId, spent] of spendByCategory) {
      // `byId.has` guards a dangling parentId: without a category to name, the row falls back to
      // 'Uncategorized', and "Uncategorized — not in a sub-category" is not a sentence.
      emit(categoryId, spent, categoryId !== null && parentIds.has(categoryId) && byId.has(categoryId));
    }
  }

  return result.sort((a, b) => b.spentCents - a.spentCents);
}

/** Money in, money out and what was kept, over one month or one date range. */
export interface CashflowTotals {
  /** Rows filed under an is_income category. */
  incomeCents: number;
  /**
   * v1.60.0 item 2. Money in with no category yet. With no category a refund cannot be told from
   * income (decision 9), so it neither lowers Spent nor counts as income; Net still counts it, as
   * cash that came in.
   */
  uncategorizedInCents: number;
  /** Categorized spending net of its refunds, plus uncategorized money out in full. */
  spendCents: number;
  /** incomeCents + uncategorizedInCents - spendCents: every non-transfer dollar in, minus every one out. */
  netCents: number;
}

export interface MonthTrendRow extends CashflowTotals {
  month: string;
}

/**
 * The three buckets every cashflow figure sums into, decided per joined row so a split part is
 * classified by its own category. Split parts always carry a category, so the middle arm is
 * exactly the uncategorized rows that brought money in.
 */
const CASHFLOW_BUCKET = sql<'income' | 'uncategorized_in' | 'spend'>`case
  when ${categories.isIncome} = 1 then 'income'
  when ${EFFECTIVE_CATEGORY} is null and ${EFFECTIVE_AMOUNT} > 0 then 'uncategorized_in'
  else 'spend' end`;

interface CashflowSums {
  income: number;
  uncategorizedIn: number;
  spend: number;
}

/**
 * The one SQL definition behind cashflowTrend and cashflowForRange: signed sums per month and
 * bucket over `range`, with rangeClauses' transfer, loan-principal and person rules. `scope` has
 * already been through scopeFor.
 *
 * Split-aware (Task 3): the categories join keys off EFFECTIVE_CATEGORY, not the parent's own
 * transactions.category_id, so a part filed under an income category moves into the income
 * series even when the parent transaction itself was not.
 */
function cashflowSumsByMonth(range: DateRange, scope: PersonScope): Map<string, CashflowSums> {
  const rows = getDb()
    .select({
      month: sql<string>`substr(${transactions.date}, 1, 7)`,
      bucket: CASHFLOW_BUCKET,
      total: sql<number>`sum(${EFFECTIVE_AMOUNT})`,
    })
    .from(transactions)
    .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
    .leftJoin(categories, eq(categories.id, EFFECTIVE_CATEGORY))
    .where(and(...rangeClauses(range, scope)))
    .groupBy(sql`substr(${transactions.date}, 1, 7)`, CASHFLOW_BUCKET)
    .all();

  const byMonth = new Map<string, CashflowSums>();
  for (const row of rows) {
    const sums = byMonth.get(row.month) ?? { income: 0, uncategorizedIn: 0, spend: 0 };
    const total = row.total ?? 0;
    if (row.bucket === 'income') sums.income += total;
    else if (row.bucket === 'uncategorized_in') sums.uncategorizedIn += total;
    else sums.spend += total;
    byMonth.set(row.month, sums);
  }
  return byMonth;
}

/**
 * Spend is netted (netSpentCents): a credit filed in a spending category is a refund and lowers
 * it, and uncategorized money out counts in full. Net is the plain cash difference, the same value
 * v1.59.1 gave when uncategorized money in was still netted into spend.
 */
function cashflowTotals(sums: CashflowSums): CashflowTotals {
  const spendCents = netSpentCents(sums.spend);
  return {
    incomeCents: sums.income,
    uncategorizedInCents: sums.uncategorizedIn,
    spendCents,
    netCents: sums.income + sums.uncategorizedIn - spendCents,
  };
}

export function cashflowTrend(
  months: number,
  opts: { endMonth?: string; attributedUserId?: PersonScope } = {},
  viewer: Viewer,
): MonthTrendRow[] {
  const scope = scopeFor(opts.attributedUserId, viewer);
  // B9: the household's own month, not UTC's. Unreachable today -- every caller passes endMonth --
  // which is how it survived four reviews; tests/ops/no-utc-date-slice.test.ts now watches for it.
  const endMonth = opts.endMonth ?? monthOf(todayIso());
  const startMonth = addMonths(endMonth, -(months - 1));
  const keys = monthRange(startMonth, endMonth);

  const byMonth = cashflowSumsByMonth({ from: monthStart(startMonth), to: monthEnd(endMonth) }, scope);
  return keys.map((month) => ({ month, ...cashflowTotals(byMonth.get(month) ?? { income: 0, uncategorizedIn: 0, spend: 0 }) }));
}

/**
 * v1.60.0 item 4. The same figures as one cashflowTrend row, over any date range: the Dashboard's
 * "vs" comparison reads day 1 to the same day of the previous month with it, so a month in
 * progress is set against the same stretch of the month before rather than all of it. Same query
 * helper, same buckets, same scope rule as cashflowTrend.
 */
export function cashflowForRange(range: DateRange, opts: { attributedUserId?: PersonScope }, viewer: Viewer): CashflowTotals {
  const scope = scopeFor(opts.attributedUserId, viewer);
  const sums: CashflowSums = { income: 0, uncategorizedIn: 0, spend: 0 };
  for (const month of cashflowSumsByMonth(range, scope).values()) {
    sums.income += month.income;
    sums.uncategorizedIn += month.uncategorizedIn;
    sums.spend += month.spend;
  }
  return cashflowTotals(sums);
}

/**
 * v1.21.0 plan, item 5, defect 1. `cashflowTrend` seeds every month key in its requested range
 * with 0 by contract (above) -- it has no way to tell "the household earned $0 and spent $0 this
 * month" apart from "this month is before the household's first transaction", so it does not try;
 * that is this function's job instead. Ten such months, on a household a few weeks old, used to
 * squeeze one real month of data into the last few percent of a 12-wide chart.
 *
 * Trims only the LEADING run of zero-both months, never an interior or trailing one: once real
 * history has started, a later genuinely-quiet month is indistinguishable from "no data" by this
 * same test, and only the former is the defect being fixed here -- a real zero month stays on the
 * chart. Every dropped row would have plotted a flat, informationless baseline bar anyway (income
 * 0, spend 0, so net 0 too), so the cumulative-saved running total SavingsChart derives from
 * whatever survives this trim is unaffected: a dropped row could only ever have contributed 0 to
 * it. That same asymmetry is what makes the trim safe for an AVERAGE and not only for a chart: an
 * interior quiet month is a month the household genuinely lived through and spent nothing in, so
 * it belongs in the divisor, while a leading one is a month that never happened for this
 * household at all.
 *
 * Lives here rather than in src/app/(app)/dashboard/page.tsx, where it was first written: a
 * second consumer now needs the identical judgement about which leading months are real -- the
 * runway average (src/lib/runway.ts) divides by exactly the months this trim keeps, and a
 * six-month divisor over three months of history halves the average and doubles the runway. Two
 * copies of this rule is how the chart and the runway would eventually disagree about when a
 * household's history starts, which is the defect, not the fix.
 *
 * The move changes nothing about `cashflowTrend` itself: its zero-fill contract (one row per
 * requested month, always) is untouched and still correct for the callers that want exactly
 * that -- Reports' own cash flow card follows a date range the person picking it chose on
 * purpose, and every month in it is a month they asked to see. This remains a separate, opt-in
 * helper applied BY the callers whose window is a fixed trailing-N-months-ending-today, the one
 * shape where a household's youth produces a wall of leading zeros nobody asked for. It is
 * deliberately not new behaviour inside `cashflowTrend`.
 */
export function trimLeadingEmptyMonths(rows: MonthTrendRow[]): MonthTrendRow[] {
  // v1.60.0 item 2: a month holding only uncategorized money in is real history too.
  const firstReal = rows.findIndex((row) => row.incomeCents !== 0 || row.spendCents !== 0 || row.uncategorizedInCents !== 0);
  return firstReal === -1 ? [] : rows.slice(firstReal);
}

// Re-exported so every existing importer of savingsRate/SavingsRate from '@/lib/reports' keeps
// working unchanged -- the actual implementation lives in @/lib/savings-rate (client-bundle fix,
// 2026-08-23): a client component needs this function, and importing
// it from THIS file would still drag @/db/client's better-sqlite3/node:fs graph into the browser
// bundle even though the function itself never touches the database. See that module's docblock.
export { savingsRate, type SavingsRate };

export interface CategoryMonthTrend {
  categoryId: number;
  categoryName: string;
  byMonth: Record<string, number>;
  totalCents: number;
}

export function categoryMonthOverMonth(
  input: {
    fromMonth: string;
    toMonth: string;
    attributedUserId?: PersonScope;
    limit?: number;
  },
  viewer: Viewer,
): { months: string[]; rows: CategoryMonthTrend[] } {
  const scope = scopeFor(input.attributedUserId, viewer);
  const months = monthRange(input.fromMonth, input.toMonth);
  // Split-aware (Task 3): grouped by EFFECTIVE_CATEGORY so each split part gets its own
  // monthly row, and the income-exclusion join below keys off EFFECTIVE_CATEGORY too, so a
  // part's own category decides inclusion rather than the parent's.
  const rows = getDb()
    .select({
      month: sql<string>`substr(${transactions.date}, 1, 7)`,
      categoryId: EFFECTIVE_CATEGORY,
      total: sql<number>`sum(${EFFECTIVE_AMOUNT})`,
    })
    .from(transactions)
    .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
    .leftJoin(categories, eq(categories.id, EFFECTIVE_CATEGORY))
    .where(
      and(
        ...rangeClauses({ from: monthStart(input.fromMonth), to: monthEnd(input.toMonth) }, scope),
        eq(categories.isIncome, false),
      ),
    )
    .groupBy(sql`substr(${transactions.date}, 1, 7)`, EFFECTIVE_CATEGORY)
    .all();

  const all = listCategories({ includeArchived: true });
  const byId = new Map(all.map((row) => [row.id, row]));
  const trends = new Map<number, CategoryMonthTrend>();

  for (const row of rows) {
    if (row.categoryId === null) continue;
    let trend = trends.get(row.categoryId);
    if (!trend) {
      trend = {
        categoryId: row.categoryId,
        categoryName: byId.get(row.categoryId)?.name ?? 'Unknown',
        byMonth: Object.fromEntries(months.map((month) => [month, 0])),
        totalCents: 0,
      };
      trends.set(row.categoryId, trend);
    }
    const spent = netSpentCents(row.total ?? 0);
    trend.byMonth[row.month] = spent;
    trend.totalCents += spent;
  }

  const sorted = [...trends.values()].sort((a, b) => b.totalCents - a.totalCents);
  return { months, rows: input.limit ? sorted.slice(0, input.limit) : sorted };
}

export interface YoYRow {
  categoryId: number;
  categoryName: string;
  thisMonthCents: number;
  lastMonthCents: number;
  lastYearCents: number;
}

/**
 * Task 13 (spec 2026-08-22, v1.7.0): one month against the month before it and the same month
 * a year earlier, for the Reports "This month against last year" card.
 *
 * ONE query, not three: the three month keys are not contiguous (lastYear sits 11 months
 * before lastMonth), so this scans the full span from the earliest to the latest of the three
 * -- the same shape categoryMonthOverMonth already uses for a contiguous window, grouped by
 * (month, EFFECTIVE_CATEGORY) -- and keeps only the three month buckets that matter in JS. That
 * is still one grouped aggregate hitting transactions_date_idx once, never one round trip per
 * month key.
 *
 * Split-aware (Task 3's pattern): LEFT JOIN transaction_splits and group by EFFECTIVE_CATEGORY/
 * EFFECTIVE_AMOUNT so a split transaction is counted once, at its parts' own categories, never
 * at the parent's own lump category/amount.
 */
export function categoryYearOverYear(input: { month: string; attributedUserId?: PersonScope }, viewer: Viewer): YoYRow[] {
  const scope = scopeFor(input.attributedUserId, viewer);
  const thisMonth = input.month;
  const lastMonth = addMonths(thisMonth, -1);
  const lastYear = addMonths(thisMonth, -12);

  const rows = getDb()
    .select({
      month: sql<string>`substr(${transactions.date}, 1, 7)`,
      categoryId: EFFECTIVE_CATEGORY,
      total: sql<number>`sum(${EFFECTIVE_AMOUNT})`,
    })
    .from(transactions)
    .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
    .leftJoin(categories, eq(categories.id, EFFECTIVE_CATEGORY))
    .where(
      and(
        ...rangeClauses({ from: monthStart(lastYear), to: monthEnd(thisMonth) }, scope),
        eq(categories.isIncome, false),
      ),
    )
    .groupBy(sql`substr(${transactions.date}, 1, 7)`, EFFECTIVE_CATEGORY)
    .all();

  const all = listCategories({ includeArchived: true });
  const byId = new Map(all.map((row) => [row.id, row]));

  // Cells keyed by the transaction's OWN category (pre-rollup), matching only the three month
  // keys this card cares about -- every other month the range query happened to scan is
  // dropped here, in JS, rather than fetched again.
  interface Cell {
    thisMonthCents: number;
    lastMonthCents: number;
    lastYearCents: number;
  }
  const cellsByCategory = new Map<number, Cell>();
  for (const row of rows) {
    if (row.categoryId === null) continue;
    if (row.month !== thisMonth && row.month !== lastMonth && row.month !== lastYear) continue;
    const cell = cellsByCategory.get(row.categoryId) ?? { thisMonthCents: 0, lastMonthCents: 0, lastYearCents: 0 };
    const spent = netSpentCents(row.total ?? 0);
    if (row.month === thisMonth) cell.thisMonthCents += spent;
    else if (row.month === lastMonth) cell.lastMonthCents += spent;
    else cell.lastYearCents += spent;
    cellsByCategory.set(row.categoryId, cell);
  }

  // Rollup to parent level (categoryBreakdown({ rollup: true })'s rule): each child's three
  // cells fold into ITS OWN parent, never into a shared bucket.
  const rolled = new Map<number, Cell>();
  for (const [categoryId, cell] of cellsByCategory) {
    const target = byId.get(categoryId)?.parentId ?? categoryId;
    const existing = rolled.get(target) ?? { thisMonthCents: 0, lastMonthCents: 0, lastYearCents: 0 };
    existing.thisMonthCents += cell.thisMonthCents;
    existing.lastMonthCents += cell.lastMonthCents;
    existing.lastYearCents += cell.lastYearCents;
    rolled.set(target, existing);
  }

  const result: YoYRow[] = [];
  for (const [categoryId, cell] of rolled) {
    // A row with nothing to show in any of the three months is noise, not a comparison.
    if (cell.thisMonthCents === 0 && cell.lastMonthCents === 0 && cell.lastYearCents === 0) continue;
    result.push({ categoryId, categoryName: byId.get(categoryId)?.name ?? 'Unknown', ...cell });
  }
  return result.sort((a, b) => b.thisMonthCents - a.thisMonthCents);
}

export interface PersonSplitRow {
  userId: number | null;
  label: string;
  spentCents: number;
}

/**
 * A self viewer gets exactly one row -- their own. The split IS the household comparison otherwise,
 * which is precisely the "reports of household totals" ruling R2 forbids, so the Reports page renders
 * this section only for a household viewer (Task 13). Returning one row rather than throwing keeps
 * this function total for any caller.
 */
export function personSpendSplit(input: DateRange, viewer: Viewer): PersonSplitRow[] {
  // Split-aware (Task 3, and v1.63.0 A3): grouped by EFFECTIVE_PERSON, so each part of a split
  // lands on its own person -- the transaction's, unless the part was set to someone else or to
  // Household -- and the income exclusion join keys off EFFECTIVE_CATEGORY with the summed amount
  // EFFECTIVE_AMOUNT, so each part is included or excluded by its OWN category. v1.60.0 item 2:
  // uncategorized money in is left out, as cashflow Spent leaves it out, so the people's rows add
  // up to that figure.
  const rows = getDb()
    .select({ userId: EFFECTIVE_PERSON, total: sql<number>`sum(${EFFECTIVE_AMOUNT})` })
    .from(transactions)
    .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
    .leftJoin(categories, eq(categories.id, EFFECTIVE_CATEGORY))
    .where(and(...rangeClauses(input, undefined), sql`coalesce(${categories.isIncome}, 0) = 0`, NOT_UNCATEGORIZED_IN))
    .groupBy(EFFECTIVE_PERSON)
    .all();

  const people = getDb().select({ id: users.id, name: users.name }).from(users).all();
  const spendByUser = new Map<number | null, number>();
  for (const row of rows) spendByUser.set(row.userId, netSpentCents(row.total ?? 0));

  const result: PersonSplitRow[] = people
    .filter((person) => spendByUser.has(person.id))
    .map((person) => ({ userId: person.id, label: person.name, spentCents: spendByUser.get(person.id) ?? 0 }));

  // The unattributed bucket is always present — never silently dropped.
  result.push({ userId: null, label: UNATTRIBUTED_LABEL, spentCents: spendByUser.get(null) ?? 0 });
  const sorted = result.sort((a, b) => b.spentCents - a.spentCents);

  const own = ownerScope(viewer);
  return own === null ? sorted : sorted.filter((row) => row.userId === own);
}

export interface TopMerchantRow {
  /**
   * v1.21.0 plan, item 8b: NOT always the raw `transactions.normalized_merchant` any more. When
   * a rename rule (`merchant_rules`, rule_kind = 'rename') resolves for a bucket's own
   * normalized key, this is the rule's `rename_to` -- the same folded identity the buckets below
   * are grouped by. A key with no matching rule keeps its own raw value, exactly as before.
   */
  normalizedMerchant: string;
  spentCents: number;
  count: number;
}

/**
 * v1.21.0 plan, item 8b. Before this fix, a big-box store split across several
 * `normalized_merchant` values (differing store numbers/city suffixes normalize.ts's
 * deterministic rules do not strip) stayed split here even after the report wrote a `contains
 * WALMART -> Walmart` rename rule -- that rule already relabels the Transactions list (it writes
 * `display_description`/`display_source = 'rename'` at engine.ts:793), but this report grouped
 * and displayed `transactions.normalized_merchant` directly and never consulted it.
 *
 * Folded by RULE, not by the stored `display_description`: a transaction renamed BY HAND keeps
 * its own label and is deliberately skipped by the rename engine (its `display_source` is
 * 'manual', not 'rename'), so grouping on the stored display value would tear that one row away
 * from the vendor bucket it belongs in even though its `normalized_merchant` matches the rule
 * exactly like every other row at that store. Resolving the rename against each bucket's raw
 * normalized key -- never against a transaction's own possibly-hand-edited display text --
 * groups it correctly regardless of what a person typed over it. (v1.31.0 R-09: through
 * `resolveRename`, the engine's own definition, rather than this file's former local
 * `matchRule(...)?.renameTo ?? merchant`.)
 *
 * Folded at the RAW bucket level, before `netSpentCents`/the `> 0` filter, not after: the SQL
 * query below already nets refunds against charges PER RAW normalized_merchant (a return at
 * "WALMART 1234" against a charge at the same key). Two of a rename rule's raw buckets are
 * disjoint by construction (one row's normalized_merchant cannot equal two different values), so
 * summing their signed totals and their `count(distinct id)` before resolving to dollars and
 * filtering is exactly "the buckets are disjoint, so sums and charge counts simply add" -- and it
 * is also the economically correct answer: a refund-heavy location of the same vendor nets
 * against a spend-heavy one, the same way two receipts at the identical store already do.
 *
 * Two different rule patterns resolving to the SAME `rename_to` (e.g. `contains WALMART ->
 * Walmart` and a separate `contains WAL-MART -> Walmart`) fold into ONE bucket too -- the map
 * below keys on the resolved display name, not on which rule produced it, so there is no way for
 * the same vendor to end up split across two rows just because two patterns both point at it.
 */
export function topMerchants(input: DateRange & { limit?: number; attributedUserId?: PersonScope }, viewer: Viewer): TopMerchantRow[] {
  const scope = scopeFor(input.attributedUserId, viewer);
  // Split-aware (v1.7.0 review fix, 2026-08-22): merchant IDENTITY still groups by the
  // parent's own normalizedMerchant -- a split never changes who charged the card, so the
  // GROUPING here was always correct. What was wrong was the income FILTER and the SUM: this
  // used to join `categories` on the parent's own transactions.categoryId, which a split
  // never updates (splits.ts ruling 1/2), so the whole transaction's include/exclude decision
  // was made on a stale category. A charge filed under an income category and later corrected
  // by a split -- exactly the case splitting exists for -- had its entire amount silently
  // excluded forever. Both the join and the summed amount now key off
  // EFFECTIVE_CATEGORY/EFFECTIVE_AMOUNT (src/lib/splits.ts) via a LEFT JOIN onto
  // transaction_splits, so each split PART decides its own inclusion and contributes its own
  // amount, while every part still lands in the parent's merchant bucket.
  //
  // count(distinct transactions.id), NOT count(*): the transaction_splits join multiplies
  // rows per split part (an N-part split yields N joined rows for one charge), so count(*)
  // would report a 3-part split as 3 charges at that merchant. Counting distinct transaction
  // ids keeps "Charges" meaning the number of card charges, not the number of category parts
  // summed across all of them.
  const rows = getDb()
    .select({
      normalizedMerchant: transactions.normalizedMerchant,
      total: sql<number>`sum(${EFFECTIVE_AMOUNT})`,
      count: sql<number>`count(distinct ${transactions.id})`,
    })
    .from(transactions)
    .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
    .leftJoin(categories, eq(categories.id, EFFECTIVE_CATEGORY))
    .where(and(...rangeClauses(input, scope), sql`coalesce(${categories.isIncome}, 0) = 0`))
    .groupBy(transactions.normalizedMerchant)
    .all();

  // A handful of rules read once for the whole report, not once per merchant bucket.
  const renameRules = listRules('rename');
  const folded = new Map<string, { total: number; count: number }>();
  for (const row of rows) {
    // v1.31.0 (review finding R-09, P3): resolveRename, not a local `rule?.renameTo ?? merchant`.
    // That expression was a third writing of "does this merchant have a rename?" -- and the one
    // that failed worst if a writer ever let an empty target through, because it would have
    // folded a whole merchant bucket under the display name "". One definition, in the engine,
    // beside applyRenameRules which is what actually stamps these names onto rows.
    const displayName = resolveRename(row.normalizedMerchant, { rules: renameRules }) ?? row.normalizedMerchant;
    const bucket = folded.get(displayName) ?? { total: 0, count: 0 };
    bucket.total += row.total ?? 0;
    bucket.count += row.count;
    folded.set(displayName, bucket);
  }

  return [...folded.entries()]
    .map(([normalizedMerchant, bucket]) => ({ normalizedMerchant, spentCents: netSpentCents(bucket.total), count: bucket.count }))
    .filter((row) => row.spentCents > 0)
    .sort((a, b) => b.spentCents - a.spentCents)
    .slice(0, input.limit ?? 10);
}

export interface LargestPurchaseRow {
  id: number;
  date: string;
  /** The display name: display_description when set, else the bank's own wording. */
  description: string;
  /** The counted part's category, `Split` when more than one part counted, `Uncategorized` for none. */
  categoryName: string;
  /** Positive: what the charge cost the scope, net of any part of it filed as a refund. */
  spentCents: number;
}

/**
 * v1.63.0 (plan 2026-11-12, B6). The Year in review card's largest purchases: one row per
 * transaction over the split join, so a split charge counts once at the sum of the parts in scope
 * (a self viewer's share of a shared charge, never the whole). The same row rules as Who spent it:
 * rangeClauses (transfers and loan principal out, the viewer's parts only), income categories out,
 * and uncategorized money in left out (NOT_UNCATEGORIZED_IN). A transaction that nets to money in
 * -- a refund -- is not a purchase. Largest first, then by id so equal amounts keep one order.
 */
export function largestPurchases(input: DateRange & { limit?: number }, viewer: Viewer): LargestPurchaseRow[] {
  const scope = scopeFor(undefined, viewer);
  const total = sql<number>`sum(${EFFECTIVE_AMOUNT})`;
  const rows = getDb()
    .select({
      id: transactions.id,
      date: transactions.date,
      // v1.64.1: the shared description fragment (src/lib/transactions.ts), so a self viewer's row
      // reached only through a part reads as its bank text.
      description: descriptionFor(ownerScope(viewer)),
      parts: sql<number>`count(*)`,
      categoryId: sql<number | null>`min(${EFFECTIVE_CATEGORY})`,
      total,
    })
    .from(transactions)
    .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
    .leftJoin(categories, eq(categories.id, EFFECTIVE_CATEGORY))
    .where(and(...rangeClauses(input, scope), sql`coalesce(${categories.isIncome}, 0) = 0`, NOT_UNCATEGORIZED_IN))
    .groupBy(transactions.id)
    .having(sql`${total} < 0`)
    .orderBy(total, transactions.id)
    .limit(input.limit ?? 5)
    .all();

  const names = new Map(listCategories({ includeArchived: true }).map((category) => [category.id, category.name]));
  return rows.map((row) => ({
    id: row.id,
    date: row.date,
    description: row.description,
    categoryName:
      row.parts > 1 ? 'Split' : row.categoryId === null ? 'Uncategorized' : (names.get(row.categoryId) ?? 'Uncategorized'),
    spentCents: netSpentCents(row.total ?? 0),
  }));
}

export interface CsvColumn<T> {
  key: keyof T & string;
  header: string;
}

/**
 * Fields a spreadsheet would execute rather than display. Excel/Sheets/LibreOffice all
 * treat a leading =, +, - or @ as the start of a formula, and a leading tab or carriage return
 * (v1.64.1) as a cell separator that shifts the payload into the next cell — so a transaction note reading
 * `=SUM(1)` (or worse, a WEBSERVICE/HYPERLINK call) would run on open. Bank descriptions
 * are attacker-influenced text in exactly the way this attack needs.
 */
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

/**
 * ...except a plain number. Spend is stored negative, so the Amount column is full of
 * values like "-45.00": those start with a trigger character but are numeric literals,
 * not formulas, and quoting them as text would break every sum in the exported sheet —
 * the one thing people export a CSV to do. Anything with an operator in it ("-2+3") fails
 * this test and is still guarded.
 */
const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/**
 * RFC 4180 quoting is preserved exactly as before; the injection guard is a separate,
 * earlier step that prefixes a single quote. The apostrophe is what spreadsheets read as
 * "this cell is literal text" — it is not shown in the cell, and a plain-text reader sees
 * one extra leading character, which is the accepted cost of the guard.
 */
function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (FORMULA_TRIGGER.test(text) && !PLAIN_NUMBER.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv<T extends Record<string, unknown>>(rows: T[], columns: CsvColumn<T>[]): string {
  const lines = [columns.map((column) => csvCell(column.header)).join(',')];
  for (const row of rows) {
    lines.push(columns.map((column) => csvCell(row[column.key])).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function transactionsCsv(filter: TransactionFilter, viewer: Viewer): string {
  const all = listCategories({ includeArchived: true });
  const byId = new Map(all.map((row) => [row.id, row]));
  // Shared by the unsplit and per-part rows below so a part's category renders with exactly
  // the same "Parent > Child" formatting the unsplit path has always used.
  const categoryPath = (categoryId: number | null): string => {
    const category = categoryId === null ? null : byId.get(categoryId);
    if (!category) return 'Uncategorized';
    const parent = category.parentId ? byId.get(category.parentId) : undefined;
    return parent ? `${parent.name} > ${category.name}` : category.name;
  };

  /** v2.1.0. A part on a loan with no category says which loan, to whoever may see it; a part that follows its transaction has that category. */
  const partCategory = (part: SplitRow, own: number | null, links: readonly LoanLink[]): string => {
    if (part.categoryId !== null || (part.loanItemId ?? null) === null) return categoryPath(part.categoryId ?? own);
    const name = links.find((link) => link.itemId === part.loanItemId)?.itemName;
    return name === undefined ? 'A loan' : `Loan: ${name}`;
  };

  // v1.63.0 (A6): a part row names its own person, so the names are read once per export, not
  // once per row. Under a person scope -- a self viewer, or a person filter -- only that person's
  // parts are written; listTransactions already holds the scope to the rows with one of them.
  const nameById = new Map(getDb().select({ id: users.id, name: users.name }).from(users).all().map((user) => [user.id, user.name]));
  const own = ownerScope(viewer);
  const scope: number | 'unattributed' | null =
    own ?? (typeof filter.attributedUserId === 'number' || filter.attributedUserId === 'unattributed' ? filter.attributedUserId : null);
  const scopePerson = scope === 'unattributed' ? null : scope;

  const page = listTransactions({ ...filter, page: 1, pageSize: 200 }, viewer);
  const rows: Record<string, unknown>[] = [];

  for (let pageNumber = 1; pageNumber <= page.pageCount; pageNumber += 1) {
    const chunk = pageNumber === 1 ? page : listTransactions({ ...filter, page: pageNumber, pageSize: 200 }, viewer);
    // Split-aware (spec 2026-08-22, v1.7.0, Task 4): one batched lookup per page of up to
    // 200 transactions, not a query per row.
    const splitsByTxn = splitsForTransactions(chunk.rows.map((row) => row.id));
    // v2.1.0: a list of what counts as spending exports what counts, so the file adds up to the list.
    const meant = partsMeant([...splitsByTxn.keys()], moneyMeant(filter));
    const loanLinks = visibleLoanLinksForTransactions([...splitsByTxn.keys()], viewer);

    for (const row of chunk.rows) {
      const parts = splitsByTxn.get(row.id) ?? [];

      if (parts.length === 0) {
        // Unchanged from the pre-split format -- byte-identical for every transaction that
        // was never split (tests/lib/reports.test.ts asserts this against a fixture).
        rows.push({
          Date: row.date,
          Account: row.accountName,
          Description: row.rawDescription,
          Merchant: row.normalizedMerchant,
          Amount: (row.amountCents / 100).toFixed(2),
          Category: categoryPath(row.categoryId),
          Person: row.attributedUserName ?? UNATTRIBUTED_LABEL,
          Transfer: row.isTransfer ? 'yes' : 'no',
          Source: row.source,
          Notes: row.notes ?? '',
        });
        continue;
      }

      // One row per part: amount, category, note and (v1.63.0) person are the part's own. Date,
      // account, merchant, transfer and source stay the parent's. The part's person is
      // effectivePartPerson's answer: the transaction's unless the part was set.
      const numbered = parts.map((part, index) => ({ part, index, person: effectivePartPerson(part, row.attributedUserId) }));
      const written = numbered.filter((entry) => meant.has(entry.part.id) && (scope === null || entry.person === scopePerson));
      // A self viewer's parts are numbered among themselves: "2/3" would tell them how many parts
      // other people hold. A household viewer keeps the charge's own numbering.
      const selfNumbering = own !== null;
      written.forEach(({ part, index, person }, writtenIndex) => {
        const label = selfNumbering ? `${writtenIndex + 1}/${written.length}` : `${index + 1}/${parts.length}`;
        rows.push({
          Date: row.date,
          Account: row.accountName,
          Description: `${row.rawDescription} (split ${label})`,
          Merchant: row.normalizedMerchant,
          Amount: (part.amountCents / 100).toFixed(2),
          Category: partCategory(part, row.categoryId, loanLinks.get(row.id) ?? []),
          Person: person === null ? UNATTRIBUTED_LABEL : (nameById.get(person) ?? UNATTRIBUTED_LABEL),
          Transfer: row.isTransfer ? 'yes' : 'no',
          Source: row.source,
          Notes: part.note ?? '',
        });
      });
    }
  }

  return toCsv(rows, [
    { key: 'Date', header: 'Date' },
    { key: 'Account', header: 'Account' },
    { key: 'Description', header: 'Description' },
    { key: 'Merchant', header: 'Merchant' },
    { key: 'Amount', header: 'Amount' },
    { key: 'Category', header: 'Category' },
    { key: 'Person', header: 'Person' },
    { key: 'Transfer', header: 'Transfer' },
    { key: 'Source', header: 'Source' },
    { key: 'Notes', header: 'Notes' },
  ]);
}
