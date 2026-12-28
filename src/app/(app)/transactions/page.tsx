import { redirect } from 'next/navigation';
import { AskInWords } from '@/components/AskInWords';
import { BackLink } from '@/components/ui/BackLink';
import { Tabs } from '@/components/ui/Tabs';
import { acceptsTransactions, listAccounts } from '@/lib/accounts';
import { ASK_MAX_QUESTION_CHARS } from '@/lib/ai/ask';
import { localAiActive } from '@/lib/ai/config';
import { requireUser } from '@/lib/auth/session';
import { findUserById, listAttributablePeople } from '@/lib/auth/users';
import { isSelfScoped } from '@/lib/auth/viewer';
import { listCategories } from '@/lib/categories';
import { reviewQueueCount } from '@/lib/categorize/engine';
import { resolveRange } from '@/lib/date-range';
import { todayIso } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { waitingSetAsideCount } from '@/lib/import/set-aside';
import { listLoanRows } from '@/lib/loans';
import { PLACES } from '@/lib/places';
import { AddMenu } from './add-menu';
import { queryOf, tabOf } from './address';
import { loadAll } from './all-data';
import { AllTab } from './all-tab';
import { FilterButton } from './filter-sheet';
import { loadReview } from './review/load-review';
import { ReviewTab } from './review/review-tab';
import { SearchBox } from './search-box';

export const dynamic = 'force-dynamic';

type Params = Record<string, string | string[] | undefined>;

export default async function TransactionsPage({ searchParams }: { searchParams: Promise<Params> }) {
  const viewer = await requireUser();
  const query = queryOf(await searchParams);
  const now = new Date();
  const today = todayIso(now, readEnv().tz);

  // Review is the household's work list, so a self-only member has neither the tab nor its count.
  const selfOnly = isSelfScoped(viewer);
  const waiting = selfOnly ? 0 : reviewQueueCount() + waitingSetAsideCount();
  const tab = tabOf(query, { selfOnly, waiting });
  // At its own address it stays Review when the last one is filed, with the Undo still in reach.
  if (tab === 'review' && query.review !== '1') redirect(PLACES.review.href);

  // An asset account holds a typed balance and never a transaction.
  const accounts = listAccounts({}, viewer)
    .filter((account) => acceptsTransactions(account.type))
    .map(({ id, name }) => ({ id, name }));
  // Archived ones too, so a purchase filed under one still says so.
  const categories = listCategories({ includeArchived: true }).map(({ id, name, parentId, sortOrder, isArchived }) => ({
    id,
    name,
    parentId,
    sortOrder,
    isArchived,
  }));
  const people = selfOnly ? [] : listAttributablePeople().map(({ id, name }) => ({ id, name }));

  const range = resolveRange({ preset: query.range, from: query.from, to: query.to, today, fallback: null });
  const all = tab === 'all' ? loadAll({ viewer, query, range, today, names: { accounts, categories, people } }) : null;

  return (
    <div data-page-width="wide" className="flex flex-col gap-5">
      {query.via === 'budgets' && !selfOnly ? <BackLink href={PLACES.budget.href}>Back to {PLACES.budget.label}</BackLink> : null}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="mr-auto text-2xl font-semibold tracking-tight text-ink sm:text-display">{PLACES.transactions.label}</h1>
          {all === null ? null : (
            <>
              <SearchBox query={query} />
              <FilterButton
                query={query}
                range={range}
                today={today}
                on={all.chips.length}
                total={all.total}
                accounts={accounts}
                categories={categories}
                people={people}
                ask={localAiActive(now) ? <AskInWords maxChars={ASK_MAX_QUESTION_CHARS} /> : null}
              />
            </>
          )}
          {selfOnly ? null : (
            <AddMenu
              primary={tab === 'all'}
              accounts={accounts}
              categories={categories}
              people={people}
              today={today}
              defaultAccountId={findUserById(viewer.id)?.lastAccountId ?? null}
            />
          )}
        </div>
        {selfOnly ? null : (
          <Tabs
            label={PLACES.transactions.label}
            items={[
              { href: PLACES.review.href, label: PLACES.review.label, count: waiting },
              { href: PLACES.all.href, label: PLACES.all.label },
            ]}
            current={tab === 'review' ? PLACES.review.href : PLACES.all.href}
          />
        )}
      </div>
      {all === null ? (
        <ReviewTab data={loadReview(viewer, now)} people={people} categories={categories} />
      ) : (
        <AllTab
          data={all}
          query={query}
          categories={categories}
          people={people}
          loans={
            selfOnly
              ? []
              : listLoanRows(today, viewer)
                  .filter((loan) => loan.currentBalanceCents !== null)
                  .map((loan) => ({ id: loan.itemId, name: loan.name }))
          }
          selfOnly={selfOnly}
        />
      )}
    </div>
  );
}
