'use client';

import { FormError } from '@/components/FormError';
import { Block, BlockRow } from '@/components/ui/Block';
import { buttonClass } from '@/components/ui/Button';
import { dayLabel } from '@/lib/dates';
import { originLabel } from '@/lib/import/origin';
import type { TransferPair } from '@/lib/transfer-pairs';
import { money } from '../words';
import type { HeldRow } from './types';
import type { Decide, DecideLine } from './use-decide';

/** Two entries, one question each, answered before the list because a store's answer would not settle them. */
export function DecideRows({ decide, today }: { decide: Decide; today: string }) {
  const { lines, left } = decide;
  if (lines.length === 0) return null;
  return (
    <Block
      level={2}
      title="Decide first"
      sub={left === 0 ? 'Done' : left === 1 ? '1 question' : `${left} questions`}
      action={
        left === lines.length ? undefined : (
          <button type="button" onClick={decide.clear} className={buttonClass('text', 'sm')}>
            Clear
          </button>
        )
      }
    >
      {lines.map((line) => (
        <DecideRow key={line.key} line={line} decide={decide} today={today} />
      ))}
    </Block>
  );
}

function DecideRow({ line, decide, today }: { line: DecideLine; decide: Decide; today: string }) {
  const { key, question, answer } = line;
  const { name, asks, cents, about } = question.kind === 'pair' ? pairWords(question.pair, today) : heldWords(question.row, today);
  const button = { busy: decide.busy, about };
  return (
    <BlockRow className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-1.5 md:grid-cols-[minmax(0,1fr)_auto_6rem]">
      <div className="min-w-0">
        <p className="font-semibold wrap-anywhere text-ink">{name}</p>
        <p className="text-xs wrap-anywhere text-muted">{answer?.said ?? asks}</p>
      </div>
      <span className="text-right font-semibold tabnum md:col-start-3 md:row-start-1">{money(cents)}</span>
      <div className="col-span-full flex flex-wrap items-center gap-2 md:col-span-1 md:col-start-2 md:row-start-1">
        {answer !== null ? (
          answer.undo === null ? null : (
            <Press {...button} focus={`undo-${key}`} label="Undo" onPress={() => decide.undo(line)} />
          )
        ) : question.kind === 'pair' ? (
          <>
            <Press {...button} focus={key} label="Yes, a transfer" onPress={() => decide.markPair(question.pair)} />
            <Press {...button} label="No" about={`not between our accounts, ${about}`} onPress={() => decide.dismissPair(question.pair)} />
          </>
        ) : (
          <>
            <Press
              {...button}
              focus={key}
              label={question.row.twin === null ? 'Keep it' : 'Keep both'}
              onPress={() => decide.keepHeld(question.row)}
            />
            {question.row.mayDelete ? <Press {...button} danger label="Delete this one" onPress={() => decide.dropHeld(question.row)} /> : null}
          </>
        )}
      </div>
      {decide.error?.key === key ? (
        <div className="col-span-full">
          <FormError message={decide.error.text} />
        </div>
      ) : null}
    </BlockRow>
  );
}

/** What one question says; `about` tells its buttons apart, since the same answers repeat down the list. */
interface Words {
  name: string;
  asks: string;
  cents: number;
  about: string;
}

function pairDays({ out, in: into }: TransferPair, today: string): string {
  const [left, arrived] = [dayLabel(out.date, today), dayLabel(into.date, today)];
  return left === arrived ? left : `${left} and ${arrived}`;
}

function pairWords(pair: TransferPair, today: string): Words {
  const [from, to] = [pair.out.accountName, pair.in.accountName];
  return {
    name: `${from} to ${to}`,
    asks: `${pairDays(pair, today)}. The same amount left one and arrived in the other. One move between your accounts?`,
    cents: pair.in.amountCents,
    about: `${money(pair.in.amountCents)} from ${from} to ${to}`,
  };
}

function heldWords(row: HeldRow, today: string): Words {
  const day = dayLabel(row.date, today);
  const here = `${day}, ${row.accountName}, ${originLabel(row.origin)}.`;
  return {
    name: row.description,
    asks:
      row.twin === null
        ? `${here} The one it looked like is gone.`
        : `${here} Looks like ${row.twin.description} on ${dayLabel(row.twin.date, today)}, ${originLabel(row.twin.origin)}. The same purchase twice?`,
    cents: row.amountCents,
    about: `${row.description} on ${day}`,
  };
}

function Press({
  label,
  about,
  busy,
  focus,
  danger = false,
  onPress,
}: {
  label: string;
  about: string;
  busy: boolean;
  /** The name useFocusSoon finds it by. */
  focus?: string;
  danger?: boolean;
  onPress: () => unknown;
}) {
  return (
    <button
      type="button"
      aria-label={`${label}: ${about}`}
      aria-disabled={busy || undefined}
      data-focus={focus}
      onClick={() => {
        if (!busy) void onPress();
      }}
      className={buttonClass(danger ? 'text' : 'secondary', 'sm', danger ? 'text-negative' : '')}
    >
      {label}
    </button>
  );
}
