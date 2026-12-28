'use client';

import { useId, useState, type ReactNode } from 'react';
import { Bar } from '@/components/ui/Bar';
import { Block, BlockRow } from '@/components/ui/Block';
import type { BudgetOf, Group, Line } from './lines';
import { Purchases, type OpenPurchase } from './purchases';
import { dollars, overBy } from './words';

/**
 * One grid for the column names, the group bars and the rows, so every bar starts and ends in the
 * same place. It follows the width of the list, not of the window: the list is narrower with a
 * transaction open beside it. Narrower than 36rem a row is three short lines.
 */
const PHONE = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1';
export const VIEW_GRID = `${PHONE} @xl:grid-cols-[minmax(0,1.3fr)_minmax(2.5rem,1fr)_4rem_4.5rem_5.75rem] @xl:gap-2.5 @4xl:grid-cols-[minmax(8rem,1.1fr)_minmax(5.5rem,1.4fr)_6rem_7.5rem_6.5rem] @4xl:gap-3.5`;
/** Editing needs room for a field and for "Use $1,240". */
export const EDIT_GRID = `${PHONE} @xl:grid-cols-[minmax(0,1.3fr)_minmax(2rem,0.7fr)_4rem_6.5rem_6rem] @xl:gap-2.5 @4xl:grid-cols-[minmax(8rem,1.1fr)_minmax(5.5rem,1.4fr)_6rem_7.5rem_6.5rem] @4xl:gap-3.5`;

const CELL = 'text-right text-sm tabnum';
export const LAST_CELL = `${CELL} @max-xl:col-start-2 @max-xl:row-start-1`;
export const BUDGET_CELL = `${CELL} @max-xl:col-start-2 @max-xl:row-start-3`;

/** The names of the columns; a narrow list writes them into each row instead. */
export function ColumnNames({ grid, last }: { grid: string; last: string }) {
  return (
    <div aria-hidden="true" className={`${grid} px-3.5 text-xs text-muted sm:px-4 @max-xl:hidden`}>
      <span>Category</span>
      <span />
      <span className="text-right">Spent</span>
      <span className="text-right">Budget</span>
      <span className="text-right">{last}</span>
    </div>
  );
}

/** The bar and what was spent, the same while looking and while editing. */
export function SpentCells({ spentCents, limitCents }: { spentCents: number; limitCents: number | null }) {
  return (
    <>
      {limitCents === null ? (
        <span className="@max-xl:hidden" />
      ) : (
        <span className="@max-xl:col-span-2 @max-xl:row-start-2">
          <Bar value={overBy(spentCents, limitCents) > 0 ? spentCents : Math.min(spentCents, limitCents)} max={limitCents} />
        </span>
      )}
      <span className={`${CELL} @max-xl:row-start-3 @max-xl:text-left`}>
        {dollars(spentCents)}
        <span className="text-xs text-muted @xl:sr-only"> spent</span>
      </span>
    </>
  );
}

export function BudgetText({ limitCents }: { limitCents: number | null }) {
  return (
    <span className={BUDGET_CELL}>
      {limitCents === null ? null : (
        <>
          <span className="sr-only">of </span>
          {dollars(limitCents)}
        </>
      )}
    </span>
  );
}

export function Left({ spentCents, limitCents }: { spentCents: number; limitCents: number | null }) {
  if (limitCents === null) return <span className={LAST_CELL} />;
  const over = overBy(spentCents, limitCents);
  return (
    <span className={`${LAST_CELL} ${over > 0 ? 'font-semibold text-negative' : ''}`}>
      {over > 0 ? `${dollars(over)} over` : `${dollars(Math.max(0, limitCents - spentCents))} left`}
    </span>
  );
}

/** What a row says under its name. The budget column already holds what rolled over. */
export function lineNote(line: Line): string | null {
  const notes = [line.archived ? 'Archived' : null, line.carryCents > 0 ? `Includes ${dollars(line.carryCents)} rolled over` : null];
  return notes.filter((note) => note !== null).join('. ') || null;
}

function ViewCells(props: { spentCents: number; limitCents: number | null }) {
  return (
    <>
      <SpentCells {...props} />
      <BudgetText limitCents={props.limitCents} />
      <Left {...props} />
    </>
  );
}

/** What a list of purchases needs to know, whichever row it opens under. */
export interface PurchasesOf {
  of: BudgetOf;
  opened: OpenPurchase | null;
  onOpen: (purchase: OpenPurchase) => void;
  /** Goes up when the open purchase was changed, so the list is read again. */
  round: number;
}

function Opened({ line, purchases }: { line: Line; purchases: PurchasesOf }) {
  return (
    <>
      {line.rollsOver && line.savingFor ? <SavingFor line={line} /> : null}
      <Purchases {...purchases} name={line.name} categoryIds={line.listIds} spentCents={line.spentCents} />
    </>
  );
}

export function SavingFor({ line }: { line: Line }) {
  if (line.savingFor === null) return null;
  const { name, by, targetCents } = line.savingFor;
  return (
    <p className="pb-1.5 text-sm text-muted">
      Saving up for {name}: {dollars(line.carryCents)} of {dollars(targetCents)} by {by}.
    </p>
  );
}

function LineRow({ line, purchases }: { line: Line; purchases: PurchasesOf }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const note = lineNote(line);
  return (
    <>
      <BlockRow className={VIEW_GRID}>
        <span className="min-w-0 pl-6">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? id : undefined}
            onClick={() => setOpen(!open)}
            className="-my-2 inline-flex min-h-11 max-w-full items-center text-left text-md wrap-anywhere text-ink underline-offset-3 hover:underline sm:my-0 sm:min-h-0"
          >
            {line.name}
          </button>
          {note === null ? null : <span className="block text-xs text-muted">{note}</span>}
        </span>
        <ViewCells spentCents={line.spentCents} limitCents={line.limitCents} />
      </BlockRow>
      {open ? (
        <div id={id} className="px-3.5 pb-2.5 pl-9.5 sm:pl-10 sm:pr-4">
          <Opened line={line} purchases={purchases} />
        </div>
      ) : null}
    </>
  );
}

/** One block per group. It starts open when something in it needs a look. */
function GroupBlock({ group, purchases }: { group: Group; purchases: PurchasesOf }) {
  const { own } = group;
  const [open, setOpen] = useState(false);
  const cells = <ViewCells spentCents={group.spentCents} limitCents={group.limitCents} />;
  if (own !== null) {
    return (
      <Block
        title={group.name}
        sub={lineNote(own)}
        level={2}
        foldable
        defaultOpen={false}
        onFold={setOpen}
        barClassName={VIEW_GRID}
        cells={cells}
      >
        {open ? (
          <div className="px-3.5 py-2.5 pl-9.5 sm:pl-10 sm:pr-4">
            <Opened line={own} purchases={purchases} />
          </div>
        ) : null}
      </Block>
    );
  }
  const shown = group.lines.filter((line) => !line.idle);
  return (
    <Block
      title={group.name}
      level={2}
      foldable
      defaultOpen={shown.some((line) => line.limitCents !== null && overBy(line.spentCents, line.limitCents) > 0)}
      barClassName={VIEW_GRID}
      cells={cells}
    >
      {shown.map((line) => (
        <LineRow key={line.categoryId} line={line} purchases={purchases} />
      ))}
    </Block>
  );
}

export function CategoryRows({ groups, purchases }: { groups: Group[]; purchases: PurchasesOf }) {
  return (
    <Rows>
      <ColumnNames grid={VIEW_GRID} last="Left" />
      {groups
        .filter((group) => !group.idle)
        .map((group) => (
          <GroupBlock key={group.categoryId} group={group} purchases={purchases} />
        ))}
    </Rows>
  );
}

/** The container every row's grid measures. */
export function Rows({ children }: { children: ReactNode }) {
  return <div className="@container flex min-w-0 flex-col gap-2">{children}</div>;
}
