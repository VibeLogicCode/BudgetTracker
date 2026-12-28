'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { Answers } from '@/components/ui/Answers';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureSummary } from '@/components/ui/Disclosure';
import { Field, inputClass, labelClass, selectClass, textareaClass } from '@/components/ui/form';
import { TableWrap } from '@/components/ui/Table';
import { DATE_FORMATS, dayLabel } from '@/lib/dates';
import { dateQuestion, exampleRow, readable, settleChange, signQuestion, stillMissing } from '@/lib/import/column-questions';
import {
  COLUMN_ROLES,
  completeMapping,
  lastColumn,
  MAX_DESC_COLS,
  MAX_LINES_ABOVE,
  MAX_SKIP_RULE_CHARS,
  MAX_SKIP_RULES,
  roleOf,
  withRole,
  type ColumnDraft,
  type ColumnRole,
} from '@/lib/import/columns';
import type { EncodingChoice } from '@/lib/import/mapping';
import { linesAbove } from '@/lib/import/read-rows';
import { formatCents } from '@/lib/money';

/** Transactions shown under the choosers: enough to recognise the file. */
const LINES_SHOWN = 6;
const MONEY: readonly ColumnRole[] = ['amount', 'out', 'in', 'balance'];

/** `First purchase: BLUE DOOR CAFE, −$12.40, Dec 28`: one line that is wrong when the columns are. */
export function exampleLine(row: { amountCents: number; rawDescription: string; date: string }, today: string): string {
  const what = row.amountCents < 0 ? 'First purchase' : 'First money in';
  return `${what}: ${row.rawDescription}, ${formatCents(row.amountCents).replace('-', '−')}, ${dayLabel(row.date, today)}`;
}

/** Dec 28, 2026 as each date format writes it. The 28th can only be a day. */
function writtenAs(format: string): string {
  return format
    .replace('HH:mm', '14:30')
    .replace('MMM', 'Dec')
    .replace('YYYY', '2026')
    .replace('YY', '26')
    .replace('MM', '12')
    .replace('DD', '28');
}

const TEXT_ENCODINGS: { value: EncodingChoice; label: string }[] = [
  { value: 'auto', label: 'Work it out from the file' },
  { value: 'utf-8', label: 'UTF-8' },
  { value: 'windows-1252', label: 'Windows (older files)' },
];

/**
 * A bank's columns, chosen on a picture of its file: the first lines, and over each column one word for
 * what it holds. Only what the file leaves open is asked underneath. Without a file (`rows` empty) the
 * same words stand in a list of columns.
 */
export function ColumnChooser({
  rows,
  draft,
  onChange,
  today = '',
  card = false,
  correcting = false,
  tried = false,
  more,
}: {
  rows: readonly string[][];
  draft: ColumnDraft;
  onChange: (next: ColumnDraft) => void;
  /** For the line under the table, so only needed with `rows`. */
  today?: string;
  /** A credit card, whose file may show purchases as plus. */
  card?: boolean;
  /** These columns are in use and somebody says they are wrong, so the direction of money is asked too. */
  correcting?: boolean;
  /** Somebody went on with something still missing, so that is now an error. */
  tried?: boolean;
  /** Put first under More. */
  more?: ReactNode;
}) {
  // Without a file, putting the last column to Not used must not take it away under the finger.
  const [least, setLeast] = useState(() => Math.max(lastColumn(draft) + 1, 5));
  const change = (next: ColumnDraft) => onChange(settleChange(draft, next, rows, card));

  const above = linesAbove(draft);
  const shown = rows.slice(0, above + LINES_SHOWN);
  const widest = rows.reduce((most, row) => Math.max(most, row.length), 0);
  const width = Math.max(rows.length === 0 ? least : widest, lastColumn(draft) + 1);
  const heading = above > 0 ? rows[above - 1] : undefined;
  const columns = Array.from({ length: width }, (_, column) => ({
    column,
    name: heading?.[column]?.trim() || `Column ${column + 1}`,
    role: roleOf(draft, column),
  }));

  const chooser = ({ column, role }: { column: number; role: ColumnRole }, label?: string) => (
    <select
      aria-label={label}
      value={role}
      onChange={(event) => change(withRole(draft, column, event.target.value as ColumnRole))}
      className={selectClass}
    >
      {COLUMN_ROLES.map((one) => (
        <option key={one.role} value={one.role}>
          {one.label}
        </option>
      ))}
    </select>
  );

  const whichDay = dateQuestion(draft, rows);
  const whichWay = signQuestion(draft, rows, card, correcting || rows.length === 0);
  const missing = stillMissing(draft, rows);
  const example = useMemo(() => {
    const mapping = completeMapping(draft);
    return mapping === null ? undefined : exampleRow(readable(mapping, rows));
  }, [draft, rows]);
  const line = missing ?? (example === undefined ? (rows.length === 0 ? '' : 'No line could be read with these columns.') : exampleLine(example, today));
  const alarmed = tried && missing !== null;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {rows.length === 0 ? (
        <div className="flex flex-col items-start gap-3">
          <div className="grid w-full grid-cols-2 gap-3 sm:grid-cols-4">
            {columns.map((one) => (
              <Field key={one.column} label={one.name}>
                {chooser(one)}
              </Field>
            ))}
          </div>
          <button type="button" className={buttonClass('text', 'sm')} onClick={() => setLeast(width + 1)}>
            Another column
          </button>
        </div>
      ) : (
        <TableWrap bare>
          <caption className="sr-only">The first lines of the file. Say what each column holds. The grey lines are not transactions.</caption>
          <thead>
            <tr>
              {columns.map((one) => (
                <th key={one.column} scope="col" className="min-w-36 px-1.5 first:pl-0">
                  {chooser(one, `What ${one.name} holds`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((row, at) => (
              <tr key={at} className={at < above ? 'text-subtle' : 'text-ink'}>
                {columns.map(({ column, role }) => (
                  <td
                    key={column}
                    title={row[column] ?? ''}
                    className={`max-w-56 truncate px-3 ${MONEY.includes(role) ? 'tabnum text-right' : ''} ${at >= above && role === 'none' ? 'text-muted' : ''}`}
                  >
                    {row[column] ?? ''}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </TableWrap>
      )}

      {whichDay === null ? null : (
        <Answers label={whichDay.ask} options={whichDay.options} value={draft.dateFormat} onPick={(dateFormat) => onChange({ ...draft, dateFormat })} />
      )}
      {whichWay === null ? null : (
        <Answers label={whichWay.ask} options={whichWay.options} value={draft.signConvention} onPick={(signConvention) => onChange({ ...draft, signConvention })} />
      )}

      <p key={alarmed ? 'missing' : 'line'} role={alarmed ? 'alert' : 'status'} className={`text-sm wrap-anywhere ${alarmed ? 'text-negative' : 'text-ink'}`}>
        {line}
      </p>

      <details className="group/disclosure">
        <DisclosureSummary className="min-h-11 sm:min-h-0">More</DisclosureSummary>
        <div className="flex flex-col gap-4 pt-3">
          {more}
          {draft.descCols.length === 0 ? null : (
            <fieldset className="flex flex-col gap-1.5">
              <legend className={`${labelClass} mb-1.5`}>The store’s name goes on in</legend>
              <div className="flex flex-wrap gap-x-5">
                {columns
                  .filter(({ column, role }) => column !== draft.descCols[0] && (role === 'none' || role === 'store'))
                  .map(({ column, name, role }) => (
                    <label key={column} className="flex min-h-11 items-center gap-2 text-sm text-ink sm:min-h-8">
                      <input
                        type="checkbox"
                        checked={role === 'store'}
                        disabled={role !== 'store' && draft.descCols.length >= MAX_DESC_COLS}
                        onChange={(event) =>
                          onChange({ ...draft, descCols: event.target.checked ? [...draft.descCols, column] : draft.descCols.filter((one) => one !== column) })
                        }
                        className="accent-accent"
                      />
                      {name}
                    </label>
                  ))}
              </div>
            </fieldset>
          )}
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="How the dates are written">
              <select value={draft.dateFormat ?? ''} onChange={(event) => onChange({ ...draft, dateFormat: event.target.value })} className={selectClass}>
                {draft.dateFormat === null ? <option value="">Not said yet</option> : null}
                {DATE_FORMATS.map((format) => (
                  <option key={format} value={format}>
                    {writtenAs(format)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Lines above the first transaction">
              <input
                type="number"
                inputMode="numeric"
                min={0}
                max={MAX_LINES_ABOVE}
                value={above}
                onChange={(event) => {
                  const lines = Math.min(MAX_LINES_ABOVE, Math.max(0, Math.trunc(Number(event.target.value) || 0)));
                  change({ ...draft, hasHeader: lines > 0, headerRows: lines });
                }}
                className={inputClass}
              />
            </Field>
            <Field label="Text encoding">
              <select value={draft.encoding} onChange={(event) => onChange({ ...draft, encoding: event.target.value as EncodingChoice })} className={selectClass}>
                {TEXT_ENCODINGS.map(({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <SkipLines draft={draft} onChange={onChange} />
        </div>
      </details>
    </div>
  );
}

function phrasesIn(text: string): string[] {
  return text
    .split('\n')
    .map((phrase) => phrase.trim().slice(0, MAX_SKIP_RULE_CHARS))
    .filter((phrase) => phrase !== '')
    .slice(0, MAX_SKIP_RULES);
}

function SkipLines({ draft, onChange }: { draft: ColumnDraft; onChange: (next: ColumnDraft) => void }) {
  const saved = (draft.skipRules?.containsAny ?? []).join('\n');
  // What is typed keeps its empty last line. A format chosen meanwhile brings its own phrases.
  const [text, setText] = useState(saved);
  return (
    <Field label="Leave out lines that contain" hint="One word or phrase on each line, such as Opening balance.">
      <textarea
        rows={2}
        value={phrasesIn(text).join('\n') === saved ? text : saved}
        onChange={(event) => {
          setText(event.target.value);
          const phrases = phrasesIn(event.target.value);
          onChange({ ...draft, skipRules: phrases.length === 0 ? null : { containsAny: phrases } });
        }}
        className={textareaClass}
      />
    </Field>
  );
}
