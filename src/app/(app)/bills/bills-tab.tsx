import Link from 'next/link';
import type { ReactNode } from 'react';
import { BillsIcon } from '@/components/icons';
import { Block, BlockRow } from '@/components/ui/Block';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureSummary } from '@/components/ui/Disclosure';
import { EmptyState } from '@/components/ui/EmptyState';
import type { SessionUser } from '@/lib/auth/session';
import { canActOnOwner } from '@/lib/auth/viewer';
import type { BillRow, BillsOverview } from '@/lib/bills-list';
import { dayLabel, monthLabel } from '@/lib/dates';
import { itemHref, itemPlace } from '@/lib/item-links';
import { formatCents, sumCents, wholeDollars } from '@/lib/money';
import type { WarrantyListItem } from '@/lib/warranty/search';
import { BillQuestions } from './bill-questions';
import { allItems } from './items';
import { MarkPaidButton, type PayFrom } from './mark-paid';
import { BillMarkButton } from './mark-buttons';
import { payFrom } from './pay-from';
import { endsWords, ordinal } from './words';

/** Wide enough for "$12,345.67", so every amount on the page ends on one line. */
const AMOUNT = 'tabnum text-right font-semibold text-ink';
/** On a phone the whole row opens the bill: the name alone is half a thumb high. The row is `relative`, and so is a button in it. */
const NAME_LINK = 'underline-offset-3 hover:text-accent-text hover:underline max-sm:after:absolute max-sm:after:inset-0';

export function BillsTab({ bills, viewer, today }: { bills: BillsOverview; viewer: SessionUser; today: string }) {
  const { ask, upcoming, everyMonth, everyMonthCents } = bills;
  const items = new Map(allItems(viewer, today).rows.map((item) => [item.id, item]));
  const listed = new Set([...everyMonth, ...upcoming.flatMap((month) => month.rows)].map((row) => row.itemId));
  // A bill with no amount yet, one that has ended and one paid in full are in neither list.
  const others = [...items.values()].filter((item) => itemPlace(item.kind) === 'bills' && !listed.has(item.id));

  if (ask.length + upcoming.length + everyMonth.length + others.length === 0) {
    return (
      <EmptyState
        icon={BillsIcon}
        title="No bills yet"
        action={
          <Link href="/bills/new?kind=bill" className={buttonClass('secondary')}>
            Add a bill
          </Link>
        }
      >
        Bills show up here by themselves once your statements hold a few months of them.
      </EmptyState>
    );
  }

  const from = payFrom(viewer, viewer.id);
  const total = sumCents(upcoming.map((month) => month.totalCents));
  return (
    <div className="flex min-w-0 flex-col gap-9">
      <BillQuestions rows={ask} />

      <section aria-labelledby="next-heading" className="flex min-w-0 flex-col gap-2.5">
        <header className="flex items-baseline gap-3">
          <h2 id="next-heading" className="mr-auto text-lg font-bold text-ink">
            Next 30 days
          </h2>
          {upcoming.length === 0 ? null : <b className="tabnum pr-3.5 text-lg font-bold text-ink sm:pr-4">{formatCents(total)}</b>}
        </header>
        {upcoming.length === 0 ? (
          <p className="border-y border-line py-3.5 text-md text-muted">Nothing is due.</p>
        ) : (
          upcoming.map((month) => (
            // One month is the whole list, and the heading already has its total.
            <Block
              key={month.month}
              title={monthLabel(month.month).split(' ')[0]}
              total={upcoming.length === 1 ? undefined : formatCents(month.totalCents)}
            >
              {month.rows.map((row) => (
                <UpcomingRow key={row.id} row={row} today={today} from={rowFrom(from, viewer, row, items)} />
              ))}
            </Block>
          ))
        )}
      </section>

      {everyMonth.length === 0 ? null : (
        <Block level={2} title="Every month" total={`about ${wholeDollars(everyMonthCents)}`}>
          {everyMonth.map((row) => (
            <EveryMonthRow key={row.id} row={row} today={today} isLoan={row.itemId !== null && items.get(row.itemId)?.kind === 'loan'} />
          ))}
        </Block>
      )}

      {others.length === 0 ? null : (
        <details className="group/disclosure">
          <DisclosureSummary className="min-h-11">Not counted ({others.length})</DisclosureSummary>
          <ul className="border-y border-line">
            {others.map((item) => (
              <li key={item.id} className="relative flex min-h-12 items-center gap-3.5 border-t border-line py-2 first:border-t-0">
                <Link href={itemHref(item.id)} className={`min-w-0 flex-1 py-1.5 font-semibold break-words text-ink ${NAME_LINK}`}>
                  {item.name}
                </Link>
                <span className="text-right text-sm text-muted">{whyNotCounted(item, today)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** Adding the transaction with the mark is the owner's or an admin's to do, whoever is looking. */
function rowFrom(from: PayFrom, viewer: SessionUser, row: BillRow, items: ReadonlyMap<number, WarrantyListItem>): PayFrom {
  const owner = row.itemId === null ? undefined : items.get(row.itemId)?.ownerUserId;
  return { ...from, mayAdd: owner !== undefined && canActOnOwner(owner, viewer) };
}

/** Only a due date typed on a bill is marked by hand. Everything else is paid when the bank says so. */
function installmentOf(row: BillRow): number | null {
  const id = /^installment:(\d+)/.exec(row.id)?.[1];
  return id === undefined ? null : Number(id);
}

function UpcomingRow({ row, today, from }: { row: BillRow; today: string; from: PayFrom }) {
  const date = row.nextDate as string;
  const installmentId = installmentOf(row);
  const byHand = installmentId !== null;
  const words = [
    row.cadence === 'once' ? null : row.cadence,
    row.priceFromCents === null ? null : `up from ${formatCents(row.priceFromCents)}`,
    row.cancelBy === null ? null : `ends ${dayLabel(row.cancelBy, today)}`,
  ].filter((part) => part !== null);
  return (
    <BlockRow
      className={`relative grid grid-cols-[3.25rem_minmax(0,1fr)_auto] items-center gap-x-3 ${
        byHand ? 'sm:grid-cols-[3.25rem_minmax(0,1fr)_auto_6rem]' : 'sm:grid-cols-[3.25rem_minmax(0,1fr)_6rem]'
      }`}
    >
      <span className={`text-sm tabnum ${date < today ? 'font-semibold text-negative' : 'text-muted'}`}>{dayLabel(date, date)}</span>
      <span className="min-w-0">
        <Name row={row} />
        <Sub>
          {date < today ? <span className="font-semibold text-negative">late{words.length === 0 ? '' : ', '}</span> : null}
          {words.join(', ')}
        </Sub>
      </span>
      <span className={`${AMOUNT} col-start-3 row-start-1 ${byHand ? 'sm:col-start-4' : ''}`.trim()}>{formatCents(row.amountCents)}</span>
      {!byHand ? null : (
        <MarkPaidButton
          due={{ installmentId, name: row.name, amountCents: row.amountCents }}
          from={from}
          today={today}
          className="relative col-start-2 my-1 justify-self-start sm:col-start-auto sm:my-0"
        />
      )}
    </BlockRow>
  );
}

function EveryMonthRow({ row, today, isLoan }: { row: BillRow; today: string; isLoan: boolean }) {
  const when =
    row.nextDate === null
      ? null
      : row.cadence === 'yearly'
        ? `once a year, next ${dayLabel(row.nextDate, today)}`
        : `on the ${ordinal(Number(row.nextDate.slice(8, 10)))}`;
  const words = [row.payee, when, row.cancelBy === null ? null : `ends ${dayLabel(row.cancelBy, today)}`].filter((part) => part !== null);
  const line = words.join(', ');
  return (
    <BlockRow className="relative grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 sm:grid-cols-[minmax(0,1fr)_auto_6rem] sm:gap-x-3">
      <span className="min-w-0">
        <Name row={row} />
        <Sub>{line.charAt(0).toUpperCase() + line.slice(1)}</Sub>
      </span>
      {row.merchant !== null && row.itemId === null ? (
        <BillMarkButton merchant={row.merchant} name={row.name} mark="not_recurring" variant="text" className="relative" />
      ) : isLoan && row.href !== null ? (
        <Link href={row.href} aria-label={`Loan: ${row.name}`} className={buttonClass('text', 'sm', 'relative shrink-0')}>
          Loan
        </Link>
      ) : null}
      <span className={`${AMOUNT} col-start-3 min-w-20`}>{formatCents(row.amountCents)}</span>
    </BlockRow>
  );
}

function Name({ row }: { row: BillRow }) {
  if (row.href === null) return <b className="block font-semibold break-words text-ink">{row.name}</b>;
  return (
    <Link href={row.href} className={`block font-semibold break-words text-ink ${NAME_LINK}`}>
      {row.name}
    </Link>
  );
}

function Sub({ children }: { children: ReactNode }) {
  return <span className="block text-sm break-words text-muted empty:hidden">{children}</span>;
}

function whyNotCounted(item: WarrantyListItem, today: string): string {
  if (item.status === 'expired') return endsWords(item, today);
  if (item.kind === 'bill') return 'Nothing due';
  return item.billingAmountCents === null ? 'No amount yet' : endsWords(item, today);
}
