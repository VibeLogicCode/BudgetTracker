'use client';

import { memo, useCallback, useState, type ReactNode } from 'react';
import { buttonClass } from '@/components/ui/Button';
import { ExpandIcon } from '@/components/ui/icons';
import { Notice } from '@/components/ui/Notice';
import { dayLabel } from '@/lib/dates';
import { money } from '../words';
import { PersonSelect } from './parts';
import type { ReviewLine } from './types';
import type { Said } from './use-review';
import { categoryOf, hasStore, isIncluded, type Draft } from './view';
import { plural } from './words';

const WHY = { new: 'New store', suggested: 'Seen before', none: 'No suggestion', asks: 'No suggestion' } as const;

/** Why the store is here, in a few words. */
function reason(line: ReviewLine, today: string): string {
  const why = line.byAi ? 'Suggested by local AI' : line.why === 'none' && line.categoryId !== null ? 'Seen before' : WHY[line.why];
  const count = line.rows.length;
  return [
    why,
    count === 1 ? dayLabel(line.rows[0]?.date ?? '', today) : plural(count, 'purchase'),
    line.matchedText === null ? '' : `matched “${line.matchedText}”`,
    count === 1 ? line.rows[0]?.partly : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/** From about 54rem of room, one line with a column for each answer; narrower, the answers go under the store. */
const COLUMNS =
  'grid grid-cols-[1.25rem_minmax(0,1fr)_minmax(0,1fr)] items-center gap-x-3 gap-y-1 px-3.5 @min-[54rem]:grid-cols-[1.25rem_minmax(0,1fr)_minmax(6rem,auto)_11.5rem_7.5rem_12.25rem] @min-[54rem]:px-4';

/** Stores with one answer each: look the list over, then one button takes them all. */
export function CheckList({
  lines,
  drafts,
  personIn,
  categories,
  people,
  nameOf,
  today,
  busy,
  said,
  onEdit,
  onTickAll,
  onAccept,
  onOpen,
}: {
  lines: readonly ReviewLine[];
  drafts: Readonly<Record<string, Draft>>;
  personIn: (line: ReviewLine) => number | null | 'mixed';
  categories: ReactNode;
  people: ReactNode;
  nameOf: (categoryId: number) => string;
  today: string;
  busy: boolean;
  said: Said | null;
  onEdit: (key: string, change: Draft) => void;
  onTickAll: (lines: readonly ReviewLine[], off: boolean) => void;
  onAccept: () => void;
  onOpen: (rowId: number) => void;
}) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback(
    (key: string) =>
      setOpened((before) => {
        const next = new Set(before);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    [],
  );

  const ready = lines.filter((line) => categoryOf(line, drafts[line.key]) !== null);
  const included = ready.filter((line) => isIncluded(line, drafts[line.key]));
  const count = included.reduce((sum, line) => sum + line.rows.length, 0);
  const need = lines.length - ready.length;
  const all = ready.length > 0 && included.length === ready.length;
  const idle = count === 0 || busy;

  return (
    <section aria-labelledby="review-check">
      <header className="sticky top-0 z-10 -mx-3 bg-canvas px-3 py-2.5">
        <div className="flex items-center gap-3.5">
          <div className="min-w-0 flex-1">
            <h2 id="review-check" className="text-lg font-semibold text-ink">
              Check and accept
            </h2>
            <p className="mt-0.5 text-sm text-muted">
              {plural(
                lines.reduce((sum, line) => sum + line.rows.length, 0),
                'purchase',
              )}{' '}
              from {plural(lines.length, 'store')}. Change what looks wrong, then accept the rest together.
              {need > 0 ? ` ${need} still ${need === 1 ? 'needs' : 'need'} a category.` : ''}
            </p>
          </div>
          <button
            type="button"
            aria-disabled={idle || undefined}
            onClick={() => {
              if (!idle) onAccept();
            }}
            className={buttonClass('primary', 'md', 'shrink-0 aria-disabled:cursor-default aria-disabled:opacity-45')}
          >
            {busy ? 'Filing…' : count > 0 ? `Accept ${count.toLocaleString('en-CA')}` : 'Accept'}
          </button>
        </div>
        <SaidHere said={said} />
      </header>

      <div className="@container">
        <div data-block="" className="overflow-hidden rounded-lg bg-block">
          <div className={`min-h-11 bg-block-bar text-xs text-muted @min-[54rem]:min-h-9 ${COLUMNS}`}>
            <Tick
              label="Include all"
              checked={all}
              some={included.length > 0 && !all}
              disabled={ready.length === 0}
              onChange={() => onTickAll(ready, all)}
            />
            {/* The rows name their own controls; these words are for the eye. */}
            <span aria-hidden="true">Store</span>
            <span aria-hidden="true" className="hidden text-right @min-[54rem]:block">
              Amount
            </span>
            <span aria-hidden="true" className="hidden pl-2.5 @min-[54rem]:block">
              Category
            </span>
            <span aria-hidden="true" className="hidden pl-2.5 @min-[54rem]:block">
              Person
            </span>
            <span aria-hidden="true" className="hidden pl-2.5 @min-[54rem]:block">
              Next time
            </span>
          </div>
          <ul>
            {lines.map((line) => {
              const categoryId = categoryOf(line, drafts[line.key]);
              return (
                <CheckRow
                  key={line.key}
                  line={line}
                  draft={drafts[line.key]}
                  person={personIn(line)}
                  categoryName={categoryId === null ? null : nameOf(categoryId)}
                  open={opened.has(line.key)}
                  categories={categories}
                  people={people}
                  today={today}
                  onEdit={onEdit}
                  onToggle={toggle}
                  onOpen={onOpen}
                />
              );
            })}
          </ul>
        </div>
      </div>
    </section>
  );
}

/** A refusal is read out at once. What was skipped is in the note that says what was filed, so here it only stays in view. */
export function SaidHere({ said }: { said: Said | null }) {
  if (said === null) return null;
  if (said.tone === 'info') return <p className="mt-2 text-sm font-medium text-ink">{said.text}</p>;
  return (
    <Notice tone="error" className="mt-2">
      <p>{said.text}</p>
    </Notice>
  );
}

function Tick({
  label,
  checked,
  some = false,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  some?: boolean;
  disabled: boolean;
  onChange: () => void;
}) {
  return (
    // The label is the thumb's 44 pixels; the box itself stays small.
    <label className="-m-3.5 grid place-items-center p-3.5">
      <input
        type="checkbox"
        aria-label={label}
        ref={(box) => {
          if (box !== null) box.indeterminate = some;
        }}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="size-4.25 accent-accent"
      />
    </label>
  );
}

const CheckRow = memo(function CheckRow({
  line,
  draft,
  person,
  categoryName,
  open,
  categories,
  people,
  today,
  onEdit,
  onToggle,
  onOpen,
}: {
  line: ReviewLine;
  draft: Draft | undefined;
  person: number | null | 'mixed';
  categoryName: string | null;
  open: boolean;
  categories: ReactNode;
  people: ReactNode;
  today: string;
  onEdit: (key: string, change: Draft) => void;
  onToggle: (key: string) => void;
  onOpen: (rowId: number) => void;
}) {
  const { key, name } = line;
  const categoryId = categoryOf(line, draft);
  const included = isIncluded(line, draft);
  const faded = categoryId !== null && !included ? 'opacity-50' : '';
  return (
    <li className={`border-t border-block-line py-2 first:border-t-0 @min-[54rem]:min-h-13.5 @min-[54rem]:py-1.5 ${COLUMNS}`}>
      <Tick label={`Include ${name}`} checked={included} disabled={categoryId === null} onChange={() => onEdit(key, { off: included })} />
      <button
        type="button"
        aria-expanded={open}
        data-focus={`store:${key}`}
        onClick={() => onToggle(key)}
        className={`group/store col-start-2 col-end-4 row-start-1 flex min-h-11 min-w-0 items-center gap-1.5 pr-28 text-left sm:min-h-0 @min-[54rem]:col-end-3 @min-[54rem]:pr-0 ${faded}`}
      >
        <ExpandIcon aria-hidden="true" className={`size-4.5 shrink-0 text-muted transition-transform ${open ? 'rotate-90' : ''}`} />
        <span className="min-w-0">
          <span className="line-clamp-2 font-semibold wrap-anywhere text-ink underline-offset-3 group-hover/store:underline">{name}</span>
          <span className="block text-xs text-muted">{reason(line, today)}</span>
        </span>
      </button>
      <span className={`col-start-3 row-start-1 text-right font-semibold whitespace-nowrap tabnum ${faded}`}>{money(line.totalCents)}</span>
      <span className={`col-start-2 -ml-2.5 min-w-0 @min-[54rem]:col-start-4 @min-[54rem]:ml-0 ${faded}`}>
        <select
          aria-label={`Category for ${name}`}
          value={categoryId ?? ''}
          onChange={(event) => onEdit(key, { categoryId: Number(event.target.value), off: false })}
          className={`field-control field-control--sm w-full ${categoryId === null ? 'field-control--need' : 'field-control--quiet'}`}
        >
          {categoryId === null ? (
            <option value="" disabled>
              Choose category
            </option>
          ) : null}
          {categories}
        </select>
      </span>
      <span className={`min-w-0 ${faded}`}>
        <PersonSelect
          label={`Person for ${name}`}
          value={person}
          choices={people}
          onPick={(personId) => onEdit(key, { personId })}
        />
      </span>
      {hasStore(key) ? (
        <span className={`col-start-2 col-end-4 -ml-2.5 min-w-0 @min-[54rem]:col-start-auto @min-[54rem]:col-end-auto @min-[54rem]:ml-0 ${open ? '' : 'max-sm:hidden'} ${faded}`}>
          <select
            aria-label={`Next time for ${name}`}
            value={draft?.nextTime ?? 'file'}
            onChange={(event) => onEdit(key, { nextTime: event.target.value === 'ask' ? 'ask' : 'file' })}
            className="field-control field-control--sm field-control--quiet w-full"
          >
            <option value="file">{categoryName === null ? 'File the same' : `File as ${categoryName}`}</option>
            <option value="ask">Ask me</option>
          </select>
        </span>
      ) : null}
      {open ? (
        // Even columns, one on a phone. A date from another year may need a second line for its figure.
        <ul className="col-start-2 -col-end-1 mt-0.5 mb-2 grid grid-cols-1 gap-x-4 gap-y-0.5 rounded-md bg-canvas px-3 py-2 sm:grid-cols-[repeat(auto-fill,minmax(12.5rem,1fr))] sm:gap-x-8">
          {line.rows.map((row) => (
            <li key={row.id}>
              <button
                type="button"
                onClick={() => onOpen(row.id)}
                className="group/purchase flex min-h-11 w-full flex-wrap content-center items-baseline gap-x-3 text-left text-sm text-muted sm:min-h-7"
              >
                <span className="tabnum">{dayLabel(row.date, today)}</span>{' '}
                {row.partly === undefined ? null : <span className="text-xs">{row.partly}</span>}{' '}
                <span className="ml-auto flex gap-x-3 font-medium whitespace-nowrap">
                  <span className="text-ink tabnum">{money(row.amountCents)}</span>{' '}
                  <span className="text-accent-text underline-offset-3 group-hover/purchase:underline">Edit</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
});
