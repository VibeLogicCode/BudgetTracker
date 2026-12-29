import { eq, inArray } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { transactions, transactionSplits, warrantyItems } from '@/db/schema';
import { ownerScope, type Viewer } from '@/lib/auth/viewer';
import { billsFor, type PaymentToCome } from '@/lib/bills-list';
import { flattenBudgetRows, isEverythingElse, type BudgetRow, type BudgetScope } from '@/lib/budgets';
import { listCategories } from '@/lib/categories';
import { monthEnd, monthOf } from '@/lib/dates';
import { checkInHistoryMonths, restOfMonthSpend } from '@/lib/predict/history';
import { checkInMonthEnd, everydayCents, type HistoryStretch } from '@/lib/predict/pace';
import { EFFECTIVE_CATEGORY } from '@/lib/splits';

/**
 * v1.62.0, the month check-in. SERVER-ONLY: it reads the database, so a client component never
 * imports it.
 *
 * Where the month is heading, in three parts a household can check one by one:
 *
 *   spent so far + the bills still to come this month + what is usually spent in the rest of the
 *   month (day-aligned, the median of the last CHECKIN_HISTORY_MONTHS complete months)
 *
 * The bills are Home's own (src/lib/bills-list.ts), so a message and Home never disagree about what
 * is due. The same list says which past rows paid a bill, and those are not usual spending: a bill
 * is counted in the first two parts or in neither, never in the third.
 *
 * Rows held as possible duplicates (set_aside_rows, v1.61.0) are not transactions, so neither the
 * spent figures callers pass nor the history read here can count them.
 */

export interface CheckIn {
  /** The figure already on screen beside it (MUST-8.7). */
  spentCents: number;
  /** Bills still due, plus those marked paid that the bank has not taken yet. */
  dueCents: number;
  /** The usual rest of the month: the median day-aligned month, scaled to the days left. */
  everydayCents: number;
  /** max(spent, 0) + due + everyday. */
  projectedCents: number;
}

export interface MonthCheckIn {
  /** Null before the household has one complete month of history (no straight-line fallback). */
  total: CheckIn | null;
  /** One entry per budget row with a limit, not archived. Empty when `total` is null. */
  byCategory: Map<number, CheckIn>;
  /** The same for each "Everything else" row, by its parent's id. Read either through checkInOf. */
  everythingElse: Map<number, CheckIn>;
  /** How many complete months the history read: 0 to CHECKIN_HISTORY_MONTHS. */
  monthsUsed: number;
}

/** The check-in for one budget row, "Everything else" rows included (they share their parent's id). */
export function checkInOf(checkIn: MonthCheckIn | null, row: BudgetRow): CheckIn | null {
  if (checkIn === null) return null;
  return (isEverythingElse(row) ? checkIn.everythingElse : checkIn.byCategory).get(row.categoryId) ?? null;
}

/**
 * What each payment to come is filed under: the bill's own category when it has one, else its newest
 * payment's. A split payment with parts in more than one has no single one, so it counts in the total only.
 * v2.1.0: of a payment that is part of a transaction, only that part says what it is filed under.
 */
function categoriesOf(payments: readonly PaymentToCome[]): (number | null)[] {
  const db = getDb();
  const itemIds = payments.flatMap(({ itemId }) => (itemId === null ? [] : [itemId]));
  const byItem = new Map(
    db
      .select({ id: warrantyItems.id, categoryId: warrantyItems.budgetCategoryId })
      .from(warrantyItems)
      .where(inArray(warrantyItems.id, itemIds))
      .all()
      .map((row) => [row.id, row.categoryId]),
  );
  const partsOf = new Map<number, { categoryId: number | null; loanItemId: number | null }[]>();
  const rows = db
    .select({ id: transactions.id, categoryId: EFFECTIVE_CATEGORY, loanItemId: transactionSplits.loanItemId })
    .from(transactions)
    .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
    .where(inArray(transactions.id, payments.flatMap(({ lastPaymentId }) => (lastPaymentId === null ? [] : [lastPaymentId]))))
    .all();
  for (const row of rows) partsOf.set(row.id, [...(partsOf.get(row.id) ?? []), row]);
  return payments.map(({ itemId, lastPaymentId }) => {
    const own = itemId === null ? null : (byItem.get(itemId) ?? null);
    const parts = (lastPaymentId === null ? undefined : partsOf.get(lastPaymentId)) ?? [];
    const itsOwn = parts.filter((part) => part.loanItemId !== null && part.loanItemId === itemId);
    const filed = new Set((itsOwn.length > 0 ? itsOwn : parts.filter((part) => part.loanItemId === null)).map((part) => part.categoryId));
    return own ?? (filed.size === 1 ? [...filed][0] : null);
  });
}

export function monthCheckIn(input: {
  month: string;
  /** The household date (todayIso in the household zone). */
  today: string;
  scope: BudgetScope;
  userId: number | null;
  rows: BudgetRow[];
  viewer: Viewer;
  /** The caller's on-screen total: the Dashboard's Spent tile, or the section's own total. */
  spentTotalCents: number;
}): MonthCheckIn | null {
  // The current month only: where July is heading, read in August, is not a check-in.
  if (input.month !== monthOf(input.today)) return null;

  // Ruling R2: a self viewer's own scope wins, whatever the caller asked for.
  let scope: BudgetScope = input.scope;
  let userId = input.userId;
  const own = ownerScope(input.viewer);
  if (own !== null) {
    scope = 'personal';
    userId = own;
  }
  if (scope === 'personal' && userId === null) throw new Error('A personal check-in requires a user');
  const ownerUserId = scope === 'personal' ? userId : null;

  // Owner decision (2026-11-12): nothing before one complete month of history, and no fallback.
  // Checked first, so a new household pays for none of the reads below.
  const empty: MonthCheckIn = { total: null, byCategory: new Map(), everythingElse: new Map(), monthsUsed: 0 };
  // A personal check-in's window starts from that person's own first data month.
  if (checkInHistoryMonths(input.month, ownerUserId).length === 0) return empty;

  // MUST-8.2: the day comes from the household date, and the month's length from monthEnd.
  const dayOfMonth = Number(input.today.slice(8, 10));
  const daysLeft = Number(monthEnd(input.month).slice(8, 10)) - dayOfMonth;

  const bills = billsFor({ today: input.today, ownerUserId, viewer: input.viewer });
  const rest = restOfMonthSpend({ targetMonth: input.month, dayOfMonth, scope, userId, excludeRow: bills.paysBill });
  const stretches = (perMonth: readonly number[] | undefined): HistoryStretch[] =>
    rest.months.map((_month, index) => ({ cents: perMonth?.[index] ?? 0, days: rest.daysAfter[index] }));
  if (everydayCents({ history: stretches(rest.totalByMonth), daysLeft }) === null) {
    return { ...empty, monthsUsed: rest.months.length };
  }

  // A child category's due amount also counts on its parent, as a child's spend does. A bill
  // with no category counts in the total only.
  const parentOf = new Map(listCategories({ includeArchived: true }).map((category) => [category.id, category.parentId]));
  const dueByCategory = new Map<number, number>();
  categoriesOf(bills.toCome).forEach((categoryId, index) => {
    const { amountCents } = bills.toCome[index];
    for (const id of categoryId === null ? [] : [categoryId, parentOf.get(categoryId) ?? null]) {
      if (id !== null) dueByCategory.set(id, (dueByCategory.get(id) ?? 0) + amountCents);
    }
  });

  const checkIn = (spentCents: number, dueCents: number, history: HistoryStretch[]): CheckIn | null => {
    const projectedCents = checkInMonthEnd({ spentCents, dueCents, history, daysLeft });
    const everyday = everydayCents({ history, daysLeft });
    if (projectedCents === null || everyday === null) return null;
    return { spentCents, dueCents, everydayCents: everyday, projectedCents };
  };

  const byCategory = new Map<number, CheckIn>();
  for (const row of flattenBudgetRows(input.rows)) {
    // The rows Budgets draws a heading line for: a limit, and not archived (read-only).
    if (row.isArchived || row.limitCents === null) continue;
    const found = checkIn(row.spentCents, dueByCategory.get(row.categoryId) ?? 0, stretches(rest.byCategory.get(row.categoryId)));
    if (found !== null) byCategory.set(row.categoryId, found);
  }

  // An "Everything else" row covers its parent's figures less the children that have their own row.
  const everythingElse = new Map<number, CheckIn>();
  for (const { categoryId, isArchived, children, everythingElse: line } of input.rows) {
    if (line === null || isArchived) continue;
    const own = children.filter((child) => child.limitCents !== null).map((child) => child.categoryId);
    const less = (figureOf: (id: number) => number) => own.reduce((left, id) => left - figureOf(id), figureOf(categoryId));
    const found = checkIn(
      line.spentCents,
      less((id) => dueByCategory.get(id) ?? 0),
      stretches(rest.months.map((_month, index) => less((id) => rest.byCategory.get(id)?.[index] ?? 0))),
    );
    if (found !== null) everythingElse.set(categoryId, found);
  }

  return {
    total: checkIn(input.spentTotalCents, bills.dueCents + bills.markedPaidCents, stretches(rest.totalByMonth)),
    byCategory,
    everythingElse,
    monthsUsed: rest.months.length,
  };
}
