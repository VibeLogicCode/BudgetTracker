'use client';

import { useState, type ReactNode } from 'react';
import { Block, BlockRow } from '@/components/ui/Block';
import { buttonClass } from '@/components/ui/Button';
import { dayLabel } from '@/lib/dates';
import { money } from '../words';
import { SaidHere } from './check-list';
import { FiledAs, PersonSelect, PickOnce } from './parts';
import type { Review } from './use-review';
import type { AskLine, AskRow } from './view';
import { plural, which } from './words';

/** As many rows as a person works through before asking for more; a store can have hundreds. */
const SHOWN = 25;

/** Date, person, Edit and amount on one line with the answer under them; from 54rem of room, all of it on one. */
const ROW =
  'grid grid-cols-[minmax(0,auto)_minmax(4.75rem,1fr)_auto_minmax(4.25rem,auto)] items-center gap-x-2 gap-y-1 @min-[54rem]:min-h-13 @min-[54rem]:grid-cols-[3.875rem_7.5rem_minmax(0,1fr)_auto_minmax(6rem,auto)] @min-[54rem]:gap-x-3.5';

/** One store that asks, one raised block: its purchases are rows in it and stay in place once filed. */
export function AskBlock({
  line,
  review,
  categories,
  people,
  nameOf,
  today,
  onOpen,
}: {
  line: AskLine;
  review: Review;
  categories: ReactNode;
  people: ReactNode;
  nameOf: (categoryId: number) => string;
  today: string;
  onOpen: (rowId: number) => void;
}) {
  const [shown, setShown] = useState(SHOWN);
  const { rows, waiting } = line;
  const done = rows.length - waiting.length;
  const sub =
    done === 0
      ? plural(rows.length, 'purchase')
      : waiting.length > 0
        ? `${done} of ${rows.length} filed`
        : rows.length === 1
          ? 'Filed'
          : `All ${rows.length} filed`;
  const remembered = line.nextTime === 'ask' || line.usual.includes(line.nextTime) ? line.usual : [line.nextTime, ...line.usual];
  const filing = waiting.some((row) => review.busy.has(`row:${row.id}`));

  return (
    <Block title={line.name} sub={sub} total={money(line.totalCents)} foldable>
      {review.said?.place === `ask:${line.key}` ? (
        <div className="px-3.5 pb-2 sm:px-4 sm:pl-10">
          <SaidHere said={review.said} />
        </div>
      ) : null}
      {rows.slice(0, shown).map((one) => (
        <BlockRow key={one.row.id} indent className={ROW}>
          <Purchase one={one} line={line} review={review} categories={categories} people={people} nameOf={nameOf} today={today} onOpen={onOpen} />
        </BlockRow>
      ))}
      {rows.length > shown ? (
        <BlockRow indent>
          <button type="button" onClick={() => setShown(shown + SHOWN)} className={buttonClass('text', 'sm', '-ml-2')}>
            Show {Math.min(SHOWN, rows.length - shown)} more
          </button>
        </BlockRow>
      ) : null}
      <BlockRow indent className="flex flex-wrap items-center gap-2">
        {waiting.length > 1 ? (
          <PickOnce
            label={`File all from ${line.name}`}
            placeholder={`File all ${waiting.length} as…`}
            busy={filing}
            onPick={(categoryId) => void review.fileAsked(line, waiting, categoryId)}
            className="w-auto max-sm:min-w-0 max-sm:flex-1 max-sm:basis-0"
          >
            {categories}
          </PickOnce>
        ) : null}
        <select
          aria-label={`Next time for ${line.name}`}
          value={line.nextTime}
          onChange={(event) => void review.setAskNext(line, event.target.value === 'ask' ? 'ask' : Number(event.target.value))}
          // Alone on its line, its words start where the dates above it do.
          className={`field-control field-control--sm field-control--quiet w-auto max-sm:min-w-0 max-sm:flex-1 max-sm:basis-0 ${waiting.length > 1 ? '' : '-ml-2.5'}`}
        >
          <option value="ask">Next time: ask me</option>
          {remembered.map((categoryId) => (
            <option key={categoryId} value={categoryId}>
              Next time: {nameOf(categoryId)}
            </option>
          ))}
        </select>
        {waiting.length === 0 ? (
          <button type="button" onClick={() => review.clearAsk(line.key)} className={buttonClass('text', 'sm', 'ml-auto')}>
            Clear
          </button>
        ) : null}
      </BlockRow>
    </Block>
  );
}

function Purchase({
  one: { row, filed },
  line,
  review,
  categories,
  people,
  nameOf,
  today,
  onOpen,
}: {
  one: AskRow;
  line: AskLine;
  review: Review;
  categories: ReactNode;
  people: ReactNode;
  nameOf: (categoryId: number) => string;
  today: string;
  onOpen: (rowId: number) => void;
}) {
  const about = which(row, today);
  const place = `ask:${line.key}` as const;
  const busy = review.busy.has(`row:${row.id}`);
  const drafted = review.personFor(row.id);
  const together = filed?.rows.length ?? 0;
  return (
    <>
      <span className="text-sm text-muted">{dayLabel(row.date, today)}</span>
      <PersonSelect
        label={`Person for ${about}`}
        value={filed === null && drafted !== undefined ? drafted : row.personId}
        choices={people}
        onPick={(personId) =>
          filed === null ? review.setRowPerson(row.id, personId) : void review.setPerson(filed, [row], personId, place)
        }
        className="w-auto max-w-full justify-self-start @min-[54rem]:w-full"
      />
      <span className="col-start-4 row-start-1 text-right font-semibold whitespace-nowrap tabnum @min-[54rem]:col-start-5">{money(row.amountCents)}</span>
      <div className="col-span-full flex min-w-0 flex-wrap items-center gap-2 @min-[54rem]:col-span-1 @min-[54rem]:col-start-3 @min-[54rem]:row-start-1">
        {filed === null ? (
          <>
            {line.usual.map((categoryId, index) => (
              <button
                key={categoryId}
                type="button"
                aria-disabled={busy || undefined}
                aria-label={`${nameOf(categoryId)}: ${about}`}
                data-focus={index === 0 ? `row:${row.id}` : undefined}
                onClick={() => {
                  if (!busy) void review.fileAsked(line, [row], categoryId);
                }}
                className={buttonClass('secondary', 'sm', 'max-w-full truncate')}
              >
                {nameOf(categoryId)}
              </button>
            ))}
            <PickOnce
              label={`${line.usual.length > 0 ? 'Other category' : 'Category'} for ${about}`}
              placeholder={line.usual.length > 0 ? 'Other…' : 'Choose category'}
              busy={busy}
              focusName={line.usual.length === 0 ? `row:${row.id}` : undefined}
              onPick={(categoryId) => void review.fileAsked(line, [row], categoryId)}
              className="w-auto min-w-22 flex-1 @min-[54rem]:max-w-38"
            >
              {categories}
            </PickOnce>
            {row.partly === undefined ? null : <span className="text-xs text-muted">For the rest, after {row.partly}.</span>}
          </>
        ) : (
          <>
            <span className="text-sm text-muted max-sm:flex-1">
              Filed as <FiledAs rows={[row]} nameOf={nameOf} bold />
            </span>
            {review.canUndo(filed) ? (
              <button
                type="button"
                aria-label={together > 1 ? `Undo all ${together} filed together, ${about}` : `Undo ${about}`}
                aria-disabled={review.busy.has(`undo:${filed.changeId}`) || undefined}
                data-focus={`undo-row:${row.id}`}
                onClick={() => void review.undo([filed], place)}
                className={buttonClass('secondary', 'sm')}
              >
                {together > 1 ? `Undo all ${together}` : 'Undo'}
              </button>
            ) : null}
          </>
        )}
      </div>
      <button
        type="button"
        aria-label={`Edit ${about}`}
        onClick={() => onOpen(row.id)}
        className={buttonClass('text', 'sm', 'col-start-3 row-start-1 max-sm:min-w-11 @min-[54rem]:col-start-4')}
      >
        Edit
      </button>
    </>
  );
}
