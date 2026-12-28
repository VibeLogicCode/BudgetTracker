'use client';

import { useActionState, useEffect, useRef, useState } from 'react';
import { FileDrop } from '@/components/FileDrop';
import { FormError } from '@/components/FormError';
import { SubmitButton } from '@/components/SubmitButton';
import { buttonClass } from '@/components/ui/Button';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { Notice } from '@/components/ui/Notice';
import { dayLabel, isIsoDate } from '@/lib/dates';
import type { LoanInterest } from '@/lib/loans';
import { centsToInput, formatCents } from '@/lib/money';
import type { LoanDirection } from '@/lib/warranty/constants';
// Relative: tests/ops/client-bundle.test.ts follows a '@/' value import into the database.
import { reconcileLoanAction, type WarrantyActionState } from '../item-actions';

/** What still fits beside the figures: the server takes 1 MB for the whole form. */
const MAX_KEPT_BYTES = 1_000_000;

type Figures = { asOfDate: string; balance: string; interest: string };
type Columns = { date: string; balance: string; interest: string };

/**
 * Correct a loan from its statement. The figure typed here becomes the new starting point, and how
 * far the estimate was out is kept with it. A file only fills the fields in: a person still presses
 * the button.
 */
export function UpdateBalanceForm({
  itemId,
  direction,
  interest,
  today,
  onSaved,
  onClose,
}: {
  itemId: number;
  direction: LoanDirection;
  /** What the app believes now, so a mistyped figure shows as an implausible difference. */
  interest: LoanInterest | null;
  today: string;
  onSaved?: (message: string) => void;
  onClose?: () => void;
}) {
  const [figures, setFigures] = useState<Figures>({ asOfDate: today, balance: '', interest: '' });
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
  const [state, action] = useActionState(async (prev: WarrantyActionState, formData: FormData) => {
    formData.delete('statementFile');
    if (isPdf && keep && !tooLarge) {
      formData.set('keepStatement', 'on');
      formData.set('statement', file);
    }
    return reconcileLoanAction(prev, formData);
  }, {} as WarrantyActionState);

  const told = useRef<WarrantyActionState | null>(null);
  useEffect(() => {
    if (state.message === undefined || told.current === state) return;
    told.current = state;
    onSaved?.(state.message);
  }, [state, onSaved]);

  const edit = (change: Partial<Figures>) => setFigures((now) => ({ ...now, ...change }));

  /** Puts what the reader found in its field, and empties a field only the last file had filled. */
  function apply(found: Partial<Figures>): void {
    const before = read.current;
    read.current = found;
    setFigures((now) => {
      const field = (key: keyof Figures, blank: string) => found[key] ?? (now[key] === before[key] ? blank : now[key]);
      return { asOfDate: field('asOfDate', today), balance: field('balance', ''), interest: field('interest', '') };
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
        body.set('columnInterest', columns.interest);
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
    if (found.interest != null) next.interest = centsToInput(found.interest.valueCents);
    apply(next);
    setAnswer(found);
    setReading(false);
    const names = [next.balance && 'the balance', next.asOfDate && 'the date', next.interest && 'the interest'].filter(Boolean);
    setFilled(names.length === 0 ? null : `Filled in ${names.join(', ')}.`);
    // A spreadsheet with unknown columns answers with the question and the reason together.
    if (found.error !== undefined) setReadError(found.error);
    else if (found.balance == null) setReadError('No balance was found in that statement. Type it from the page.');
  }

  /*
    The estimate for the statement's own date, not for today: a statement is often weeks old, and on
    a mortgage that gap is real money. Debounced, because the date field changes on every keystroke.
  */
  const [estimate, setEstimate] = useState<{ cents: number | null; on: string }>({ cents: interest?.owingCents ?? null, on: today });
  const { asOfDate } = figures;
  useEffect(() => {
    if (!isIsoDate(asOfDate) || asOfDate > today) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const response = await fetch(`/api/loans/${itemId}/estimate?asOf=${asOfDate}`);
          if (!response.ok || cancelled) return;
          const body = (await response.json()) as { owingCents: number | null };
          if (!cancelled) setEstimate({ cents: body.owingCents, on: asOfDate });
        } catch {
          // Only a comparison: the last estimate stays, with its own date beside it.
        }
      })();
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [asOfDate, itemId, today]);

  const typed = parseLoose(figures.balance);
  const difference = typed === null || estimate.cents === null ? null : typed - estimate.cents;
  const usedColumns = filled !== null ? answer?.csv?.mapping : undefined;
  const readFrom = filled === null || file === null ? null : (answer?.prefilledFrom ?? (looksLikeCsv(file) ? 'csv' : 'pdf'));

  return (
    <form action={action} className="flex flex-col gap-4">
      <input type="hidden" name="itemId" value={itemId} />
      {readFrom === null ? null : <input type="hidden" name="prefilledFrom" value={readFrom} />}
      {/* Remembered for this loan once saved, so the same lender's file is not asked about again. */}
      {usedColumns?.date && usedColumns.balance ? (
        <>
          <input type="hidden" name="columnDate" value={usedColumns.date} />
          <input type="hidden" name="columnBalance" value={usedColumns.balance} />
          <input type="hidden" name="columnInterest" value={usedColumns.interest ?? ''} />
        </>
      ) : null}

      <div className="flex flex-col gap-2">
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

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={direction === 'lent' ? 'Balance you both agree on' : 'Balance on the statement'} htmlFor="statement-balance">
          <input
            id="statement-balance"
            name="statementBalance"
            inputMode="decimal"
            required
            value={figures.balance}
            onChange={(event) => edit({ balance: event.target.value })}
            className={inputClass}
          />
        </Field>
        <Field label="Statement date" htmlFor="statement-date" hint="The date printed on it, not today’s.">
          <input
            id="statement-date"
            name="asOfDate"
            type="date"
            required
            max={today}
            value={figures.asOfDate}
            onChange={(event) => edit({ asOfDate: event.target.value })}
            className={inputClass}
          />
        </Field>
        <Field label={direction === 'lent' ? 'Interest they paid you (optional)' : 'Interest charged (optional)'} htmlFor="statement-interest">
          <input
            id="statement-interest"
            name="statedInterest"
            inputMode="decimal"
            value={figures.interest}
            onChange={(event) => edit({ interest: event.target.value })}
            className={inputClass}
          />
        </Field>
        <Field label="Note (optional)" htmlFor="statement-note">
          <input id="statement-note" name="note" maxLength={500} className={inputClass} />
        </Field>
      </div>

      {difference === null || typed === null ? null : (
        // Half a percent, and at least $10: a month's interest on a mortgage is ordinary drift.
        <Notice tone={Math.abs(difference) > Math.max(10_00, Math.round(typed * 0.005)) ? 'warning' : 'info'}>
          The estimate for {dayLabel(estimate.on, today)} was {formatCents(estimate.cents ?? 0)}.{' '}
          {difference === 0 ? 'The statement says the same.' : `The statement says ${formatCents(Math.abs(difference))} ${difference > 0 ? 'more' : 'less'}.`}
        </Notice>
      )}

      <FormError message={state.error} />

      <div className="flex flex-wrap gap-2">
        <SubmitButton disabled={reading}>Update</SubmitButton>
        {onClose === undefined ? null : (
          <button type="button" onClick={onClose} className={buttonClass('secondary')}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

const UNREADABLE = 'That statement could not be read. Type the figures instead.';

function looksLikeCsv(file: File): boolean {
  return file.type === 'text/csv' || /\.csv$/i.test(file.name);
}

/** A typed amount in cents, for the comparison only. The server reads the real one. */
function parseLoose(raw: string): number | null {
  const cleaned = raw.replace(/[^0-9.-]/g, '');
  const value = Number(cleaned);
  return cleaned.length === 0 || !Number.isFinite(value) ? null : Math.round(Math.abs(value) * 100);
}

interface PrefillResponse {
  prefilledFrom?: 'pdf' | 'csv';
  balance?: { valueCents: number } | null;
  statementDate?: { date: string } | null;
  interest?: { valueCents: number } | null;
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
  mapping: { date: string | null; balance: string | null; interest: string | null };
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
    interest: csv.mapping.interest ?? '',
  });

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className={buttonClass('text', 'sm', 'self-start')}>
        Wrong column?
      </button>
    );
  }

  const column = (key: keyof Columns, label: string, blank: string) => (
    <Field label={label}>
      <select value={chosen[key]} onChange={(event) => setChosen({ ...chosen, [key]: event.target.value })} className={selectClass}>
        <option value="">{blank}</option>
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
      <div className="grid gap-3 sm:grid-cols-3">
        {column('date', 'Date', 'Choose…')}
        {column('balance', 'Balance', 'Choose…')}
        {column('interest', 'Interest', 'Not in this file')}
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
