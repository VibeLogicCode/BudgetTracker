import { redirect } from 'next/navigation';
import { requireUser } from '@/lib/auth/session';
import { listAttributablePeople } from '@/lib/auth/users';
import { isSelfScoped, type Viewer } from '@/lib/auth/viewer';
import { sinkingFundsFor } from '@/lib/bills';
import { rowSuggestions, suggestionsToFill } from '@/lib/budget-suggestions';
import { budgetProgress, budgetTotals, rolloverStartMonth, uncategorizedSpend, type BudgetScope } from '@/lib/budgets';
import { currentMonth, isMonthKey, monthEnd, monthStart, todayIso } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { personalBudgetsOn } from '@/lib/personal-budgets';
import { PLACES } from '@/lib/places';
import { suggestionsFor } from '@/lib/predict/history';
import { transactionsHref } from '@/lib/transaction-links';
import { goalsData } from './goals';
import { GoalsTab } from './goals-tab';
import { groupsFrom, unbudgetedCents } from './lines';
import { SpendingTab, type SpendingTabProps } from './spending-tab';

export const dynamic = 'force-dynamic';

type Params = Record<string, string | string[] | undefined>;

function one(params: Params, key: string): string {
  const value = params[key];
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? '';
}

export default async function BudgetPage({ searchParams }: { searchParams: Promise<Params> }) {
  const viewer = await requireUser();
  // Every budget and goal here is the household's, or somebody's own to set.
  if (isSelfScoped(viewer)) redirect(PLACES.home.href);
  const params = await searchParams;
  const { tz } = readEnv();
  const today = todayIso(new Date(), tz);

  if (one(params, 'tab') === 'goals') {
    const showArchived = one(params, 'archived') === '1';
    return <GoalsTab {...goalsData(viewer, today, showArchived)} today={today} showArchived={showArchived} />;
  }

  const asked = one(params, 'month');
  const thisMonth = currentMonth(new Date(), tz);
  const month = isMonthKey(asked) ? asked : thisMonth;
  const people = personalBudgetsOn() ? listAttributablePeople().map(({ id, name }) => ({ id, name })) : [];
  const userId = people.find((person) => String(person.id) === one(params, 'person'))?.id ?? null;
  // A new month or person is a new page: nothing typed or open carries over to it.
  return <SpendingTab key={`${month}-${userId}`} {...spending(viewer, { month, thisMonth, today, userId })} people={people} />;
}

/** Everything the Spending tab draws for one budget and one month. */
function spending(
  viewer: Viewer,
  { month, thisMonth, today, userId }: { month: string; thisMonth: string; today: string; userId: number | null },
): Omit<SpendingTabProps, 'people'> {
  const scope: BudgetScope = userId === null ? 'household' : 'personal';
  const rows = budgetProgress(month, scope, userId);
  const totals = budgetTotals(rows);
  const mayEdit = userId === null || userId === viewer.id || viewer.role === 'admin';

  // Suggestions are for the month under way: another month's would be made from an unfinished one.
  const suggestions = mayEdit && month === thisMonth ? suggestionsFor({ targetMonth: month, scope, userId }) : null;

  const uncategorized = uncategorizedSpend(month, { scope, attributedUserId: userId }, viewer);
  const range = { from: monthStart(month), to: monthEnd(month) };
  return {
    of: { scope, userId, month },
    groups: groupsFrom(rows, {
      today,
      suggested: suggestions === null ? new Map() : rowSuggestions(suggestions, rows),
      rollsOver: (categoryId) => rolloverStartMonth(scope, userId, categoryId) !== null,
      savingFor: sinkingFundsFor({ month, today, rows, viewer }),
    }),
    figures: {
      spentCents: totals.budgetedSpentCents,
      plannedCents: totals.budgetedLimitCents,
      unbudgetedCents: unbudgetedCents(totals),
      uncategorized:
        uncategorized.totalCents < 50
          ? null
          : {
              cents: uncategorized.totalCents,
              ...(uncategorized.allInReview
                ? { href: PLACES.review.href, label: PLACES.review.label }
                : { href: transactionsHref({ range, person: userId }, { kind: 'uncategorized-spending' }), label: 'See them' }),
            },
    },
    mayEdit,
    mayRollOver: mayEdit && (userId !== null || viewer.role === 'admin'),
    mayFill: suggestions !== null && suggestionsToFill(suggestions, rows).fill.length > 0,
  };
}
