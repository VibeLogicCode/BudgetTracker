'use client';

import { memo, useMemo, useState, type ReactNode } from 'react';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureButton } from '@/components/ui/Disclosure';
import { RowDialog } from '@/components/ui/RowDialog';
import { AmountCell, TableWrap } from '@/components/ui/Table';
import { dayLabel } from '@/lib/dates';
import { BASIS_LABELS, INTEREST_WORDING, LEDGER_ROW_WORDS } from '@/lib/loans/basis-labels';
import type { Ledger, LedgerDay, LedgerRow } from '@/lib/loans/ledger';
import { formatCents, formatRateBps } from '@/lib/money';
import type { LoanDirection } from '@/lib/warranty/constants';
import { CountFrom } from './count-from';
import { Fact, Facts, Part } from './section';

/** A posting period, or a single entry: a period also says the day it started. */
type Line = LedgerRow & { from?: string };

const MONTHS_SHOWN = 12;
const PAGE_SIZE = 25;

/**
 * How the figure owing today was worked out: a line for each month, and every entry on request.
 * Memoised, because a long loan has hundreds of entries and the page around it re-renders often.
 */
export const LoanLedger = memo(function LoanLedger({
  itemId,
  ledger,
  direction,
  interestFree,
  lateFrom,
  start,
  today,
}: {
  itemId: number;
  ledger: Ledger;
  direction: LoanDirection;
  interestFree: boolean;
  /** The day interest is counted from, when that is after `start`, the day it could be. */
  lateFrom?: string;
  start?: string;
  today: string;
}) {
  const [open, setOpen] = useState(false);
  const months = useMemo(() => byPeriod(ledger.rows), [ledger.rows]);
  const shown = months.slice(-MONTHS_SHOWN).reverse();
  const words = INTEREST_WORDING[direction];

  return (
    <Part title="Month by month">
      {interestFree ? (
        <p className="text-sm text-muted">No interest is charged, so every payment comes off the loan.</p>
      ) : (
        <p className="text-sm text-muted">
          An estimate from the rate and what has been paid. {formatCents(ledger.postedBalanceCents).replace('-', '−')} on the books, and{' '}
          {formatCents(ledger.accruedCents)} of unposted interest.
        </p>
      )}
      <Facts>
        {interestFree ? null : (
          <Fact label={`Will be added on ${dayLabel(ledger.nextPostingDate, today)}`}>{formatCents(ledger.expectedPostingCents)}</Fact>
        )}
        {interestFree ? null : <Fact label={words.paid}>{formatCents(ledger.interestPaidToDateCents)}</Fact>}
        <Fact label={words.paidOff}>{formatCents(ledger.principalPaidToDateCents)}</Fact>
      </Facts>
      {shown.length === 0 ? null : (
        <TableWrap bare className={NARROW}>
          <Headings names={COLUMNS.month} />
          <tbody>
            {shown.map((line, index) => (
              <MonthRow key={`${line.date}-${index}`} line={line} direction={direction} today={today} />
            ))}
          </tbody>
        </TableWrap>
      )}
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)} className={buttonClass('secondary', 'sm')}>
          Show every entry
        </button>
        <a href={`/api/loans/${itemId}/ledger.csv`} className={buttonClass('text', 'sm')}>
          Download as a spreadsheet
        </a>
      </div>
      {open ? (
        <EveryEntry
          rows={ledger.rows}
          periods={months}
          days={ledger.days}
          direction={direction}
          today={today}
          daysNote={lateFrom === undefined || start === undefined ? null : <CountFrom itemId={itemId} counted={lateFrom} start={start} today={today} />}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </Part>
  );
});

type Grouping = 'entry' | 'day' | 'month';
const GROUPINGS: readonly { value: Grouping; label: string }[] = [
  { value: 'entry', label: 'One by one' },
  { value: 'day', label: 'By day' },
  { value: 'month', label: 'By month' },
];
/** Few enough to stay one short line each on a phone, so what happened goes under the date. */
const COLUMNS: Record<Grouping, readonly string[]> = {
  entry: ['Date', 'Amount', 'Balance'],
  day: ['Date', 'Interest', 'Unposted', 'Balance'],
  month: ['Month', 'Payment', 'Interest', 'Balance'],
};
const NARROW = 'max-sm:[&_td]:px-1.5 max-sm:[&_th]:px-1.5';

function Headings({ names }: { names: readonly string[] }) {
  return (
    <thead>
      <tr>
        {names.map((name, index) => (
          <th key={name} scope="col" className={index === 0 ? undefined : 'text-right'}>
            {name}
          </th>
        ))}
      </tr>
    </thead>
  );
}

function EveryEntry({
  rows,
  periods,
  days,
  direction,
  today,
  daysNote,
  onClose,
}: {
  rows: LedgerRow[];
  periods: Line[];
  days: LedgerDay[];
  direction: LoanDirection;
  today: string;
  /** Said over the days, where a run of 0.00 would be read as a mistake. */
  daysNote: ReactNode;
  onClose: () => void;
}) {
  const [grouping, setGrouping] = useState<Grouping>('entry');
  const byDay = grouping === 'day';
  const count = { entry: rows, day: days, month: periods }[grouping].length;
  const pageCount = Math.max(1, Math.ceil(count / PAGE_SIZE));
  // Oldest first, opened at the end: what happened lately is what somebody came to read.
  const [page, setPage] = useState(pageCount);
  const current = Math.min(page, pageCount);

  // Counted back from the end, so the page it opens on is a full one and the short page is the oldest.
  const end = count - (pageCount - current) * PAGE_SIZE;
  const onPage = <T,>(all: readonly T[]) => all.slice(Math.max(0, end - PAGE_SIZE), end);

  function group(next: Grouping) {
    setGrouping(next);
    setPage(Number.MAX_SAFE_INTEGER);
  }

  return (
    <RowDialog
      dialogId="loan-ledger-dialog"
      title="Every entry"
      description={
        byDay ? 'What each day of the last year cost, oldest first. Today is counted once it is over.' : 'Since the last statement, oldest first.'
      }
      maxWidthClassName="max-w-2xl"
      onClose={onClose}
    >
      <div role="group" aria-label="Group the entries" className="flex flex-wrap items-center gap-1">
        {GROUPINGS.filter(({ value }) => value !== 'day' || days.length > 0).map(({ value, label }) => (
          <button
            key={value}
            type="button"
            aria-pressed={grouping === value}
            onClick={() => group(value)}
            className={buttonClass(grouping === value ? 'secondary' : 'ghost', 'sm')}
          >
            {label}
          </button>
        ))}
      </div>
      {byDay ? daysNote : null}
      <TableWrap bare className={NARROW}>
        <Headings names={COLUMNS[grouping]} />
        <tbody>
          {grouping === 'day' ? onPage(days).map((day) => <DayRow key={day.date} day={day} direction={direction} today={today} />) : null}
          {grouping === 'month'
            ? onPage(periods).map((line, index) => <MonthRow key={`${line.date}-${index}`} line={line} direction={direction} today={today} />)
            : null}
          {grouping === 'entry'
            ? onPage(rows).map((row, index) => <EntryRow key={`${row.kind}-${row.date}-${index}`} row={row} direction={direction} today={today} />)
            : null}
        </tbody>
      </TableWrap>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted">
          {pageCount === 1 ? '' : `Page ${current} of ${pageCount}, `}
          {count} {byDay ? (count === 1 ? 'day' : 'days') : count === 1 ? 'entry' : 'entries'}
        </p>
        {/* Both stay on the page: this opens on the last one, where a missing button would look broken. */}
        {pageCount === 1 ? null : (
          <div className="flex items-center gap-2">
            <button type="button" disabled={current === 1} onClick={() => setPage(current - 1)} className={buttonClass('secondary', 'sm')}>
              Previous page
            </button>
            <button type="button" disabled={current === pageCount} onClick={() => setPage(current + 1)} className={buttonClass('secondary', 'sm')}>
              Next page
            </button>
          </div>
        )}
      </div>
      <button type="button" onClick={onClose} className={buttonClass('secondary', 'md', 'self-end')}>
        Close
      </button>
    </RowDialog>
  );
}

/** What happened, small, under the date it happened on. */
const Under = ({ children }: { children: ReactNode }) => <span className="block text-sm text-muted">{children}</span>;

function DayRow({ day, direction, today }: { day: LedgerDay; direction: LoanDirection; today: string }) {
  const words = LEDGER_ROW_WORDS[direction];
  const happened: string[] = [];
  if (day.addedCents !== null) happened.push(`Interest added ${formatCents(day.addedCents).replace('-', '−')}`);
  if (day.advanceCents !== null) happened.push(`${words.advance} ${formatCents(day.advanceCents)}`);
  if (day.paymentCents !== null) happened.push(`${words.payment} ${formatCents(day.paymentCents)}`);
  return (
    <tr>
      <td>
        {dayLabel(day.date, today)}
        {happened.length === 0 ? null : <Under>{happened.join(', ')}</Under>}
      </td>
      <AmountCell>{money(day.interestCents)}</AmountCell>
      <AmountCell>{money(day.unpostedCents)}</AmountCell>
      <AmountCell>{money(day.balanceCents)}</AmountCell>
    </tr>
  );
}

function MonthRow({ line, direction, today }: { line: Line; direction: LoanDirection; today: string }) {
  return (
    <tr>
      <td>
        {line.kind === 'accrued' ? 'So far' : dates(line, today)}
        {/* Without it the balance jumps and no column says why. */}
        {line.principalCents === null ? null : (
          <Under>
            {LEDGER_ROW_WORDS[direction].advance} {formatCents(line.principalCents)}
          </Under>
        )}
      </td>
      <AmountCell>{money(line.paymentCents)}</AmountCell>
      <AmountCell>{money(line.interestCents)}</AmountCell>
      <AmountCell>{money(line.balanceCents)}</AmountCell>
    </tr>
  );
}

function EntryRow({ row, direction, today }: { row: LedgerRow; direction: LoanDirection; today: string }) {
  const [open, setOpen] = useState(false);
  const working = workingOf(row, today);
  // A lookup on the kind, never a rewrite of the sentence the engine wrote.
  const name = LEDGER_ROW_WORDS[direction][row.kind] ?? row.description;
  const covered = row.detail?.paidToInterestCents ?? 0;
  const what = covered === 0 ? name : `${name}, ${formatCents(covered)} of it interest`;
  return (
    <>
      <tr>
        <td>
          {dayLabel(row.date, today)}
          {working === null ? (
            <Under>{what}</Under>
          ) : (
            <DisclosureButton open={open} onToggle={() => setOpen(!open)} className="text-sm">
              {what}
            </DisclosureButton>
          )}
        </td>
        <AmountCell>{signed(changeOf(row))}</AmountCell>
        <AmountCell>{money(row.balanceCents)}</AmountCell>
      </tr>
      {working === null || !open ? null : (
        <tr className="text-sm text-muted">
          <td colSpan={COLUMNS.entry.length}>{working}</td>
        </tr>
      )}
    </>
  );
}

/** What an entry did to the balance, or null for the balance it opened with. */
function changeOf(row: LedgerRow): number | null {
  if (row.kind === 'opening') return null;
  if (row.kind === 'payment') return -(row.paymentCents ?? 0);
  return row.kind === 'advance' ? row.principalCents : row.interestCents;
}

const signed = (cents: number | null) => (cents !== null && cents > 0 ? `+${money(cents)}` : money(cents));

const money = (cents: number | null) => (cents === null ? '' : formatCents(cents, { currency: false }).replace('-', '−'));

const dates = (row: Line, today: string) =>
  row.from === undefined ? dayLabel(row.date, today) : `${dayLabel(row.from, today)} to ${dayLabel(row.date, today)}`;

/** Enough to check a charge by hand, or null on a row that is not one. */
function workingOf(row: LedgerRow, today: string): string | null {
  const detail = row.detail;
  if (detail?.rateBps === undefined || detail.basis === undefined) return null;
  const on =
    detail.averageDailyBalanceCents === undefined || detail.daysCounted === undefined
      ? ''
      : ` On an average balance of ${formatCents(detail.averageDailyBalanceCents)} over ${detail.daysCounted} days.`;
  const from = detail.rateFrom === undefined ? '' : ` from ${dayLabel(detail.rateFrom, today)}`;
  return `${formatRateBps(detail.rateBps)}%${from}. ${BASIS_LABELS[detail.basis]}.${on}`;
}

/** One line per posting period with its payments folded in: the same rows added up, so the two views agree. */
function byPeriod(rows: LedgerRow[]): Line[] {
  const out: Line[] = [];
  let payments = 0;
  let principal = 0;
  let start: string | null = null;
  const folded = () => ({ paymentCents: payments === 0 ? null : payments, principalCents: principal === 0 ? null : principal });
  for (const row of rows) {
    if (row.kind === 'opening') start = row.date;
    else if (row.kind === 'payment') payments += row.paymentCents ?? 0;
    else if (row.kind === 'advance') principal += row.principalCents ?? 0;
    else if (row.kind === 'interest' || row.kind === 'adjustment') {
      out.push({ ...row, ...folded(), ...(start === null ? {} : { from: start }) });
      payments = 0;
      principal = 0;
      start = row.date;
    } else {
      out.push({ ...row, ...folded() });
    }
  }
  return out;
}
