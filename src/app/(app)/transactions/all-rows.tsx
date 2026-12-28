'use client';

import { memo, type MouseEvent } from 'react';
import Link from 'next/link';
import { CategorySelect } from '@/components/transactions/CategorySelect';
import { NoteIcon } from '@/components/ui/icons';
import type { CategoryLike } from '@/lib/category-order';
import type { TransactionSort } from '@/lib/transactions';
import { addressOf, type Query } from './address';
import type { AllRow } from './all-data';
import type { Sort } from './filter-params';
import { money } from './words';

/**
 * The list, in one set of elements for every width: a table from 36rem of room, and below that two
 * lines a row (store and amount, then what it is filed under and when). The room is what counts,
 * not the window, since the panel takes some of it.
 */

const HEADINGS: { by: TransactionSort; label: string; className: string }[] = [
  { by: 'date', label: 'Date', className: '' },
  { by: 'store', label: 'Store', className: '' },
  { by: 'account', label: 'Account', className: 'hidden w-32 @min-[46rem]:table-cell' },
  { by: 'amount', label: 'Amount', className: 'w-28 text-right' },
  { by: 'category', label: 'Category', className: 'w-46 pl-5.5' },
];

export function AllRows({
  rows,
  query,
  sort,
  categories,
  openId,
  ticked,
  picks,
  onOpen,
  onTick,
  onPick,
}: {
  rows: readonly AllRow[];
  query: Query;
  sort: Sort;
  categories: CategoryLike[];
  openId: number | null;
  /** Null where nothing can be ticked. */
  ticked: ReadonlySet<number> | null;
  /** A category just picked, until the list itself says so. */
  picks: ReadonlyMap<AllRow, number | null>;
  onOpen: (row: AllRow) => void;
  onTick: (rowIds: readonly number[], on: boolean) => void;
  onPick: (row: AllRow, categoryId: number | null) => void;
}) {
  const all = rows.map((row) => row.id);
  const some = ticked !== null && all.some((id) => ticked.has(id));
  const every = some && all.every((id) => ticked.has(id));
  // Only another year's date says its year. The room it takes is the store's otherwise.
  const dateWidth = rows.some((row) => row.day.includes(',')) ? 'w-26' : 'w-17';
  return (
    <table className="block w-full border-y border-line text-sm @xl:table @xl:table-fixed @xl:border-separate @xl:border-spacing-0">
      <thead className="hidden text-xs text-muted @xl:table-header-group">
        <tr>
          {ticked === null ? null : (
            <th scope="col" className="w-10 border-b border-line text-left">
              <Tick label="Select all on this page" checked={every} some={some && !every} onChange={(on) => onTick(all, on)} />
            </th>
          )}
          {HEADINGS.map(({ by, label, className }) => (
            <th
              key={by}
              scope="col"
              aria-sort={sort.by === by ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
              className={`border-b border-line px-2 text-left font-medium ${by === 'date' ? dateWidth : className}`}
            >
              <Link
                href={addressOf(query, sortBy(by, sort))}
                scroll={false}
                className={`inline-flex min-h-9 items-center gap-1 hover:text-ink hover:underline ${sort.by === by ? 'font-semibold text-ink' : ''}`}
              >
                {label}
                {sort.by === by ? <span aria-hidden="true">{sort.direction === 'asc' ? '↑' : '↓'}</span> : null}
              </Link>
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="block @xl:table-row-group">
        {rows.map((row) => {
          const picked = picks.get(row);
          return (
            <Row
              key={row.id}
              row={row}
              categoryId={picked === undefined ? (row.waiting ? null : row.categoryId) : picked}
              waiting={row.waiting && picked === undefined}
              categories={categories}
              open={row.id === openId}
              ticked={ticked === null ? null : ticked.has(row.id)}
              onOpen={onOpen}
              onTick={onTick}
              onPick={onPick}
            />
          );
        })}
      </tbody>
    </table>
  );
}

/** Pressing the heading in use turns it round. Dates start with the newest, the others with their first. */
function sortBy(by: TransactionSort, now: Sort): Record<string, string | null> {
  const first = by === 'date' ? 'desc' : 'asc';
  const direction = now.by === by ? (now.direction === 'asc' ? 'desc' : 'asc') : first;
  return by === 'date' && direction === 'desc' ? { sort: null, dir: null } : { sort: by, dir: direction };
}

function Tick({ label, checked, some = false, onChange }: { label: string; checked: boolean; some?: boolean; onChange: (on: boolean) => void }) {
  return (
    // The label takes the whole cell, so a near miss ticks instead of opening the row.
    <label className="flex min-h-9 cursor-pointer items-center pl-1.5">
      <input
        type="checkbox"
        aria-label={label}
        ref={(box) => {
          if (box !== null) box.indeterminate = some;
        }}
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="size-4.25 accent-accent"
      />
    </label>
  );
}

const CELL = 'block align-middle @xl:table-cell @xl:border-t @xl:border-line @xl:px-2 @xl:py-1.5 @xl:group-first/row:border-t-0';

const Row = memo(function Row({
  row,
  categoryId,
  waiting,
  categories,
  open,
  ticked,
  onOpen,
  onTick,
  onPick,
}: {
  row: AllRow;
  categoryId: number | null;
  waiting: boolean;
  categories: CategoryLike[];
  open: boolean;
  ticked: boolean | null;
  onOpen: (row: AllRow) => void;
  onTick: (rowIds: readonly number[], on: boolean) => void;
  onPick: (row: AllRow, categoryId: number | null) => void;
}) {
  const { name, instead, mayOpen } = row;
  const category = instead ?? (waiting ? 'Needs a category' : (categories.find((one) => one.id === categoryId)?.name ?? 'No category'));

  function press(event: MouseEvent<HTMLTableRowElement>) {
    if ((event.target as Element).closest('select, label')) return;
    // So that closing the panel comes back here, wherever in the row the press was.
    event.currentTarget.querySelector<HTMLElement>('[data-store]')?.focus({ preventScroll: true });
    onOpen(row);
  }
  const ground = open ? 'bg-accent-soft' : mayOpen ? 'hover:bg-surface-2' : '';
  return (
    <tr
      onClick={mayOpen ? press : undefined}
      className={`group/row grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-t border-line px-1 py-2.5 first:border-t-0 @xl:table-row ${mayOpen ? 'cursor-pointer' : ''} ${ground}`}
    >
      {ticked === null ? null : (
        <td className="hidden @xl:table-cell @xl:border-t @xl:border-line @xl:group-first/row:border-t-0">
          <Tick label={`Select ${name}`} checked={ticked} onChange={(on) => onTick([row.id], on)} />
        </td>
      )}
      <td className={`${CELL} col-start-2 row-start-2 text-right text-xs whitespace-nowrap text-muted tabnum @xl:text-left @xl:text-sm`}>{row.day}</td>
      <td className={`${CELL} col-start-1 row-start-1 min-w-0`}>
        <span className="flex items-center gap-1.5">
          {mayOpen ? (
            <button
              type="button"
              data-store=""
              aria-expanded={open}
              className="line-clamp-2 min-w-0 rounded-xs text-left font-semibold wrap-anywhere text-ink"
            >
              {name}
            </button>
          ) : (
            <span className="line-clamp-2 min-w-0 font-semibold wrap-anywhere text-ink">{name}</span>
          )}
          {row.hasNote ? <NoteIcon role="img" aria-label="Has a note" className="size-3.5 shrink-0 text-muted" /> : null}
        </span>
      </td>
      <td className="hidden wrap-anywhere text-muted @min-[46rem]:table-cell @min-[46rem]:border-t @min-[46rem]:border-line @min-[46rem]:px-2 @min-[46rem]:py-1.5 @min-[46rem]:group-first/row:border-t-0">
        {row.accountName}
      </td>
      <td className={`${CELL} col-start-2 row-start-1 text-right font-semibold whitespace-nowrap tabnum @xl:font-normal ${row.amountCents > 0 && instead !== 'Transfer' ? 'text-positive' : ''}`}>
        {money(row.amountCents, true)}
        {row.wholeCents === null ? null : <span className="block text-xs font-normal text-muted">of {money(row.wholeCents, true)}</span>}
      </td>
      <td className={`${CELL} col-start-1 row-start-2 min-w-0`}>
        <span className={`block text-xs wrap-anywhere @xl:hidden ${waiting ? 'text-warning-soft-fg' : 'text-muted'}`}>
          {row.accountName === '' ? category : `${category}, ${row.accountName}`}
        </span>
        <span className="hidden @xl:block">
          {instead !== null || !mayOpen ? (
            <span className="block px-2.5 wrap-anywhere text-muted">{category}</span>
          ) : (
            <CategorySelect
              label={`Category for ${name}`}
              categories={categories}
              value={categoryId}
              empty={waiting ? 'Needs a category' : 'No category'}
              onPick={(picked) => (picked === null && waiting ? undefined : onPick(row, picked))}
              className={`field-control field-control--sm ${waiting ? 'field-control--need' : 'field-control--quiet'}`}
            />
          )}
        </span>
      </td>
    </tr>
  );
});
