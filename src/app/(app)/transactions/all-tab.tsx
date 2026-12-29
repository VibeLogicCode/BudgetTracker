'use client';

import { useCallback, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { CloseIcon } from '@/components/icons';
import { buttonClass } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import type { CategoryLike } from '@/lib/category-order';
import { PLACES } from '@/lib/places';
import { useSay, type UndoStep } from '@/components/ui/Said';
import { addressOf, withoutAny, type Query } from './address';
import type { AllData, AllRow, Chip } from './all-data';
import { AllRows } from './all-rows';
import { BulkBar } from './bulk-bar';
import { saveRowAction, undoAction } from './row-actions';
import type { Named } from './row-types';
import { TransactionPanel } from './transaction-panel';
import { money, NO_ANSWER } from './words';

const NO_PICKS: ReadonlyMap<AllRow, number | null> = new Map();
const NONE: ReadonlySet<number> = new Set();

/** Every transaction, with the chosen one beside the list. A self-only member sees their own and may set a category or a note. */
export function AllTab({
  data,
  query,
  categories,
  people,
  loans,
  selfOnly,
}: {
  data: AllData;
  query: Query;
  categories: CategoryLike[];
  people: Named[];
  loans: Named[];
  selfOnly: boolean;
}) {
  const { rows, total } = data;
  const say = useSay();
  const list = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState<{ id: number; name?: string } | null>(data.openId === null ? null : { id: data.openId });
  const [ticked, setTicked] = useState(NONE);
  const [picks, setPicks] = useState(NO_PICKS);
  // Moves on whenever this list changed something the open panel may be showing.
  const [round, setRound] = useState(0);

  // Another list is a fresh start: nothing ticked in the last one, or open from it, belongs to this one.
  const address = addressOf(query, { page: query.page ?? null });
  const [seen, setSeen] = useState(address);
  if (seen !== address) {
    setSeen(address);
    setTicked(NONE);
    setOpen(data.openId === null ? null : { id: data.openId });
  }

  const undo = useCallback(
    (changeIds: number[]): UndoStep | undefined =>
      changeIds.length === 0
        ? undefined
        : {
            fields: {},
            action: async () => {
              const back = await undoAction({ changeIds, rowId: null }).catch(() => ({ ok: false as const, error: NO_ANSWER }));
              if (!back.ok) return { error: back.error };
              setPicks(NO_PICKS);
              setRound((now) => now + 1);
              return { message: 'Undone' };
            },
          },
    [],
  );
  const nameOf = useMemo(() => new Map(categories.map((one) => [one.id, one.name])), [categories]);

  const openRow = useCallback((row: AllRow) => setOpen({ id: row.id, name: row.name }), []);
  const tick = useCallback((rowIds: readonly number[], on: boolean) => {
    setTicked((before) => {
      const next = new Set(before);
      for (const id of rowIds) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);
  const pick = useCallback(
    async (row: AllRow, categoryId: number | null) => {
      setPicks((before) => new Map(before).set(row, categoryId));
      const done = await saveRowAction({ rowId: row.id, categoryId }).catch(() => ({ ok: false as const, error: NO_ANSWER }));
      if (!done.ok) {
        setPicks((before) => new Map([...before].filter(([one]) => one !== row)));
        say(done.error);
        return;
      }
      setRound((now) => now + 1);
      const store = done.row?.store ?? null;
      const category = categoryId === null ? undefined : nameOf.get(categoryId);
      say(
        `${row.name} ${category === undefined ? 'has no category now' : `is under ${category} now`}.${store?.switchedFrom ? ` ${store.name} asks from now on.` : ''}`,
        undo(done.changeIds),
      );
    },
    [nameOf, say, undo],
  );

  const chosen = rows.filter((row) => ticked.has(row.id)).map((row) => row.id);
  return (
    <div className={`detail-split ${open === null ? 'xl:grid-cols-[minmax(0,1fr)_21.875rem]' : ''}`}>
      <div ref={list} tabIndex={-1} role="group" aria-label="All transactions" className="flex min-w-0 flex-col gap-3 outline-none">
        {data.chips.length > 0 ? <Chips chips={data.chips} clear={addressOf(query, { ...withoutAny(), q: query.q ?? null, by: query.by ?? null })} /> : null}
        {chosen.length > 0 ? (
          <BulkBar
            rowIds={chosen}
            categories={categories}
            people={people}
            loans={loans}
            onDone={(message, changeIds) => {
              setTicked(NONE);
              setPicks(NO_PICKS);
              setRound((now) => now + 1);
              say(message, undo(changeIds));
              // The bar goes, and the focus with it.
              list.current?.focus({ preventScroll: true });
            }}
            onCancel={() => {
              setTicked(NONE);
              list.current?.focus({ preventScroll: true });
            }}
          />
        ) : null}
        {total === 0 ? (
          <Nothing filtered={data.chips.length > 0 || query.q !== undefined} clear={addressOf(query, withoutAny())} selfOnly={selfOnly} />
        ) : (
          <>
            <p className="text-sm text-muted xl:hidden">
              {count(total)}, <span className="whitespace-nowrap">{money(Math.abs(data.moneyOutCents))} out</span>,{' '}
              <span className="whitespace-nowrap">{money(data.moneyInCents)} in</span>
            </p>
            <div className="@container">
              <AllRows
                rows={rows}
                query={query}
                sort={data.sort}
                categories={categories}
                openId={open?.id ?? null}
                ticked={selfOnly ? null : ticked}
                picks={picks}
                onOpen={openRow}
                onTick={tick}
                onPick={pick}
              />
            </div>
            <Pages query={query} page={data.page} pageCount={data.pageCount} />
          </>
        )}
      </div>
      {open !== null ? (
        <TransactionPanel
          rowId={open.id}
          title={open.name}
          version={round}
          onClose={() => setOpen(null)}
          onChanged={() => setPicks(NO_PICKS)}
          onDeleted={(name) => say(`${name} deleted.`)}
        />
      ) : (
        <aside aria-labelledby="listed" className="sticky top-5 hidden rounded-lg bg-rail px-4.5 py-4 text-sm xl:block">
          <h2 id="listed" className="text-lg font-semibold text-ink">
            {data.period}
          </h2>
          <p className="mt-0.5 text-muted">{count(total)} listed</p>
          <dl className="mt-3.5 grid grid-cols-[1fr_auto] gap-y-2">
            <dt>Money in</dt>
            <dd className="text-right font-semibold tabnum">{money(data.moneyInCents)}</dd>
            <dt>Money out</dt>
            <dd className="text-right font-semibold tabnum">{money(Math.abs(data.moneyOutCents))}</dd>
          </dl>
          {total === 0 ? null : <p className="mt-3.5 text-muted">Click a transaction to see and change everything about it here.</p>}
        </aside>
      )}
    </div>
  );
}

const count = (many: number) => `${many.toLocaleString('en-CA')} transaction${many === 1 ? '' : 's'}`;

function Chips({ chips, clear }: { chips: Chip[]; clear: string }) {
  return (
    <ul aria-label="Filters" className="flex flex-wrap items-center gap-2">
      {chips.map((chip) => (
        <li key={chip.label} className="min-w-0">
          <Link
            href={chip.href}
            scroll={false}
            aria-label={`${chip.label}: ${chip.value}, remove this filter`}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-sm bg-accent-soft px-2.5 py-1 text-xs font-medium wrap-anywhere text-accent-soft-fg hover:underline sm:min-h-0"
          >
            {chip.label}: {chip.value}
            <CloseIcon className="size-3.5 shrink-0" />
          </Link>
        </li>
      ))}
      {chips.length > 1 ? (
        <li>
          <Link href={clear} scroll={false} className={buttonClass('text', 'sm')}>
            Clear all
          </Link>
        </li>
      ) : null}
    </ul>
  );
}

function Nothing({ filtered, clear, selfOnly }: { filtered: boolean; clear: string; selfOnly: boolean }) {
  if (filtered) {
    return (
      <EmptyState
        title="Nothing matches"
        action={
          <Link href={clear} className={buttonClass('secondary')}>
            Clear filters
          </Link>
        }
      >
        Try clearing a filter.
      </EmptyState>
    );
  }
  if (selfOnly) return <EmptyState title="No transactions yet" noAction="only an adult can add or import transactions" />;
  return (
    <EmptyState
      title="No transactions yet"
      action={
        <Link href={PLACES.import.href} className={buttonClass('secondary')}>
          Import statements
        </Link>
      }
    >
      Import a statement from the bank, or type one in.
    </EmptyState>
  );
}

function Pages({ query, page, pageCount }: { query: Query; page: number; pageCount: number }) {
  if (pageCount <= 1) return null;
  const to = (target: number) => addressOf(query, { page: target === 1 ? null : String(target) });
  const link = (label: string, target: number) =>
    target < 1 || target > pageCount ? null : (
      <Link href={to(target)} className={buttonClass('secondary', 'sm')}>
        {label}
      </Link>
    );
  return (
    <nav aria-label="Pages" className="flex items-center justify-between gap-3 text-sm">
      <span className="text-muted">
        Page {page} of {pageCount}
      </span>
      <span className="flex gap-2">
        {link('Previous', page - 1)}
        {link('Next', page + 1)}
      </span>
    </nav>
  );
}
