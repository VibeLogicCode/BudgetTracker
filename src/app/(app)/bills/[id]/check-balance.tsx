'use client';

import { useState, useRef } from 'react';
import { FileDrop } from '@/components/FileDrop';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureSummary } from '@/components/ui/Disclosure';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { Notice } from '@/components/ui/Notice';
import { FormDialog, type SaidAction } from '@/components/ui/Said';
import { dayLabel, isIsoDate } from '@/lib/dates';
import type { LoanAnchor } from '@/lib/loans';
import { centsToInput, formatCents, parseAmountToCents } from '@/lib/money';
import { lenderKeepsFigures, type LoanDirection } from '@/lib/warranty/constants';
// Relative: tests/ops/client-bundle.test.ts follows a '@/' value import into the database.
import { checkBalanceAction } from '../loan-actions';
import { checkWords, money } from '../loan-words';
import { EffectBox } from './effect-box';
import { useLoanFigures } from './use-loan-figures';

/** What still fits beside the figures: the server takes 1 MB for the whole form. */
const MAX_KEPT_BYTES = 1_000_000;

type Figures = { asOfDate: string; balance: string };
type Columns = { date: string; balance: string };

/**
 * v2.3.0. "Check the balance": what the lender says, or what two people agree on, for one day. It goes in as
 * one line of the loan's history, and what is owed counts from it. A file only fills the fields in: a person
 * still presses the button.
 */
export function CheckBalanceDialog({
  itemId,
  direction,
  startDate,
  change,
  today,
  onClose,
}: {
  itemId: number;
  direction: LoanDirection;
  startDate: string;
  /** The balance to change. Its day stays: one for another day is another balance. */
  change?: LoanAnchor;
  today: string;
  onClose: () => void;
}) {
  const [figures, setFigures] = useState<Figures>({ asOfDate: change?.asOfDate ?? today, balance: centsToInput(change?.balanceCents) });
  const hasStatements = lenderKeepsFigures(direction);
  /** A bank adds interest once a month and shows it then. Two people settle up with it in. */
  const [holdsInterest, setHoldsInterest] = useState(change === undefined ? !hasStatements : !change.leavesOutInterest);
  /** What the last file put in each field, so the next file can clear what it does not say. */
  const read = useRef<Partial<Figures>>({});
  const [file, setFile] = useState<File | null>(null);
  const [keep, setKeep] = useState(true);
  const [answer, setAnswer] = useState<PrefillResponse | null>(null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [filled, setFilled] = useState<string | null>(null);

  const isPdf = file !== null && !looksLikeCsv(file);
  const tooLarge = isPdf && file.size > MAX_KEPT_BYTES;

  /*
    The file is added here rather than by the file field, which has no say in whether it is wanted:
    a file over the server's limit would take the figures down with it.
  */
  const save: SaidAction = async (previous, formData) => {
    formData.delete('statementFile');
    if (isPdf && keep && !tooLarge) {
      formData.set('keepStatement', 'on');
      formData.set('statement', file);
    }
    return checkBalanceAction(previous, formData);
  };

  const edit = (one: Partial<Figures>) => setFigures((now) => ({ ...now, ...one }));

  /** Puts what the reader found in its field, and empties a field only the last file had filled. */
  function apply(found: Partial<Figures>): void {
    const before = read.current;
    read.current = found;
    setFigures((now) => {
      const field = (key: keyof Figures, blank: string) => found[key] ?? (now[key] === before[key] ? blank : now[key]);
      return { asOfDate: field('asOfDate', today), balance: field('balance', '') };
    });
  }

  async function readStatement(picked: File, columns?: Columns): Promise<void> {
    setFile(picked);
    setReadError(null);
    setReading(true);
    setFilled(null);
    if (columns === undefined) setAnswer(null);
    let found: PrefillResponse;
    try {
      const body = new FormData();
      body.set('statement', picked);
      body.set('itemId', String(itemId));
      if (columns !== undefined) {
        body.set('columnDate', columns.date);
        body.set('columnBalance', columns.balance);
      }
      const response = await fetch('/api/loans/statement-prefill', { method: 'POST', body });
      found = (await response.json()) as PrefillResponse;
      if (!response.ok && found.error === undefined) found = { error: UNREADABLE };
    } catch {
      found = { error: UNREADABLE };
    }
    const next: Partial<Figures> = {};
    if (found.balance != null) next.balance = centsToInput(found.balance.valueCents);
    if (found.statementDate != null) next.asOfDate = found.statementDate.date;
    apply(next);
    setAnswer(found);
    setReading(false);
    const names = [next.balance && 'the balance', next.asOfDate && 'the date'].filter(Boolean);
    setFilled(names.length === 0 ? null : `Filled in ${names.join(' and ')}.`);
    // A spreadsheet with unknown columns answers with the question and the reason together.
    if (found.error !== undefined) setReadError(found.error);
    else if (found.balance == null) setReadError('No balance was found in that statement. Type it from the page.');
  }

  const { asOfDate } = figures;
  const query = new URLSearchParams({ asOf: asOfDate, ...(change === undefined ? {} : { change: '1' }) });
  const app = useLoanFigures(itemId, isIsoDate(asOfDate) && asOfDate <= today ? query.toString() : null);
  const typed = parseAmountToCents(figures.balance.trim());
  const building = app !== null && app.owingCents !== null ? app.accruedCents : 0;

  const usedColumns = filled !== null ? answer?.csv?.mapping : undefined;
  const readFrom = filled === null || file === null ? null : (answer?.prefilledFrom ?? (looksLikeCsv(file) ? 'csv' : 'pdf'));

  return (
    <FormDialog
      dialogId="check-balance-dialog"
      title={change === undefined ? 'Check the balance' : `Change the balance of ${dayLabel(change.asOfDate, today)}`}
      action={save}
      fields={{ itemId, ...(change === undefined ? {} : { asOfDate: change.asOfDate, change: 'on' }) }}
      submitLabel="Save balance"
      busy={reading}
      onClose={onClose}
    >
      {readFrom === null ? null : <input type="hidden" name="prefilledFrom" value={readFrom} />}
      {/* Remembered for this loan once saved, so the same lender's file is not asked about again. */}
      {usedColumns?.date && usedColumns.balance ? (
        <>
          <input type="hidden" name="columnDate" value={usedColumns.date} />
          <input type="hidden" name="columnBalance" value={usedColumns.balance} />
        </>
      ) : null}
      {holdsInterest ? null : <input type="hidden" name="leavesOutInterest" value="on" />}

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={hasStatements ? 'What the lender says you owe' : 'What they owe'} htmlFor="check-balance">
          <input
            id="check-balance"
            name="balance"
            inputMode="decimal"
            required
            value={figures.balance}
            onChange={(event) => edit({ balance: event.target.value })}
            className={inputClass}
          />
        </Field>
        {change === undefined ? (
          <Field label="On" htmlFor="check-date" hint={hasStatements ? 'Today, or the date printed on the statement.' : undefined}>
            <input
              id="check-date"
              name="asOfDate"
              type="date"
              required
              min={startDate}
              max={today}
              value={asOfDate}
              onChange={(event) => edit({ asOfDate: event.target.value })}
              className={inputClass}
            />
          </Field>
        ) : null}
      </div>
      {building === 0 ? null : (
        <label className="flex min-h-11 items-center gap-2.5 text-md text-ink sm:min-h-0">
          <input type="checkbox" checked={holdsInterest} onChange={(event) => setHoldsInterest(event.target.checked)} className="size-4 shrink-0 accent-accent" />
          This includes the {money(building)} interest so far
        </label>
      )}
      <EffectBox words={app === null ? null : checkWords({ typedCents: typed === null ? null : Math.abs(typed), figure: app, leavesOutInterest: !holdsInterest, date: app.asOf, today })} />
      <Field label="Note (optional)" htmlFor="check-note">
        <input id="check-note" name="note" maxLength={500} defaultValue={change?.note ?? ''} className={inputClass} />
      </Field>

      {!hasStatements || change !== undefined ? null : (
        <details className="group/disclosure">
          <DisclosureSummary className="min-h-11 text-md sm:min-h-0">Read it from a statement</DisclosureSummary>
          <div className="flex flex-col gap-2 pt-2">
            <FileDrop
              name="statementFile"
              accept=".pdf,application/pdf,.csv,text/csv"
              label="Choose a statement"
              disabled={reading}
              showChosenName={false}
              onFile={(picked) => void readStatement(picked)}
            />
            <p role="status" className="text-sm text-muted empty:hidden">
              {reading ? 'Reading the statement…' : filled}
            </p>
            {readError === null ? null : <Notice tone="warning">{readError}</Notice>}
            {answer?.others == null ? null : (
              <OtherFigures others={answer.others} today={today} onPickBalance={(balance) => edit({ balance })} onPickDate={(date) => edit({ asOfDate: date })} />
            )}
            {answer?.csv === undefined || file === null ? null : (
              <ColumnPicker key={`${file.name} ${answer.csv.confident}`} csv={answer.csv} onChoose={(columns) => void readStatement(file, columns)} />
            )}
            {!isPdf || reading ? null : tooLarge ? (
              <p className="text-sm text-muted">{file.name} is too large to keep from here. Add it under Documents instead.</p>
            ) : (
              <label className="flex min-h-11 items-center gap-2 text-sm text-ink sm:min-h-0">
                <input type="checkbox" checked={keep} onChange={(event) => setKeep(event.target.checked)} className="size-4 shrink-0 accent-accent" />
                <span className="min-w-0 break-words">Keep this statement with the loan ({file.name})</span>
              </label>
            )}
          </div>
        </details>
      )}
    </FormDialog>
  );
}

const UNREADABLE = 'That statement could not be read. Type the figures instead.';

function looksLikeCsv(file: File): boolean {
  return file.type === 'text/csv' || /\.csv$/i.test(file.name);
}

interface PrefillResponse {
  prefilledFrom?: 'pdf' | 'csv';
  balance?: { valueCents: number } | null;
  statementDate?: { date: string } | null;
  others?: Others | null;
  csv?: CsvShape;
  error?: string;
}

interface Others {
  balance: { valueCents: number; snippet: string }[];
  statementDate: { date: string; snippet: string }[];
}

interface CsvShape {
  headers: string[];
  mapping: { date: string | null; balance: string | null };
  confident: boolean;
  preview: string[][];
}

const CHIP = 'flex min-h-11 max-w-56 flex-col items-start justify-center rounded-md bg-surface-2 px-2.5 py-1.5 text-left text-sm text-ink hover:bg-surface-3';

/** The other figures in the file with the words around them: "Minimum payment" shows why not to pick one. */
function OtherFigures({
  others,
  today,
  onPickBalance,
  onPickDate,
}: {
  others: Others;
  today: string;
  onPickBalance: (value: string) => void;
  onPickDate: (value: string) => void;
}) {
  if (others.balance.length + others.statementDate.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-sm text-muted">Wrong figure? Pick another from the statement.</p>
      <div className="flex flex-wrap gap-2">
        {others.balance.slice(0, 5).map((found, index) => (
          <button key={`balance-${index}`} type="button" onClick={() => onPickBalance(centsToInput(found.valueCents))} title={found.snippet} className={CHIP}>
            <span className="tabnum">{formatCents(found.valueCents)}</span>
            {/* Text from an arbitrary file: a text node, never markup (MUST-13.3). */}
            <span className="max-w-full truncate text-xs text-muted">{found.snippet}</span>
          </button>
        ))}
        {others.statementDate.slice(0, 3).map((found, index) => (
          <button key={`date-${index}`} type="button" onClick={() => onPickDate(found.date)} title={found.snippet} className={CHIP}>
            <span className="tabnum">{dayLabel(found.date, today)}</span>
            <span className="max-w-full truncate text-xs text-muted">{found.snippet}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** Which column is which, asked when the reader is unsure and offered when it may have been wrong. */
function ColumnPicker({ csv, onChoose }: { csv: CsvShape; onChoose: (columns: Columns) => void }) {
  const [open, setOpen] = useState(!csv.confident);
  const [chosen, setChosen] = useState<Columns>({
    date: csv.mapping.date ?? '',
    balance: csv.mapping.balance ?? '',
  });

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className={buttonClass('text', 'sm', 'self-start')}>
        Wrong column?
      </button>
    );
  }

  const column = (key: keyof Columns, label: string) => (
    <Field label={label}>
      <select value={chosen[key]} onChange={(event) => setChosen({ ...chosen, [key]: event.target.value })} className={selectClass}>
        <option value="">Choose…</option>
        {csv.headers.map((heading) => (
          <option key={heading} value={heading}>
            {heading}
          </option>
        ))}
      </select>
    </Field>
  );

  return (
    <div className="flex flex-col gap-3 rounded-lg bg-surface-2 p-3.5">
      <p className="text-sm font-semibold text-ink">Which column is which?</p>
      <div className="grid gap-3 sm:grid-cols-2">
        {column('date', 'Date')}
        {column('balance', 'Balance')}
      </div>
      {csv.preview.length === 0 ? null : (
        <div className="overflow-x-auto">
          <table className="text-xs text-muted">
            <tbody>
              {csv.preview.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, cellIndex) => (
                    <td key={cellIndex} className="max-w-40 truncate py-0.5 pr-4">
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <button
        type="button"
        disabled={chosen.date === '' || chosen.balance === ''}
        onClick={() => onChoose(chosen)}
        className={buttonClass('secondary', 'sm', 'min-h-11 self-start sm:min-h-0')}
      >
        Read it again with these columns
      </button>
    </div>
  );
}
