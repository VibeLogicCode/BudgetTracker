import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { billInstallments, warrantyItemTypes, warrantyItems } from '@/db/schema';
import { ownerScope, type Viewer } from '@/lib/auth/viewer';
import { addDaysIso, addMonthsClamped, daysBetweenIso, monthEnd, monthOf, monthsBetween } from '@/lib/dates';
import { budgetProgress, budgetTotals, type BudgetRow } from '@/lib/budgets';
import { sumCents } from '@/lib/money';
import { unpaidInstallments } from '@/lib/warranty/installments';

/**
 * And nothing bounded the other end: with includeOverdue, an installment from years ago was
 * exactly as eligible as one from last week. Most-overdue-first with a cutoff, not literally
 * everything ever missed. Shared by the Coming up card and the Expected rows it sits beside.
 */
export const COMING_UP_OVERDUE_DAYS = 90;

/** Whether the Coming up card shows this bill row: not overdue, or overdue by no more than the bound. */
export function withinComingUpBound(bill: { overdue: boolean; dueDate: string }, today: string): boolean {
  return !bill.overdue || daysBetweenIso(bill.dueDate, today) <= COMING_UP_OVERDUE_DAYS;
}

/**
 * Upcoming bills + safe-to-spend (spec 2026-08-22, v1.7.0, Task 9 / ruling 8). "Upcoming
 * bills v1" is deliberately narrow: only warranty_items whose TYPE kind is subscription or
 * contract, with both billing_cycle and billing_amount_cents set. No merchant-pattern bill
 * inference, and warranty/loan items are never bills here even if they happen to carry a
 * billing pair (a loan's billing pair is its payment, not a "bill" in this sense).
 *
 * Both functions are PURE with respect to the clock (project-wide v1.4.0 rule): they take
 * `today`/`month` as plain string arguments and never call `new Date()`. The only
 * non-determinism is the database read itself, exactly like every other lib/*.ts function in
 * this codebase (budgets.ts, reports.ts, etc.) -- "clock-free" here means "same inputs, same
 * db state -> same output", not "no I/O".
 */

export interface UpcomingBill {
  itemId: number;
  name: string;
  kind: 'subscription' | 'contract' | 'bill';
  dueDate: string;
  amountCents: number;
  /** v1.12.0: present only for SCHEDULE-derived rows. Null for a cadence occurrence, which has
   *  no row of its own to point at. Callers key their list on it, because one bill item can
   *  contribute several rows and the item id no longer identifies a row. */
  installmentId: number | null;
  /** v1.12.0: always false for a cadence occurrence -- nextOccurrence() only ever returns a date
   *  strictly after `today`, so a cadence row cannot be in the past by construction. */
  overdue: boolean;
}

/**
 * The next occurrence of a recurring anchor date, strictly after `today`, stepping by whole
 * multiples of `stepMonths` (1 for monthly, 12 for annual) from the anchor. Reuses
 * addMonthsClamped for every month computation -- so a day-of-month that does not exist in
 * the target month (the 31st landing in February) clamps to that month's last day, exactly
 * the way warranty expiry dates already do (src/lib/warranty/expiry.ts).
 *
 * The anchor's own day-of-month/month-and-day is never itself re-derived from a previous
 * occurrence: every candidate is computed fresh from the ORIGINAL anchor plus a step count,
 * so a short-month clamp in one month (Jan 31 -> Feb 28) does not "stick" and drag the
 * following month's occurrence down to the 28th too (March is still the 31st).
 */
function nextOccurrence(anchor: string, today: string, stepMonths: number): string {
  let steps = Math.floor(monthsBetween(monthOf(anchor), monthOf(today)) / stepMonths);
  let candidate = addMonthsClamped(anchor, steps * stepMonths);
  while (candidate <= today) {
    steps += 1;
    candidate = addMonthsClamped(anchor, steps * stepMonths);
  }
  return candidate;
}

const RECURRING_KINDS = ['subscription', 'contract'] as const;

/**
 * Bills due within `days` of `today` (inclusive of the boundary day itself), sorted by dueDate
 * ascending. Two sources, one array:
 *
 *   1. the CADENCE half (unchanged since v1.7.0): subscription/contract items with a billing
 *      pair, walked forward from their anchor by nextOccurrence().
 *   2. v1.12.0, the SCHEDULE half: unpaid bill_installments rows on bill-kind items.
 *
 * `includeOverdue` defaults to FALSE, and safeToSpend() keeps that default deliberately. Its
 * billsDueCents answers "is what is left in my budget enough for what the rest of THIS MONTH
 * still owes"; folding in an installment from two years ago that nobody ever marked paid would
 * quietly and permanently distort that number, and it would do so most for the household that is
 * worst at housekeeping. The dashboard card, whose whole job is to surface the thing you forgot,
 * passes true.
 *
 * Overdue rows need no second sort key: their dates are earlier, so the existing ascending sort
 * already puts them first.
 *
 * v1.13.0 ruling R2: `viewer` is REQUIRED. Both halves are scoped -- the cadence half by the
 * item's owner_user_id, and the schedule half through unpaidInstallments' existing ownerUserId
 * option, which has been there since v1.12.0 and needed no change.
 *
 * v1.62.0: `ownerUserId` narrows to one person's items (a person pill, a personal Budgets
 * section), resolved as `ownerScope(viewer) ?? ownerUserId` -- recurring.ts's resolveScope order,
 * so a self viewer's own scope always wins and the argument can only narrow a viewer already
 * entitled to every member's bills.
 */
export function upcomingBills(input: {
  today: string;
  days: number;
  includeOverdue?: boolean;
  ownerUserId?: number | null;
  viewer: Viewer;
}): UpcomingBill[] {
  const { today, days } = input;
  const includeOverdue = input.includeOverdue ?? false;
  const windowEnd = addDaysIso(today, days);
  const scope = ownerScope(input.viewer) ?? input.ownerUserId ?? null;

  const clauses = [
    inArray(warrantyItemTypes.kind, RECURRING_KINDS),
    isNotNull(warrantyItems.billingCycle),
    // Defect fix: isNotNull alone let a billing amount of exactly 0 through as "set",
    // putting a $0.00 subscription in the Coming up list contributing nothing. gt(...,
    // 0) excludes both NULL and a zero (or negative) amount in one comparison, since SQL
    // evaluates `column > 0` as false/unknown, never true, for either.
    gt(warrantyItems.billingAmountCents, 0),
    or(isNull(warrantyItems.expiryDate), gte(warrantyItems.expiryDate, today)),
  ];
  if (scope !== null) clauses.push(eq(warrantyItems.ownerUserId, scope));

  const rows = getDb()
    .select({
      itemId: warrantyItems.id,
      name: warrantyItems.name,
      kind: warrantyItemTypes.kind,
      billingCycle: warrantyItems.billingCycle,
      billingAmountCents: warrantyItems.billingAmountCents,
      purchaseDate: warrantyItems.purchaseDate,
    })
    .from(warrantyItems)
    // INNER, not LEFT: an untyped item (typeId NULL) normalises to kind 'warranty' elsewhere
    // (see warrantyItemTypes' doc comment / toItemRow in items.ts) and can never be a bill,
    // so it is correctly dropped by requiring a matching type row at all.
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(and(...clauses))
    .all();

  const result: UpcomingBill[] = [];
  for (const row of rows) {
    // Narrowed by the query above: kind is 'subscription' | 'contract', billingCycle and
    // billingAmountCents are both non-null.
    const stepMonths = row.billingCycle === 'monthly' ? 1 : 12;
    const dueDate = nextOccurrence(row.purchaseDate, today, stepMonths);
    if (dueDate > windowEnd) continue;
    result.push({
      itemId: row.itemId,
      name: row.name,
      kind: row.kind as 'subscription' | 'contract',
      dueDate,
      amountCents: row.billingAmountCents as number,
      installmentId: null,
      overdue: false,
    });
  }

  for (const row of unpaidInstallments({ today, windowEnd, includeOverdue, ownerUserId: scope ?? undefined })) {
    result.push({
      itemId: row.itemId,
      name: row.itemName,
      kind: 'bill',
      dueDate: row.dueDate,
      amountCents: row.amountCents,
      installmentId: row.installmentId,
      overdue: row.overdue,
    });
  }

  result.sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : 0));
  return result;
}

/**
 * `budgetedRemainingCents`: what is left of every category that actually has a resolved
 * limit this month (same pair budgetTotals already exposes for the dashboard's own
 * "Spent this month" tile).
 *
 * v1.62.0: `projectedSpendCents` (a straight-line pace nothing displayed) is gone. Where the
 * month is heading is the month check-in's job (src/lib/month-checkin.ts), which reads the same
 * bills window as billsDueCents below.
 *
 * `billsDueCents`: every upcomingBills() occurrence landing on or before the END of `month`,
 * summed. Deliberately a DIFFERENT window than the dashboard card's own "next 30 days" list:
 * this is "what's left in the budget, minus what the month itself still owes", not a fixed
 * lookahead.
 *
 * v1.13.0 micro-ruling M8: for a SELF viewer this reads the PERSONAL budget scope, not the
 * household one. Leaving it household would put the family's total on a child's dashboard
 * through the Coming-up card, which ruling R2 forbids -- and it would do so through the one
 * figure on that card nobody would think to check.
 *
 * Ruling R10 (savings excluded from safe-to-spend) holds here BY CONSTRUCTION, not by any
 * filter in this function: every figure above comes from budgetTotals()/budgetProgress(), which
 * are budget-based (category limits and category spend) and never read an account or its
 * balance at all -- a savings account's balance simply never enters this computation. Any
 * FUTURE figure added to this return value that is balance-based (an account total, a payoff
 * projection, anything read from src/lib/accounts.ts or src/lib/networth.ts) MUST gate itself
 * through countsTowardSafeToSpend() (src/lib/accounts.ts) the same way the net-worth/dashboard
 * balance readers already do -- do not assume this function's current silence on accounts means
 * the rule does not apply.
 */
export function safeToSpend(input: {
  month: string;
  today: string;
  viewer: Viewer;
}): { budgetedRemainingCents: number; billsDueCents: number } {
  const { month, today } = input;
  const scope = ownerScope(input.viewer);

  const totals = budgetTotals(scope === null ? budgetProgress(month) : budgetProgress(month, 'personal', scope));
  const budgetedRemainingCents = totals.budgetedLimitCents - totals.budgetedSpentCents;

  const billsDueCents = sumCents(billsDueThisMonth({ month, today, viewer: input.viewer }).map((bill) => bill.amountCents));

  return { budgetedRemainingCents, billsDueCents };
}

/**
 * v1.62.0. The bills still due before `month` ends: every upcomingBills() occurrence from `today`
 * to the month's last day, overdue left out (upcomingBills' default, for the reason its docblock
 * gives). ONE definition, so safeToSpend's billsDueCents and the month check-in's due part can
 * never read two different windows.
 */
export function billsDueThisMonth(input: {
  month: string;
  today: string;
  ownerUserId?: number | null;
  viewer: Viewer;
}): UpcomingBill[] {
  const daysUntilMonthEnd = daysBetweenIso(input.today, monthEnd(input.month));
  return upcomingBills({ today: input.today, days: daysUntilMonthEnd, ownerUserId: input.ownerUserId, viewer: input.viewer });
}

export interface SinkingFund {
  categoryId: number;
  itemId: number;
  itemName: string;
  /** The next unpaid installment on that bill. */
  dueDate: string;
  targetCents: number;
  /** The budgets row's own carryCents -- what rollover has already accumulated. */
  carriedCents: number;
}

/**
 * v1.13.0 ruling R11 (item AQ), micro-ruling M9. READ-SIDE ONLY. It changes no limit, no
 * rollover and no total; it joins what the budgets page already has (a row with a carryCents)
 * to what the bills side already has (an unpaid installment on a linked item) so the row can
 * say what it is saving for.
 *
 * The report explicitly refused a per-category monthly target: rollover IS the envelope, and
 * this is the sentence that makes it legible. Do not add a target column here later without
 * reopening R11.
 *
 * One entry per category -- the SOONEST unpaid installment wins when two linked bills share
 * one (billInstallments is ordered due_date ASC, id ASC, and only the first match per category
 * is kept).
 */
export function sinkingFundsFor(input: {
  month: string;
  today: string;
  rows: BudgetRow[];
  viewer: Viewer;
}): Map<number, SinkingFund> {
  const carryByCategory = new Map<number, number>();
  for (const row of input.rows) {
    // A bill linked to a parent saves up in the parent's own row; the parent line's figure also
    // holds what its children have saved for themselves.
    const own = row.children.length === 0 ? row : row.everythingElse;
    carryByCategory.set(row.categoryId, own?.carryCents ?? 0);
    for (const child of row.children) carryByCategory.set(child.categoryId, child.carryCents);
  }

  const scope = ownerScope(input.viewer);
  const clauses = [eq(warrantyItemTypes.kind, 'bill'), isNotNull(warrantyItems.budgetCategoryId), isNull(billInstallments.paidAt)];
  if (scope !== null) clauses.push(eq(warrantyItems.ownerUserId, scope));

  const rows = getDb()
    .select({
      categoryId: warrantyItems.budgetCategoryId,
      itemId: warrantyItems.id,
      itemName: warrantyItems.name,
      dueDate: billInstallments.dueDate,
      amountCents: billInstallments.amountCents,
    })
    .from(billInstallments)
    .innerJoin(warrantyItems, eq(warrantyItems.id, billInstallments.itemId))
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(and(...clauses))
    .orderBy(asc(billInstallments.dueDate), asc(billInstallments.id))
    .all();

  const out = new Map<number, SinkingFund>();
  for (const row of rows) {
    if (row.categoryId === null) continue;
    if (out.has(row.categoryId)) continue;
    const carriedCents = carryByCategory.get(row.categoryId);
    if (carriedCents === undefined) continue;
    out.set(row.categoryId, {
      categoryId: row.categoryId,
      itemId: row.itemId,
      itemName: row.itemName,
      dueDate: row.dueDate,
      targetCents: row.amountCents,
      carriedCents,
    });
  }
  return out;
}
