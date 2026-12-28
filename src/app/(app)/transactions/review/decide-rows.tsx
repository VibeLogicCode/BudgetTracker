'use client';

import type { ReactNode } from 'react';
import { FormError } from '@/components/FormError';
import { Block, BlockRow } from '@/components/ui/Block';
import { buttonClass } from '@/components/ui/Button';
import { dayLabel } from '@/lib/dates';
import { originLabel } from '@/lib/import/origin';
import type { TransferPair } from '@/lib/transfer-pairs';
import { money } from '../words';
import type { HeldRow } from './types';
import { heldKey, pairKey, type Decide, type MarkedPair } from './use-decide';

const DELETE_CONFIRM =
  'Delete this one? It stays out of every figure, and importing the same statement again or the next bank sync will leave it out too.';

/** Two entries, one question each, answered before the list because a store's answer would not settle them. */
export function DecideRows({ decide, today }: { decide: Decide; today: string }) {
  const { pairs, held, marked } = decide;
  const left = pairs.length + held.length;
  if (left + marked.length === 0) return null;
  return (
    <Block
      level={2}
      title="Decide first"
      sub={left === 0 ? 'Done' : left === 1 ? '1 question' : `${left} questions`}
      action={
        left === 0 ? (
          <button type="button" onClick={decide.clearMarked} className={buttonClass('text', 'sm')}>
            Clear
          </button>
        ) : undefined
      }
    >
      {inOrder(pairs, marked).map(({ pair, mark }) => (
        <Question
          key={pairKey(pair)}
          name={`${pair.out.accountName} to ${pair.in.accountName}`}
          sub={
            mark === null
              ? `${pairDays(pair, today)}. The same amount left one and arrived in the other. One move between your accounts?`
              : 'Marked as a transfer, so it is not counted as spending.'
          }
          cents={pair.in.amountCents}
          error={decide.error?.key === pairKey(pair) ? decide.error.text : undefined}
        >
          {mark === null ? (
            <>
              <Answer decide={decide} of={pairKey(pair)} first label="Yes, a transfer" about={pairWords(pair)} onPress={() => decide.markPair(pair)} />
              <Answer decide={decide} of={pairKey(pair)} label="No" about={`not between our accounts, ${pairWords(pair)}`} onPress={() => decide.dismissPair(pair)} />
            </>
          ) : mark.changeId === null ? null : (
            <Answer decide={decide} of={`undo-${pairKey(pair)}`} first label="Undo" about={pairWords(pair)} onPress={() => decide.unmarkPair(mark)} />
          )}
        </Question>
      ))}
      {held.map((row) => (
        <Question
          key={heldKey(row)}
          name={row.description}
          sub={heldWords(row, today)}
          cents={row.amountCents}
          error={decide.error?.key === heldKey(row) ? decide.error.text : undefined}
        >
          <Answer
            decide={decide}
            of={heldKey(row)}
            first
            label={row.twin === null ? 'Keep it' : 'Keep both'}
            about={`${row.description} on ${dayLabel(row.date, today)}`}
            onPress={() => decide.keepHeld(row)}
          />
          {row.mayDelete ? (
            <Answer
              decide={decide}
              of={heldKey(row)}
              danger
              label="Delete this one"
              about={`${row.description} on ${dayLabel(row.date, today)}`}
              onPress={() => {
                if (window.confirm(DELETE_CONFIRM)) void decide.dropHeld(row);
              }}
            />
          ) : null}
        </Question>
      ))}
    </Block>
  );
}

/** Newest first, and an answered one stays where it was. */
function inOrder(pairs: readonly TransferPair[], marked: readonly MarkedPair[]): { pair: TransferPair; mark: MarkedPair | null }[] {
  return [...pairs.map((pair) => ({ pair, mark: null })), ...marked.map((mark) => ({ pair: mark.pair, mark }))].sort(
    (a, b) => b.pair.out.date.localeCompare(a.pair.out.date) || b.pair.out.id - a.pair.out.id,
  );
}

function pairDays({ out, in: into }: TransferPair, today: string): string {
  const [left, arrived] = [dayLabel(out.date, today), dayLabel(into.date, today)];
  return left === arrived ? left : `${left} and ${arrived}`;
}

const pairWords = (pair: TransferPair) => `${money(pair.in.amountCents)} from ${pair.out.accountName} to ${pair.in.accountName}`;

function heldWords(row: HeldRow, today: string): string {
  const here = `${dayLabel(row.date, today)}, ${row.accountName}, ${originLabel(row.origin)}.`;
  if (row.twin === null) return `${here} The one it looked like is gone.`;
  return `${here} Looks like ${row.twin.description} on ${dayLabel(row.twin.date, today)}, ${originLabel(row.twin.origin)}. The same purchase twice?`;
}

function Question({ name, sub, cents, error, children }: { name: string; sub: string; cents: number; error?: string; children: ReactNode }) {
  return (
    <BlockRow className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-1.5 md:grid-cols-[minmax(0,1fr)_auto_6rem]">
      <div className="min-w-0">
        <p className="font-semibold wrap-anywhere text-ink">{name}</p>
        <p className="text-xs wrap-anywhere text-muted">{sub}</p>
      </div>
      <span className="text-right font-semibold tabnum md:col-start-3 md:row-start-1">{money(cents)}</span>
      <div className="col-span-full flex flex-wrap items-center gap-2 md:col-span-1 md:col-start-2 md:row-start-1">{children}</div>
      {error === undefined ? null : (
        <div className="col-span-full">
          <FormError message={error} />
        </div>
      )}
    </BlockRow>
  );
}

function Answer({
  decide,
  of,
  label,
  about,
  first = false,
  danger = false,
  onPress,
}: {
  decide: Decide;
  of: string;
  label: string;
  /** The same answers repeat down the list, so each says which one it is about. */
  about: string;
  first?: boolean;
  danger?: boolean;
  onPress: () => unknown;
}) {
  const idle = decide.busy !== null;
  return (
    <button
      type="button"
      aria-label={`${label}: ${about}`}
      aria-disabled={idle || undefined}
      data-focus={first ? of : undefined}
      onClick={() => {
        if (!idle) void onPress();
      }}
      className={buttonClass(danger ? 'text' : 'secondary', 'sm', danger ? 'text-negative' : '')}
    >
      {label}
    </button>
  );
}
