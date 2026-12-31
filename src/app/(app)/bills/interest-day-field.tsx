'use client';

import { useState } from 'react';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { dayLabel } from '@/lib/dates';
import { nextPostingDate, postingDayFor } from '@/lib/loans/ledger';
import { addedOn, ordinal } from './words';

type Choice = 'first' | 'paid' | 'start' | 'last' | 'other';

/** The 31st is the last day of every month: a shorter one ends sooner (postingDateInMonth). */
const LAST = 31;

function choiceOf(day: number, startDay: number): Choice {
  if (day === startDay) return 'start';
  return day === 1 ? 'first' : day === LAST ? 'last' : 'other';
}

/**
 * The day of the month a loan's interest joins its balance, as a list in words, with the date it
 * comes to. It used to be an empty box that meant the day the loan started.
 */
export function InterestDayField({
  started,
  paidOn,
  today,
  charged,
  day = null,
  usual,
}: {
  /** The day the loan started, as it stands on the form. */
  started: string;
  /** The day of the last payment, for a loan whose interest is added with each one. Empty until it is typed. */
  paidOn?: string;
  today: string;
  /** Whether the form has a rate that is charged. Without one there is no interest to add. */
  charged: boolean;
  /** The day stored now. */
  day?: number | null;
  /** What is offered until somebody picks, when no day is stored. */
  usual: 'first' | 'paid' | 'start';
}) {
  const [chosen, setChosen] = useState<Choice | null>(null);
  const [typed, setTyped] = useState(day === null ? '' : String(day));

  if (!charged) return <input type="hidden" name="postingDay" value={day ?? ''} />;

  // Another kind of loan has no payment day to keep to.
  const picked = chosen === 'paid' && paidOn === undefined ? null : chosen;
  const startDay = postingDayFor(started, null);
  const paidDay = paidOn === undefined || paidOn === '' ? null : postingDayFor(paidOn, null);
  const start = { choice: 'start' as const, day: startDay, label: addedOn(startDay, true) };
  const paid = {
    choice: 'paid' as const,
    day: paidDay,
    label: paidDay === null ? 'The day of that payment' : `${ordinal(paidDay)} of each month, the day of that payment`,
  };
  // The form takes the start from the payment's date, so without one there is no start to offer yet.
  const hasStart = startDay !== paidDay && (paidOn !== '' || picked === 'start');
  const own = [...(paidOn === undefined ? [] : [paid]), ...(hasStart ? [start] : [])];
  const plain = [
    { choice: 'first' as const, day: 1, label: addedOn(1) },
    { choice: 'last' as const, day: LAST, label: addedOn(LAST) },
  ].filter((option) => !own.some((other) => other.day === option.day));
  const options = [...plain.filter((option) => option.choice === 'first'), ...own, ...plain.filter((option) => option.choice === 'last')];

  const wanted = picked ?? (day === null ? usual : choiceOf(day, startDay));
  const value = {
    first: '1',
    paid: paidDay === null ? '' : String(paidDay),
    // A day that is stored stays that day when the start moves; one that never was goes along with it.
    start: picked === null && day !== null ? String(day) : '',
    last: String(LAST),
    other: typed,
  }[wanted];
  const number = value === '' && wanted === 'start' ? startDay : Number(value);
  const valid = Number.isInteger(number) && number >= 1 && number <= LAST;
  const next = valid ? `Next added on ${dayLabel(nextPostingDate(today, number), today)}.` : 'Type a day from 1 to 31.';
  const isOther = wanted === 'other';
  // One day is offered once, so a choice can be on the list under another name.
  const shown = isOther ? 'other' : (options.find((option) => option.choice === wanted) ?? options.find((option) => option.day === number))?.choice;
  return (
    <>
      <Field label="When interest is added" hint={isOther ? undefined : valid ? next : 'It follows the date of that payment.'} className="sm:col-span-2">
        <select value={shown} onChange={(event) => setChosen(event.target.value as Choice)} className={selectClass}>
          {options.map((option) => (
            <option key={option.choice} value={option.choice}>
              {option.label}
            </option>
          ))}
          <option value="other">Another day…</option>
        </select>
      </Field>
      {isOther ? (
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
