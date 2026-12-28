'use client';

import { useId, useState, type ReactNode } from 'react';
import { TABLE } from './section';

export const PHONE_ROWS = 5;

/**
 * A table that shows its first rows on a phone, with "Show all" under it. The other rows are hidden
 * by CSS only, so a wide screen always has them.
 */
export function FoldTable({
  label,
  head,
  rows,
  count,
  foot,
  scroll = false,
}: {
  /** The table's accessible name. */
  label: string;
  head: ReactNode;
  rows: ReactNode;
  count: number;
  foot?: ReactNode;
  /** Many columns: scroll inside a box of its own, never the page. */
  scroll?: boolean;
}) {
  const [all, setAll] = useState(false);
  const id = useId();
  const table = (
    <table id={id} className={TABLE} aria-label={label}>
      <thead>{head}</thead>
      <tbody className={all ? undefined : 'max-sm:[&>tr:nth-child(n+6)]:hidden'}>{rows}</tbody>
      {foot ? <tfoot>{foot}</tfoot> : null}
    </table>
  );
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {scroll ? (
        <div role="region" aria-label={`${label}, scrolls sideways`} tabIndex={0} className="min-w-0 overflow-x-auto">
          {table}
        </div>
      ) : (
        table
      )}
      {count > PHONE_ROWS ? (
        <button
          type="button"
          aria-controls={id}
          aria-expanded={all}
          onClick={() => setAll(!all)}
          className="min-h-11 self-start text-sm font-semibold text-accent-text hover:underline sm:hidden"
        >
          {all ? 'Show fewer' : `Show all ${count}`}
        </button>
      ) : null}
    </div>
  );
}
