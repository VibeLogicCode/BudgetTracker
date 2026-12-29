'use client';

import { useState, type ReactNode } from 'react';
import { buttonClass } from '@/components/ui/Button';
import { ExpandIcon } from '@/components/ui/icons';
import { money } from '../words';
import { SaidHere } from './check-list';
import { FiledAs, PersonSelect } from './parts';
import type { Review } from './use-review';
import { hasStore, personOf, type FiledGroup, type FiledRow } from './view';
import { plural, which } from './words';

/** More than this many lines fold into one. */
const FOLD_OVER = 2;

const LINE = 'flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-surface-2 px-3 py-2 text-sm';

/** What was accepted on this visit, with every way back: all of it, one store, or one answer of it. */
export function FiledNote({
  review,
  people,
  nameOf,
  today,
  onOpen,
}: {
  review: Review;
  people: ReactNode;
  nameOf: (categoryId: number) => string;
  today: string;
  onOpen: (rowId: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const { filed } = review.view;
  const folded = filed.length > FOLD_OVER;
  const undoable = filed.filter(review.canUndo);
  const undoing = undoable.some((group) => review.busy.has(`undo:${group.changeId}`));
  if (filed.length === 0 && review.said?.place !== 'filed') return null;
  return (
    <section aria-label="Filed just now" className="flex flex-col gap-2">
      <SaidHere said={review.said?.place === 'filed' ? review.said : null} />
      {folded ? (
        <div className={LINE}>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="flex min-h-11 min-w-0 flex-1 basis-0 items-center gap-1.5 text-left sm:min-h-0"
          >
            <ExpandIcon aria-hidden="true" className={`size-4.5 shrink-0 text-muted transition-transform ${open ? 'rotate-90' : ''}`} />
            <span className="min-w-0">
              <b className="font-semibold">Filed just now:</b>{' '}
              {plural(
                filed.reduce((sum, group) => sum + group.rows.length, 0),
                'purchase',
              )}{' '}
              from {plural(new Set(filed.map((group) => group.key)).size, 'store')}
            </span>
          </button>
          {undoable.length > 0 ? (
            <button
              type="button"
              aria-disabled={undoing || undefined}
              data-focus="undo-all"
              onClick={() => void review.undo(undoable, 'filed')}
              className={buttonClass('secondary', 'sm')}
            >
              Undo all
            </button>
          ) : null}
          <button type="button" onClick={review.clearFiled} className={buttonClass('text', 'sm')}>
            Clear
          </button>
        </div>
      ) : null}
      {!folded || open
        ? filed.map((group) => <FiledLine key={group.changeId} group={group} review={review} people={people} nameOf={nameOf} today={today} onOpen={onOpen} />)
        : null}
    </section>
  );
}

function FiledLine({
  group,
  review,
  people,
  nameOf,
  today,
  onOpen,
}: {
  group: FiledGroup;
  review: Review;
  people: ReactNode;
  nameOf: (categoryId: number) => string;
  today: string;
  onOpen: (rowId: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const { rows, nextTime } = group;
  const amount = money(rows[0]?.amountCents ?? 0);
  // Two purchases of one store can each have a line, answered one at a time, and cost the same.
  const others = review.view.filed.filter((one) => one !== group && one.key === group.key);
  const alike = rows[0] !== undefined && others.some((one) => one.rows[0]?.amountCents === rows[0]?.amountCents);
  const name = others.length === 0 ? group.name : `${group.name}, ${alike ? which(rows[0] as FiledRow, today) : amount}`;
  const under = rows.flatMap((row) => (row.became === undefined && row.categoryId !== null ? [row.categoryId] : []));
  const choices = [...new Set([...under, nextTime])].filter((one) => typeof one === 'number');
  return (
    <div className={LINE}>
      <p className="min-w-0 flex-1 basis-0 wrap-anywhere sm:basis-48">
        <span className="font-semibold text-positive">Filed</span> <b className="font-semibold">{group.name}</b>,{' '}
        {rows.length > 1 ? plural(rows.length, 'purchase') : <span className="tabnum">{amount}</span>} as <FiledAs rows={rows} nameOf={nameOf} />
      </p>
      {/* On a phone the two answers wait behind one tap, so the line stays a line. */}
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Change ${name}`}
        onClick={() => setOpen(!open)}
        className={buttonClass('text', 'sm', 'sm:hidden')}
      >
        Change
      </button>
      <div className={`flex flex-wrap items-center gap-x-2.5 gap-y-1 max-sm:order-last max-sm:w-full ${open ? '' : 'max-sm:hidden'}`}>
        <label className="flex items-center gap-1.5 text-muted max-sm:flex-1">
          Person
          <PersonSelect
            label={`Person for ${name}, filed`}
            value={personOf(rows)}
            choices={people}
            onPick={(personId) => void review.setPerson(group, rows, personId, 'filed')}
            className="w-auto"
            quiet={false}
          />
        </label>
        {!hasStore(group.key) || (nextTime === null && under.length === 0) ? null : (
          <label className="flex items-center gap-1.5 text-muted max-sm:flex-1">
            Next time
            <select
              aria-label={`Next time for ${name}, filed`}
              value={nextTime ?? ''}
              onChange={(event) => void review.setFiledNext(group, event.target.value === 'ask' ? 'ask' : Number(event.target.value))}
              className="field-control field-control--sm w-auto"
            >
              {nextTime === null ? (
                <option value="" disabled>
                  Not decided
                </option>
              ) : null}
              <option value="ask">Ask me</option>
              {choices.map((id) => (
                <option key={id} value={id}>
                  File as {nameOf(id)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {review.canUndo(group) ? (
        <button
          type="button"
          aria-label={`Undo ${name}`}
          aria-disabled={review.busy.has(`undo:${group.changeId}`) || undefined}
          data-focus={`undo:${group.changeId}`}
          onClick={() => void review.undo([group], 'filed')}
          className={buttonClass('secondary', 'sm')}
        >
          Undo
        </button>
      ) : (
        <button type="button" aria-label={`Edit ${name}`} onClick={() => onOpen(rows[0]?.id ?? 0)} className={buttonClass('secondary', 'sm')}>
          Edit
        </button>
      )}
    </div>
  );
}
