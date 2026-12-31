'use client';

import { Fragment, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Answers } from '@/components/ui/Answers';
import { buttonClass } from '@/components/ui/Button';
import { DialogButton } from '@/components/ui/DialogButton';
import { ExpandIcon } from '@/components/ui/icons';
import { ActionButton, useSay } from '@/components/ui/Said';
import { AmountCell, TableWrap } from '@/components/ui/Table';
import { dayLabel } from '@/lib/dates';
import type { ItemLedgerRow, LoanAnchor } from '@/lib/loans';
import { LEDGER_ROW_WORDS } from '@/lib/loans/basis-labels';
import type { LedgerDay, LedgerMonth } from '@/lib/loans/ledger';
import type { LoanLine } from '@/lib/loans/lines';
import { formatCents } from '@/lib/money';
import { transactionsHref } from '@/lib/transaction-links';
import type { LoanDirection } from '@/lib/warranty/constants';
import { unlinkLedgerTransactionAction } from '../item-actions';
import { placeLoanPaymentAction, recordLoanPaymentAction, deleteBalanceAction, deleteLoanPaymentAction, restoreBalanceAction } from '../loan-actions';
import { lineNote, lineTitle, lineWorking, money, periodLabel, signedMoney } from '../loan-words';

type View = 'entry' | 'month' | 'day';
const VIEWS: readonly { value: View; label: string }[] = [
  { value: 'entry', label: 'Every entry' },
  { value: 'month', label: 'By month' },
  { value: 'day', label: 'By day' },
];
/** Enough to see lately at a glance. A mortgage has hundreds. */
const FIRST_SHOWN: Record<View, number> = { entry: 12, month: 12, day: 31 };
const MORE = 60;

export interface HistoryLoan {
  itemId: number;
  name: string;
  direction: LoanDirection;
  /** The day of the oldest balance, which holds everything from before it. */
  firstBalanceOn: string | null;
  /** This person may type a balance in, change one or take one out. */
  mayCheck: boolean;
  /** There is another balance to count from when one is taken out. */
  hasMoreBalances: boolean;
  today: string;
}

export interface HistoryDialogs {
  changePayment: (row: ItemLedgerRow, close: () => void) => ReactNode;
  changeBalance: (balance: LoanAnchor, close: () => void) => ReactNode;
}

/**
 * v2.3.0. Everything that happened on a loan, in one list, newest first: money that moved, the interest that
 * joined it and the balances somebody checked. A press on a line shows the sum behind it, or what can be done
 * about it. The same history by month and by day sits beside it.
 */
export function History({
  loan,
  lines,
  months,
  days,
  dialogs,
}: {
  loan: HistoryLoan;
  lines: readonly LoanLine[];
  /** Oldest first, as the walk gives them. Empty on a loan without a balance. */
  months: readonly LedgerMonth[];
  days: readonly LedgerDay[];
  dialogs: HistoryDialogs;
}) {
  const [view, setView] = useState<View>('entry');
  const [shown, setShown] = useState(FIRST_SHOWN.entry);
  const count = { entry: lines.length, month: months.length, day: days.length }[view];
  const views = VIEWS.filter(({ value }) => value === 'entry' || (value === 'month' ? months.length > 0 : days.length > 0));

  function show(next: View) {
    setView(next);
    setShown(FIRST_SHOWN[next]);
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {views.length === 1 ? null : (
        <div role="group" aria-label="Show the history" className="flex gap-0.5 rounded-md bg-surface-3 p-0.5 sm:self-start">
          {views.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={view === value}
              onClick={() => (view === value ? undefined : show(value))}
              className={`min-h-11 flex-1 rounded-sm px-3 text-sm sm:min-h-8 sm:flex-none sm:px-5 ${
                view === value ? 'bg-surface font-semibold text-ink shadow-flat' : 'font-medium text-muted hover:text-ink'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {view === 'entry' ? (
        <ul className="border-y border-line">
          {lines.slice(0, shown).map((line) => (
            <Line key={line.key} line={line} loan={loan} dialogs={dialogs} />
          ))}
        </ul>
      ) : view === 'month' ? (
        <Months months={newest(months, shown)} loan={loan} />
      ) : (
        <Days days={newest(days, shown)} loan={loan} />
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {count <= shown ? null : (
          <button type="button" onClick={() => setShown(shown + MORE)} className={buttonClass('secondary', 'sm')}>
            Show older
          </button>
        )}
        {months.length === 0 ? null : (
          <a href={`/api/loans/${loan.itemId}/ledger.csv`} className={buttonClass('text', 'sm', '-ml-2 max-sm:min-h-11')}>
            Download as a spreadsheet
          </a>
        )}
      </div>
    </div>
  );
}

const newest = <T,>(all: readonly T[], count: number): T[] => all.slice(-count).reverse();

const LINE = 'grid min-h-11 w-full grid-cols-[3.25rem_minmax(0,1fr)_auto] gap-x-3 py-2.5 text-left sm:grid-cols-[6rem_minmax(0,1fr)_auto]';

function Line({ line, loan, dialogs }: { line: LoanLine; loan: HistoryLoan; dialogs: HistoryDialogs }) {
  const [open, setOpen] = useState(false);
  const { payment, check } = line;
  const title = lineTitle(line, loan.direction);
  const note = lineNote(line, loan);
  const working = lineWorking(line);
  const mayOpen = payment !== undefined || working !== null || (check !== undefined && loan.mayCheck);
  const isQuiet = line.state === 'inside' || line.state === 'ahead';

  const body = (
    <>
      <span className="pt-0.5 text-sm text-muted tabnum">{dayLabel(line.date, loan.today)}</span>
      <span className="min-w-0">
        <span className="flex items-center gap-1 text-md text-ink">
          {title}
          {mayOpen ? <ExpandIcon aria-hidden="true" className={`size-3.5 shrink-0 text-muted transition-transform ${open ? 'rotate-90' : ''}`} /> : null}
        </span>
        {note === null ? null : <span className="block text-sm break-words text-muted">{note}</span>}
      </span>
      <span className="text-right tabnum">
        {line.changeCents === null ? (
          <b className="block text-md font-semibold text-ink">{money(line.balanceCents ?? 0)}</b>
        ) : (
          <>
            <b className={`block text-md ${isQuiet ? 'font-normal text-muted' : 'font-semibold text-ink'}`}>{signedMoney(line.changeCents)}</b>
            {line.balanceCents === null ? null : <span className="block text-sm text-muted">{money(line.balanceCents)}</span>}
          </>
        )}
      </span>
    </>
  );

  return (
    <li className="border-t border-line first:border-t-0">
      {mayOpen ? (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={`${LINE} cursor-pointer rounded-sm hover:bg-surface-2`}>
          {body}
        </button>
      ) : (
        <div className={LINE}>{body}</div>
      )}
      {open && mayOpen ? (
        <div className="flex flex-col gap-2 pb-3 pl-16 sm:pl-27">
          {working === null ? null : <p className="text-sm text-muted">{working}</p>}
          {payment === undefined ? null : <PaymentParts line={line} row={payment} loan={loan} note={note} change={dialogs.changePayment} />}
          {check === undefined || !loan.mayCheck ? null : <BalanceParts check={check} loan={loan} change={dialogs.changeBalance} />}
        </div>
      ) : null}
    </li>
  );
}

const ACTIONS = '-ml-2 flex flex-wrap items-center gap-x-2';
const ACTION = 'max-sm:min-h-11';

/** Where a payment came from, and what can be done about it: a bank's own line stays as the bank sent it. */
function PaymentParts({
  line,
  row,
  loan,
  note,
  change,
}: {
  line: LoanLine;
  row: ItemLedgerRow;
  loan: HistoryLoan;
  note: string | null;
  change: HistoryDialogs['changePayment'];
}) {
  const day = dayLabel(row.date, loan.today);
  const from = row.typed ? row.accountName : `${row.merchant}, ${row.accountName}`;
  const whole = Math.abs(row.wholeCents);
  const part = whole === Math.abs(row.amountCents) ? '' : `, part of ${money(whole)}`;
  return (
    <>
      <p className="text-sm break-words text-muted empty:hidden">{note === from + part ? null : from + part}</p>
      {row.notes === null || row.notes === '' ? null : <p className="text-sm break-words text-muted">{row.notes}</p>}
      {line.onCheckDay ? <Place row={row} loan={loan} /> : null}
      <div className={ACTIONS}>
        {row.typed ? (
          <>
            <DialogButton variant="text" size="sm" className={ACTION} ariaLabel={`Change ${day}`} dialog={(close) => change(row, close)}>
              Change
            </DialogButton>
            <ActionButton
              action={deleteLoanPaymentAction}
              fields={{ itemId: loan.itemId, txnId: row.txnId }}
              undo={({ was }) => (was === undefined ? undefined : { action: recordLoanPaymentAction, fields: was })}
              variant="text"
              className={ACTION}
              ariaLabel={`Delete ${day}`}
            >
              Delete
            </ActionButton>
          </>
        ) : (
          <ActionButton
            action={unlinkLedgerTransactionAction}
            fields={{ itemId: loan.itemId, txnId: row.txnId }}
            variant="text"
            className={ACTION}
            ariaLabel={`Unlink ${row.merchant}, ${day}`}
          >
            Unlink
          </ActionButton>
        )}
        <Link
          href={transactionsHref({ range: null, person: null }, { kind: 'transaction', transactionId: row.txnId })}
          className={buttonClass('text', 'sm', ACTION)}
        >
          Open in Transactions
        </Link>
      </div>
    </>
  );
}

/** A payment and a balance of one day: only a person knows which came first, and it changes what is owed. */
function Place({ row, loan }: { row: ItemLedgerRow; loan: HistoryLoan }) {
  const say = useSay();
  const place = (after: '0' | '1') => {
    const formData = new FormData();
    for (const [name, value] of Object.entries({ itemId: String(loan.itemId), txnId: String(row.txnId), after })) formData.set(name, value);
    void placeLoanPaymentAction({}, formData).then((result) => say(result.error ?? result.message ?? 'Saved.'));
  };
  return (
    <Answers
      label={`Was it in the balance of ${dayLabel(row.date, loan.today)}?`}
      options={[
        { value: '0', label: 'Yes, already in it' },
        { value: '1', label: 'No, it came after' },
      ]}
      value={row.afterBalance ? '1' : '0'}
      onPick={place}
    />
  );
}

function BalanceParts({ check, loan, change }: { check: LoanAnchor; loan: HistoryLoan; change: HistoryDialogs['changeBalance'] }) {
  const day = dayLabel(check.asOfDate, loan.today);
  const fields = { itemId: loan.itemId, anchorId: check.id };
  return (
    <>
      {check.note === null ? null : <p className="text-sm break-words text-muted">{check.note}</p>}
      <div className={ACTIONS}>
        <DialogButton variant="text" size="sm" className={ACTION} ariaLabel={`Change the balance of ${day}`} dialog={(close) => change(check, close)}>
          Change
        </DialogButton>
        {loan.hasMoreBalances ? (
          <ActionButton
            action={deleteBalanceAction}
            fields={fields}
            undo={() => ({ action: restoreBalanceAction, fields })}
            variant="text"
            className={ACTION}
            ariaLabel={`Delete the balance of ${day}`}
          >
            Delete
          </ActionButton>
        ) : null}
      </div>
    </>
  );
}

const NARROW = 'max-sm:[&_td]:px-1.5 max-sm:[&_th]:px-1.5';

function Table({ names, children }: { names: readonly string[]; children: ReactNode }) {
  return (
    <TableWrap bare className={NARROW}>
      <thead>
        <tr>
          {names.map((name, index) => (
            <th key={name} scope="col" className={index === 0 ? undefined : 'text-right'}>
              {name}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </TableWrap>
  );
}

const plain = (cents: number | null) => (cents === null ? '' : formatCents(cents, { currency: false }).replace('-', '−'));
const orBlank = (cents: number) => (cents === 0 ? '' : plain(cents));
/** What else happened, small, under the date: without it the balance jumps and no column says why. */
const Under = ({ what }: { what: readonly (readonly [word: string, amount: string])[] }) => (
  <span className="block text-sm text-muted">
    {what.map(([word, amount], index) => (
      <Fragment key={word}>
        {index === 0 ? null : ', '}
        {word} <span className="whitespace-nowrap">{amount}</span>
      </Fragment>
    ))}
  </span>
);

function Months({ months, loan }: { months: readonly LedgerMonth[]; loan: HistoryLoan }) {
  const words = LEDGER_ROW_WORDS[loan.direction];
  return (
    <Table names={['Month', 'Paid', 'Interest', 'Balance']}>
      {months.map((month) => (
        <tr key={`${month.from}-${month.to}`}>
          <td>
            {periodLabel(month, loan.today)}
            {month.advancedCents === 0 ? null : <Under what={[[words.advance, money(month.advancedCents)]]} />}
            {month.checkedCents === 0 ? null : <Under what={[[words.checked, signedMoney(month.checkedCents)]]} />}
          </td>
          <AmountCell>{orBlank(month.paidCents)}</AmountCell>
          <AmountCell>{orBlank(month.interestCents)}</AmountCell>
          <AmountCell>{plain(month.balanceCents)}</AmountCell>
        </tr>
      ))}
    </Table>
  );
}

function Days({ days, loan }: { days: readonly LedgerDay[]; loan: HistoryLoan }) {
  const words = LEDGER_ROW_WORDS[loan.direction];
  return (
    <>
      <p className="text-sm text-muted">The interest of each day. Today counts once it is over. “So far” is what has built up and is not added yet.</p>
      <Table names={['Date', 'Interest', 'So far', 'Balance']}>
        {days.map((day) => {
          const happened: [string, string][] = [];
          if (day.addedCents !== null) happened.push([words.interest, money(day.addedCents)]);
          if (day.advanceCents !== null) happened.push([words.advance, money(day.advanceCents)]);
          if (day.paymentCents !== null) happened.push([words.payment, money(day.paymentCents)]);
          if (day.checkedCents !== null) happened.push([words.checked, signedMoney(day.checkedCents)]);
          return (
            <tr key={day.date}>
              <td>
                {day.date === loan.today ? 'Today' : dayLabel(day.date, loan.today)}
                {happened.length === 0 ? null : <Under what={happened} />}
              </td>
              <AmountCell>{plain(day.interestCents)}</AmountCell>
              <AmountCell>{plain(day.unpostedCents)}</AmountCell>
              <AmountCell>{plain(day.balanceCents)}</AmountCell>
            </tr>
          );
        })}
      </Table>
    </>
  );
}
