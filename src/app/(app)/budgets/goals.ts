import { canActOnOwner, type Viewer } from '@/lib/auth/viewer';
import { listAttributablePeople } from '@/lib/auth/users';
import { dayLabel, monthLabel } from '@/lib/dates';
import { listContributions, listGoals, type GoalWithProgress } from '@/lib/goals';
import { leftToSpend } from '@/lib/left-to-spend';
import { getSavingsTarget, type SavingsTargetMode } from '@/lib/savings-target';
import { dollars } from './words';

/** One goal as its card shows it. Client files import these types only. */
export interface GoalCard {
  id: number;
  name: string;
  /** Null for a shared goal. */
  who: string | null;
  savedCents: number;
  targetCents: number;
  /** The goal date and the pace, a line each. */
  lines: string[];
  late: boolean;
  archived: boolean;
  mayEdit: boolean;
  history: { id: number; date: string; who: string; note: string | null; amountCents: number }[];
}

export interface Savings {
  /** Null for no target. */
  mode: SavingsTargetMode | null;
  value: number;
  /** The share in money this month, the same figure Home takes off; null when it says nothing new. */
  cents: number | null;
}

export interface GoalsData {
  goals: GoalCard[];
  hasArchived: boolean;
  savings: Savings;
  /** Whose goals this person may add. */
  people: { id: number; name: string }[];
}

/** What is worth saying about a goal under its bar. */
export function goalLines({ targetDate, pace }: Pick<GoalWithProgress, 'targetDate' | 'pace'>, today: string): string[] {
  if (pace.met) return ['Reached'];
  // This month alone is not a pace yet.
  const lately = pace.avgMonths > 0 && pace.avgMonthlyCents > 0 ? pace.avgMonthlyCents : null;
  if (targetDate === null) {
    return lately !== null && pace.projectedFinishMonth !== null
      ? [`At ${dollars(lately)} a month, done by ${monthLabel(pace.projectedFinishMonth)}`]
      : [];
  }
  const date = dayLabel(targetDate, today);
  if (pace.overdue) return [`Goal date ${date} has passed, ${dollars(pace.remainingCents)} to go`];
  const needs = pace.requiredMonthlyCents === null ? null : `Needs ${dollars(pace.requiredMonthlyCents)} a month`;
  return [`Goal date ${date}`, ...(needs === null ? [] : [lately === null ? needs : `${needs}, gets about ${dollars(lately)}`])];
}

export function goalsData(viewer: Viewer, today: string, showArchived: boolean): GoalsData {
  const all = listGoals({ includeArchived: true, today }, viewer);
  const month = today.slice(0, 7);
  const target = getSavingsTarget(month);
  const share = target?.mode === 'percent' ? leftToSpend({ month, today, ownerUserId: null, viewer }).savingsCents : 0;
  return {
    goals: all
      .filter((goal) => showArchived || !goal.archived)
      .sort((a, b) => Number(a.archived) - Number(b.archived))
      .map((goal) => ({
        id: goal.id,
        name: goal.name,
        who: goal.ownerName,
        savedCents: goal.savedCents,
        targetCents: goal.targetCents,
        lines: goalLines(goal, today),
        late: !goal.pace.met && goal.pace.overdue,
        archived: goal.archived,
        mayEdit: canActOnOwner(goal.ownerUserId, viewer),
        history: listContributions(goal.id, viewer).map((entry) => ({
          id: entry.id,
          date: dayLabel(entry.date, today),
          who: entry.userName,
          note: entry.note,
          amountCents: entry.amountCents,
        })),
      })),
    hasArchived: all.some((goal) => goal.archived),
    savings: { mode: target?.mode ?? null, value: target?.value ?? 0, cents: share > 0 ? share : null },
    people: listAttributablePeople()
      .filter((person) => canActOnOwner(person.id, viewer))
      .map(({ id, name }) => ({ id, name })),
  };
}
