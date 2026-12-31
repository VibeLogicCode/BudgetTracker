'use client';

import { useState } from 'react';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { dayLabel } from '@/lib/dates';
import type { InterestBasis } from '@/lib/loans/interest';
import { nextPostingDate, postingDayFor } from '@/lib/loans/ledger';
import { addedOn } from './words';

type Choice = 'first' | 'start' | 'last' | 'other';

/** The 31st is the last day of every month: a shorter one ends sooner (postingDateInMonth). */
const LAST = 31;

function choiceOf(day: number | null, startDay: number): Choice {
  if (day === null || day === startDay) return 'start';
  return day === 1 ? 'first' : day === LAST ? 'last' : 'other';
}

/**
 * The day of the month a loan's interest joins its balance, as a list in words, with the date it
 * comes to. It used to be an empty box that meant the day the loan started.
 */
export function InterestDayField({
  started,
  today,
  basis,
  charged,
  day = null,
  isNew,
}: {
  /** The day the loan started, as it stands on the form. */
  started: string;
  today: string;
  basis: string;
  /** Whether the form has a rate that is charged. Without one there is no interest to add. */
  charged: boolean;
  /** The day stored now. */
  day?: number | null;
  /** No interest was ever charged on it, so the usual day for its kind of rate is offered. */
  isNew: boolean;
}) {
  const startDay = postingDayFor(started, null);
  const usual: Choice = isNew && basis === ('apr_daily' satisfies InterestBasis) ? 'first' : 'start';
  const [picked, setPicked] = useState<Choice | null>(day === null ? null : choiceOf(day, startDay));
  const [typed, setTyped] = useState(day === null ? '' : String(day));

  if (!charged) return <input type="hidden" name="postingDay" value={day ?? ''} />;

  const wanted = picked ?? usual;
  const choice = wanted === 'first' && startDay === 1 ? 'start' : wanted;
  const value = { first: '1', start: '', last: String(LAST), other: typed }[choice];
  const number = Number(value);
  const valid = value === '' ? choice === 'start' : Number.isInteger(number) && number >= 1 && number <= LAST;
  const next = valid ? `Next added on ${dayLabel(nextPostingDate(today, value === '' ? startDay : number), today)}.` : 'Type a day from 1 to 31.';
  return (
    <>
      <Field label="When interest is added" hint={choice === 'other' ? undefined : next} className="sm:col-span-2">
        <select value={choice} onChange={(event) => setPicked(event.target.value as Choice)} className={selectClass}>
          {startDay === 1 ? null : <option value="first">{addedOn(1)}</option>}
          <option value="start">{addedOn(startDay, true)}</option>
          <option value="last">{addedOn(LAST)}</option>
          <option value="other">Another day…</option>
        </select>
      </Field>
      {choice === 'other' ? (
        <Field label="Day of the month" hint={next} className="sm:col-span-2">
          <input
            name="postingDay"
            type="number"
            required
            min={1}
            max={LAST}
            step={1}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            className={inputClass}
          />
        </Field>
      ) : (
        <input type="hidden" name="postingDay" value={value} />
      )}
    </>
  );
}
