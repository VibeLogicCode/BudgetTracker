import Link from 'next/link';
import type { SessionUser } from '@/lib/auth/session';
import { monthEnd, monthLabel, monthOf, monthStart } from '@/lib/dates';
import { sameDaysLastMonth } from '@/lib/delta';
import { listGoals } from '@/lib/goals';
import { formatCents } from '@/lib/money';
import { categoryBreakdown, cashflowForRange } from '@/lib/reports';
import { transactionsHref } from '@/lib/transaction-links';
import { GoalLines, HomeBlock, Quiet } from './blocks';

const monthName = (month: string) => monthLabel(month).split(' ')[0];

/**
 * Home for somebody who sees only their own money: what they spent, where it went, and the goals
 * they share. Every read here is scoped to them, and nothing about the household is read at all.
 */
export function KidHome({ viewer, today }: { viewer: SessionUser; today: string }) {
  const month = monthOf(today);
  const range = { from: monthStart(month), to: monthEnd(month) };
  const own = { attributedUserId: viewer.id };
  const spentCents = cashflowForRange(range, own, viewer).spendCents;
  const before = cashflowForRange(sameDaysLastMonth(today), own, viewer).spendCents;
  const categories = categoryBreakdown({ ...range, ...own, rollup: false }, viewer).filter((row) => row.spentCents !== 0);
  const goals = listGoals({ today }, viewer).map((goal) => ({
    id: goal.id,
    name: goal.name,
    percent: percentOf(goal.savedCents, goal.targetCents),
  }));

  return (
    <div className="flex min-w-0 flex-col gap-9">
      <div className="flex min-w-0 flex-col gap-3">
        <h1 className="text-2xl font-semibold tracking-tight break-words text-ink sm:text-display">Hi {viewer.name}</h1>
        <p className="text-xl font-medium tracking-tight text-ink sm:text-display">
          You spent <b className="tabnum text-5xl leading-none font-bold tracking-tighter sm:text-7xl">{formatCents(spentCents)}</b> in {monthName(month)}
        </p>
        <p className="text-sm text-muted">{formatCents(before)} by this day last month</p>
      </div>

      <HomeBlock id="where" title="Where it went">
        {categories.length === 0 ? (
          <Quiet>Nothing yet this month</Quiet>
        ) : (
          <ul className="border-y border-line">
            {categories.map((row) => (
              <li key={row.categoryId ?? 'none'} className="border-t border-line first:border-t-0">
                <Link
                  href={transactionsHref({ range, person: null }, { kind: 'category', categoryId: row.categoryId, exact: row.categoryId !== null })}
                  className="flex min-h-12 items-center gap-3.5 py-2.5 hover:bg-surface-2"
                >
                  <b className="min-w-0 flex-1 truncate font-semibold text-ink">{row.categoryId === null ? 'No category' : row.categoryName}</b>
                  <span className="tabnum shrink-0 text-right text-ink">{formatCents(row.spentCents)}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </HomeBlock>

      {goals.length === 0 ? null : (
        <HomeBlock id="goals" title={goals.length === 1 ? 'Our goal' : 'Our goals'}>
          <GoalLines goals={goals} />
        </HomeBlock>
      )}
    </div>
  );
}

/** Whole per cent, and 100 only when it is all there. */
export function percentOf(savedCents: number, targetCents: number): number {
  if (targetCents <= 0) return 100;
  const percent = Math.max(0, Math.floor((savedCents / targetCents) * 100));
  return Math.min(100, percent);
}
