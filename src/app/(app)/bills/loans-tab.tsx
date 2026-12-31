import Link from 'next/link';
import { LoanIcon } from '@/components/icons';
import { Bar } from '@/components/ui/Bar';
import { buttonClass } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import type { Viewer } from '@/lib/auth/viewer';
import { itemHref, ownTypeName } from '@/lib/item-links';
import { listLoanSummaries, type LoanSummary } from '@/lib/loans';
import type { WarrantyListItem } from '@/lib/warranty/search';
import { allItems } from './items';
import { money } from './loan-words';
import { payoffWords } from './words';

/** What is still owed, largest first; then what is owed to us, then what is paid off or not known. */
function rank(item: WarrantyListItem, loan: LoanSummary | undefined): number {
  const owing = loan?.owingTodayCents ?? null;
  if (owing === null || owing <= 0) return 2;
  return item.loanDirection === 'lent' ? 1 : 0;
}

export function LoansTab({ viewer, today }: { viewer: Viewer; today: string }) {
  const summaries = new Map(listLoanSummaries(today, viewer).map((loan) => [loan.itemId, loan]));
  const loans = allItems(viewer, today)
    .rows.filter((item) => item.kind === 'loan')
    .map((item) => ({ item, loan: summaries.get(item.id) }))
    .sort(
      (a, b) =>
        rank(a.item, a.loan) - rank(b.item, b.loan) ||
        (b.loan?.owingTodayCents ?? -1) - (a.loan?.owingTodayCents ?? -1) ||
        a.item.name.localeCompare(b.item.name),
    );

  if (loans.length === 0) {
    return (
      <EmptyState
        icon={LoanIcon}
        title="No loans yet"
        action={
          <Link href="/bills/new?kind=loan" className={buttonClass('secondary')}>
            Add a loan
          </Link>
        }
      >
        Add a mortgage, a car loan or money you lent, and see what is owing today and when it is done.
      </EmptyState>
    );
  }

  return (
    <ul className="grid gap-x-11 gap-y-9 sm:grid-cols-2 xl:grid-cols-3">
      {loans.map(({ item, loan }) => (
        <li key={item.id} className="min-w-0">
          <LoanCard item={item} loan={loan} />
        </li>
      ))}
    </ul>
  );
}

function LoanCard({ item, loan }: { item: WarrantyListItem; loan: LoanSummary | undefined }) {
  const owing = loan?.owingTodayCents ?? null;
  const fraction = loan?.payoffFraction ?? null;
  const by = item.vendor ?? ownTypeName(item.typeName, item.kind);
  const words = owing === 0 ? 'Paid off' : payoffWords(fraction, loan?.payoffProjection?.projectedPayoffMonth ?? null);
  return (
    <Link
      href={itemHref(item.id)}
      className="group flex h-full flex-col gap-2 border-t-2 border-ink pt-4"
    >
      <h2 className="text-lg font-bold break-words text-ink decoration-2 underline-offset-4 group-hover:underline">{item.name}</h2>
      {by === null ? null : <span className="truncate text-sm text-muted">{by}</span>}
      <span className="mt-auto flex flex-wrap items-baseline gap-x-2 pt-1">
        {owing === null ? (
          <span className="text-md text-muted">No balance yet</span>
        ) : (
          <>
            <b className="tabnum text-3xl leading-tight font-bold tracking-tight text-ink">{money(owing)}</b>
            {item.loanDirection === 'lent' && owing > 0 ? <span className="text-sm text-muted">owed to you</span> : null}
          </>
        )}
      </span>
      {fraction === null ? null : <Bar value={fraction} max={1} />}
      {words === '' ? null : <span className="text-sm text-muted">{words}</span>}
    </Link>
  );
}
