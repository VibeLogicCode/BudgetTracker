'use client';

import { useState } from 'react';
import { labelClass } from '@/components/ui/form';
import type { FactWords } from './words';

/** How long it lasts: a number of months, or a tick for no end. One rules out the other. */
export function TermField({
  words,
  months: initialMonths = null,
  isLifetime = false,
  note,
  onChange,
  className = '',
}: {
  words: FactWords;
  months?: number | null;
  isLifetime?: boolean;
  /** Read out as it changes, like the day it works out to. */
  note?: string | null;
  onChange?: (term: { months: string; isLifetime: boolean }) => void;
  className?: string;
}) {
  const [months, setMonths] = useState(initialMonths === null ? '' : String(initialMonths));
  const [noEnd, setNoEnd] = useState(isLifetime);
  const change = (next: { months: string; isLifetime: boolean }) => {
    setMonths(next.months);
    setNoEnd(next.isLifetime);
    onChange?.(next);
  };
  return (
    <fieldset className={`flex flex-col gap-1.5 ${className}`}>
      <legend className={`${labelClass} mb-1.5`}>{words.length}</legend>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <input
          type="number"
          name="warrantyMonths"
          min={1}
          step={1}
          value={months}
          disabled={noEnd}
          aria-label={words.length}
          onChange={(event) => change({ months: event.target.value, isLifetime: false })}
          className="field-control w-28"
        />
        <label className="flex min-h-11 items-center gap-2 text-md text-ink">
          <input
            type="checkbox"
            name="isLifetime"
            checked={noEnd}
            onChange={(event) => change({ months: '', isLifetime: event.target.checked })}
            className="size-4 accent-accent"
          />
          {words.noEnd}
        </label>
      </div>
      {note === undefined ? null : (
        <p role="status" className="text-sm text-muted empty:hidden">
          {note}
        </p>
      )}
    </fieldset>
  );
}
