import { ownerScope, type Viewer } from '@/lib/auth/viewer';
import { billsFor, type BillsRead } from '@/lib/bills-list';
import { typicalIncomeFrom } from '@/lib/budget-income';
import { addMonths, daysBetweenIso, monthEnd, monthOf, monthStart } from '@/lib/dates';
import { sameDaysLastMonth } from '@/lib/delta';
import { cashflowForRange, cashflowTrend } from '@/lib/reports';
import { savingsTargetsFor } from '@/lib/savings-target';

/**
 * Home's one figure: what is coming in this month, less what is spent, less the bills still due,
 * less what goes to savings. The four parts always add up to it.
 */
export interface LeftToSpend {
  month: string;
  phase: 'current' | 'finished';
  /** The larger of what came in and the usual; only what came in once the month is over. */
  incomeCents: number;
  receivedCents: number;
  /** `incomeCents` is the usual, because less than that has come in so far. */
  incomeIsUsual: boolean;
  /** The month's spending as Reports has it, plus bills marked paid that the bank has not shown yet. */
  spentCents: number;
  dueCents: number;
  /** The household's savings target. Zero for one person: the target is not anybody's own. */
  savingsCents: number;
  leftCents: number;
  /** Whole days after today. */
  daysLeft: number;
  /** Spent by this day last month; null once the month is over, or with nothing last month to compare. */
  lastMonthAtThisPointCents: number | null;
}

/** Far enough back to know whether the usual income has three real months behind it. */
const HISTORY_MONTHS = 12;

export function leftToSpend(input: {
  month: string;
  today: string;
  ownerUserId: number | null;
  viewer: Viewer;
  /** The same person's bills on the same day, when the page has already read them. */
  bills?: BillsRead;
}): LeftToSpend {
  const { month, viewer } = input;
  // A month still ahead is read as on its first day.
  const today = month > monthOf(input.today) ? monthStart(month) : input.today;
  const scope = ownerScope(viewer) ?? input.ownerUserId;
  const current = month >= monthOf(today);

  const rows = cashflowTrend(HISTORY_MONTHS + 1, { endMonth: month, attributedUserId: scope }, viewer);
  const own = rows[rows.length - 1];
  const receivedCents = own?.incomeCents ?? 0;
  const usualCents = current ? (typicalIncomeFrom(rows.slice(0, -1)).typicalIncomeCents ?? 0) : 0;
  const incomeCents = Math.max(receivedCents, usualCents);

  // A bill moves from due to spent the moment it is paid, so paying one never changes what is left.
  const bills = current ? (input.bills ?? billsFor({ today, ownerUserId: scope, viewer })) : null;
  const spentCents = (own?.spendCents ?? 0) + (bills?.markedPaidCents ?? 0);
  const dueCents = bills?.dueCents ?? 0;
  const savingsCents = scope === null ? (savingsTargetsFor([{ month, incomeCents }]).get(month) ?? 0) : 0;

  const before = rows.find((row) => row.month === addMonths(month, -1));
  const hasBefore = before !== undefined && (before.spendCents !== 0 || before.incomeCents !== 0 || before.uncategorizedInCents !== 0);

  return {
    month,
    phase: current ? 'current' : 'finished',
    incomeCents,
    receivedCents,
    incomeIsUsual: usualCents > receivedCents,
    spentCents,
    dueCents,
    savingsCents,
    leftCents: incomeCents - spentCents - dueCents - savingsCents,
    daysLeft: current ? Math.max(0, daysBetweenIso(today, monthEnd(month))) : 0,
    lastMonthAtThisPointCents:
      current && hasBefore ? cashflowForRange(sameDaysLastMonth(today), { attributedUserId: scope }, viewer).spendCents : null,
  };
}
