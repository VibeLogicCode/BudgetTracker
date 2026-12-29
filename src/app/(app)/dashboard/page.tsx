import Link from 'next/link';
import { ArrowRightIcon } from '@/components/icons';
import { buttonClass } from '@/components/ui/Button';
import { requireUser, type SessionUser } from '@/lib/auth/session';
import { listAttributablePeople } from '@/lib/auth/users';
import { isSelfScoped } from '@/lib/auth/viewer';
import { billsFor } from '@/lib/bills-list';
import { budgetLines, budgetProgress, budgetTotals, isEverythingElse, type BudgetRow } from '@/lib/budgets';
import { reviewQueueCount } from '@/lib/categorize/engine';
import { switchedStores } from '@/lib/categorize/next-time';
import { addMonths, isMonthKey, monthEnd, monthLabel, monthOf, monthStart, todayIso } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { listGoals } from '@/lib/goals';
import { homeTodo } from '@/lib/home-todo';
import { waitingSetAsideCount } from '@/lib/import/set-aside';
import { leftToSpend } from '@/lib/left-to-spend';
import { listLoanSummaries } from '@/lib/loans';
import { personalBudgetsOn } from '@/lib/personal-budgets';
import { PLACES } from '@/lib/places';
import { transactionsHref } from '@/lib/transaction-links';
import { accountBalances } from './accounts';
import { AccountLines, ALL_ACCOUNTS, BudgetLines, ComingUp, GoalLines, HomeBlock, Owed, Quiet, worstFirst } from './blocks';
import { KidHome, percentOf } from './kid-home';
import { LeftToSpendCard } from './left-to-spend-card';
import { PersonSelect } from './person-select';
import { TodoList } from './todo-list';

export const dynamic = 'force-dynamic';

const MOST_BUDGET_LINES = 5;
const MOST_COMING_UP = 5;
const MOST_ACCOUNTS = 6;
const MOST_GOALS = 3;

type Params = Record<string, string | string[] | undefined>;

export default async function HomePage({ searchParams }: { searchParams: Promise<Params> }) {
  const viewer = await requireUser();
  const now = new Date();
  // One `today` for the whole page, in the household's time zone.
  const today = todayIso(now, readEnv().tz);
  // Before anything about the household is read.
  if (isSelfScoped(viewer)) return <KidHome viewer={viewer} today={today} />;
  return <HouseholdHome viewer={viewer} now={now} today={today} params={await searchParams} />;
}

function HouseholdHome({ viewer, now, today, params }: { viewer: SessionUser; now: Date; today: string; params: Params }) {
  const one = (key: string) => {
    const value = params[key];
    return Array.isArray(value) ? value[0] : value;
  };
  const people = listAttributablePeople().map((person) => ({ id: person.id, name: person.name }));
  const person = people.find((row) => String(row.id) === one('person'))?.id ?? null;
  const thisMonth = monthOf(today);
  const asked = one('month');
  // A month still ahead has nothing to say, so the newest one is this one.
  const month = asked !== undefined && isMonthKey(asked) && asked <= thisMonth ? asked : thisMonth;
  const current = month === thisMonth;
  const range = { from: monthStart(month), to: monthEnd(month) };

  const bills = current ? billsFor({ today, ownerUserId: person, viewer }) : undefined;
  const left = leftToSpend({ month, today, ownerUserId: person, viewer, bills });
  // A person has a budget of their own only where the household keeps those.
  const budgets = person === null ? budgetProgress(month) : personalBudgetsOn() ? budgetProgress(month, 'personal', person) : [];
  const lines = worstFirst(budgetLines(budgets));
  const totals = budgetTotals(budgets);

  const monthHref = (target: string) => {
    const query = new URLSearchParams({ ...(target === thisMonth ? {} : { month: target }), ...(person === null ? {} : { person: String(person) }) }).toString();
    return query === '' ? PLACES.home.href : `${PLACES.home.href}?${query}`;
  };
  const budgetHref = (line: BudgetRow) =>
    isEverythingElse(line)
      ? PLACES.budget.href
      : transactionsHref({ range, person }, { kind: 'budget-category', categoryId: line.categoryId });

  return (
    <div className="flex min-w-0 flex-col gap-9">
      <div className="flex min-w-0 flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="text-2xl font-semibold tracking-tight text-ink sm:text-display">{headingFor(month, thisMonth)}</h1>
          <nav aria-label="Change month" className="mr-auto flex items-center">
            <MonthLink month={addMonths(month, -1)} href={monthHref(addMonths(month, -1))} back />
            {current ? null : <MonthLink month={addMonths(month, 1)} href={monthHref(addMonths(month, 1))} />}
          </nav>
          {people.length > 1 ? <PersonSelect person={person} people={people} month={current ? null : month} /> : null}
        </div>
        <LeftToSpendCard
          left={left}
          budget={lines.length === 0 ? null : { spentCents: totals.budgetedSpentCents, limitCents: totals.budgetedLimitCents }}
          showSavings={person === null}
          spentHref={transactionsHref({ range, person }, { kind: 'filter', spendingOnly: true })}
        />
      </div>

      <div className="grid min-w-0 gap-9 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="flex min-w-0 flex-col gap-9">
          {current ? (
            <HomeBlock id="todo" title="To do">
              <TodoList
                today={today}
                lines={homeTodo({
                  viewer,
                  now,
                  reviewCount: reviewQueueCount() + waitingSetAsideCount(),
                  switched: switchedStores(viewer),
                  // To do is the household's, whoever the figure above is about.
                  bills: person === null ? bills : undefined,
                })}
              />
            </HomeBlock>
          ) : null}

          {lines.length === 0 && person !== null ? null : (
            <HomeBlock id="budget" title={PLACES.budget.label} link={{ label: 'All categories', href: PLACES.budget.href }}>
              {lines.length === 0 ? <Quiet>No budget yet</Quiet> : <BudgetLines lines={lines.slice(0, MOST_BUDGET_LINES)} hrefFor={budgetHref} />}
            </HomeBlock>
          )}

          {bills === undefined ? null : (
            <HomeBlock id="coming-up" title="Coming up" link={{ label: 'All bills', href: PLACES.bills.href }}>
              <ComingUp rows={bills.upcoming.flatMap((block) => block.rows).slice(0, MOST_COMING_UP)} today={today} />
            </HomeBlock>
          )}
        </div>

        {current ? <Side viewer={viewer} today={today} /> : null}
      </div>
    </div>
  );
}

/** What the household has and owes today. A block with nothing in it is left out. */
function Side({ viewer, today }: { viewer: SessionUser; today: string }) {
  const accounts = accountBalances(today, viewer);
  const goals = listGoals({ today }, viewer).slice(0, MOST_GOALS);
  const owed = listLoanSummaries(today, viewer).filter((loan) => loan.loanDirection === 'owed' && loan.owingTodayCents !== null);
  return (
    <div className="flex min-w-0 flex-col gap-9">
      {accounts.length === 0 ? null : (
        <HomeBlock id="accounts" title={PLACES.accounts.label} link={accounts.length > MOST_ACCOUNTS && viewer.role === 'admin' ? ALL_ACCOUNTS : undefined}>
          <AccountLines accounts={accounts.slice(0, MOST_ACCOUNTS)} today={today} />
        </HomeBlock>
      )}
      {goals.length === 0 ? null : (
        <HomeBlock id="goals" title={PLACES.goals.label} link={{ label: 'Open', name: 'Open goals', href: PLACES.goals.href }}>
          <GoalLines goals={goals.map((goal) => ({ id: goal.id, name: goal.name, percent: percentOf(goal.savedCents, goal.targetCents) }))} />
        </HomeBlock>
      )}
      {owed.length === 0 ? null : (
        <HomeBlock id="loans" title={PLACES.loans.label} link={{ label: 'Open', name: 'Open loans', href: PLACES.loans.href }}>
          <Owed cents={owed.reduce((sum, loan) => sum + (loan.owingTodayCents ?? 0), 0)} />
        </HomeBlock>
      )}
    </div>
  );
}

/** "December", and "December 2025" once the year is not this one. */
function headingFor(month: string, thisMonth: string): string {
  const label = monthLabel(month);
  return month.slice(0, 4) === thisMonth.slice(0, 4) ? label.split(' ')[0] : label;
}

function MonthLink({ month, href, back = false }: { month: string; href: string; back?: boolean }) {
  const arrow = <ArrowRightIcon aria-hidden="true" className={`size-4 ${back ? 'rotate-180' : ''}`} />;
  const label = monthLabel(month);
  return (
    <Link href={href} aria-label={label} className={buttonClass('text', 'sm')}>
      {back ? arrow : null}
      {label.slice(0, 3)}
      {back ? null : arrow}
    </Link>
  );
}
