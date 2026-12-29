'use client';

import { useRef, useState, type ReactNode } from 'react';
import { categorySelectOptions, type CategoryLike } from '@/lib/category-order';
import type { Named } from '../row-types';
import { filedAs, partlyOf, type FiledRow } from './view';

/** Made once and handed to every select: the same elements, so 150 lists are not built again on each change. */
export function categoryChoices(categories: CategoryLike[]): ReactNode {
  return categorySelectOptions(categories).map((option) =>
    'options' in option ? (
      <optgroup key={option.label} label={option.label}>
        {option.options.map((one) => (
          <option key={one.value} value={one.value}>
            {one.label}
          </option>
        ))}
      </optgroup>
    ) : (
      <option key={option.value} value={option.value}>
        {option.label}
      </option>
    ),
  );
}

export function personChoices(people: readonly Named[]): ReactNode {
  return [{ id: '', name: 'Shared' }, ...people].map((person) => (
    <option key={person.id} value={person.id}>
      {person.name}
    </option>
  ));
}

/** What a filed line says these purchases are filed as; with part of one on a loan, that part and then the rest. */
export function FiledAs({ rows, nameOf, bold = false }: { rows: readonly FiledRow[]; nameOf: (categoryId: number) => string; bold?: boolean }) {
  const partly = partlyOf(rows);
  const said = filedAs(rows, nameOf);
  const strong = 'font-semibold text-ink';
  if (partly === null) return bold ? <b className={strong}>{said}</b> : said;
  return (
    <>
      <b className={strong}>{partly}</b>, rest <b className={strong}>{said}</b>
    </>
  );
}

/** Null is Shared. `mixed` shows only while nobody has picked one person for all of them. */
export function PersonSelect({
  label,
  value,
  choices,
  onPick,
  className = 'w-full',
  quiet = true,
}: {
  label: string;
  value: number | null | 'mixed';
  choices: ReactNode;
  onPick: (personId: number | null) => void;
  className?: string;
  quiet?: boolean;
}) {
  return (
    <select
      aria-label={label}
      value={value ?? ''}
      onChange={(event) => onPick(event.target.value === '' ? null : Number(event.target.value))}
      className={`field-control field-control--sm ${quiet ? 'field-control--quiet' : ''} ${className}`}
    >
      {value === 'mixed' ? (
        <option value="mixed" disabled>
          Different people
        </option>
      ) : null}
      {choices}
    </select>
  );
}

/**
 * A select that acts as soon as something is picked, then goes back to its first line. An arrow key
 * on a closed select already counts as a change, so what is reached by keyboard waits for Enter or
 * for the focus to move on.
 */
export function PickOnce({
  label,
  placeholder,
  children,
  onPick,
  busy = false,
  focusName,
  className = '',
}: {
  label: string;
  placeholder: string;
  children: ReactNode;
  onPick: (value: number) => void;
  busy?: boolean;
  /** Where the focus can be sent back to. */
  focusName?: string;
  className?: string;
}) {
  const [held, setHeld] = useState('');
  const byKey = useRef(false);
  const commit = (value: string) => {
    setHeld('');
    if (value !== '' && !busy) onPick(Number(value));
  };
  return (
    <select
      aria-label={label}
      aria-disabled={busy || undefined}
      data-focus={focusName}
      value={held}
      onPointerDown={() => {
        byKey.current = false;
      }}
      onKeyDown={(event) => {
        byKey.current = event.key !== 'Enter';
        if (event.key === 'Escape') setHeld('');
        if (event.key !== 'Enter' || held === '') return;
        event.preventDefault();
        commit(held);
      }}
      onChange={(event) => (byKey.current ? setHeld(event.target.value) : commit(event.target.value))}
      onBlur={() => commit(held)}
      className={`field-control field-control--sm ${className}`}
    >
      <option value="">{placeholder}</option>
      {children}
    </select>
  );
}
