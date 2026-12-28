'use client';

import { useCallback, useId, useOptimistic, useRef, useState, useTransition, type RefObject } from 'react';
import { AUTO_SAVE_THROW_ERROR } from '@/components/ui/AutoSave';
import { Block, BlockRow } from '@/components/ui/Block';
import { buttonClass } from '@/components/ui/Button';
import { ExpandIcon } from '@/components/ui/icons';
import { parseAmountToCents } from '@/lib/money';
import { useSay } from '@/components/ui/Said';
import { setLimitAction, setRolloverAction, type BudgetActionState } from './actions';
import { BUDGET_CELL, BudgetText, ColumnNames, EDIT_GRID, LAST_CELL, Left, lineNote, Rows, SavingFor, SpentCells } from './category-rows';
import type { BudgetOf, Group, Line } from './lines';
import { asField, exactly } from './words';

const NOT_AN_AMOUNT = 'Type an amount like 850, or leave it empty for no budget.';

type Fields = Record<string, string | number>;

async function send(
  action: (previous: BudgetActionState, form: FormData) => Promise<BudgetActionState>,
  of: BudgetOf,
  fields: Fields,
): Promise<BudgetActionState> {
  const form = new FormData();
  for (const [key, value] of Object.entries({ ...of, userId: of.userId ?? '', ...fields })) form.set(key, String(value));
  try {
    return await action({}, form);
  } catch {
    return { error: AUTO_SAVE_THROW_ERROR };
  }
}

/** Saves one row's budget. Resolves to what went wrong, or null. */
type SaveLine = (line: Line, amountCents: number | null) => Promise<string | null>;

const nowReads = (name: string, amountCents: number | null) =>
  amountCents === null ? `${name} has no budget now.` : `${name} is now ${exactly(amountCents)}.`;

export function useSaveLine(of: BudgetOf): { save: SaveLine; settled: () => Promise<boolean> } {
  const say = useSay();
  const running = useRef(new Set<Promise<string | null>>());
  const { scope, userId, month } = of;

  const save = useCallback<SaveLine>(
    (line, amountCents) => {
      const put = async (cents: number | null) => {
        const { error } = await send(setLimitAction, { scope, userId, month }, { categoryId: line.categoryId, amount: asField(cents) });
        return error === undefined ? { message: nowReads(line.name, cents) } : { error };
      };
      const job = put(amountCents).then((result) => {
        if (result.error !== undefined) return result.error;
        say(result.message ?? '', { action: () => put(line.baseCents), fields: {} });
        return null;
      });
      running.current.add(job);
      void job.finally(() => running.current.delete(job));
      return job;
    },
    [scope, userId, month, say],
  );

  /** Waits for what is still on its way; false when any of it was refused. */
  const settled = useCallback(async () => (await Promise.all([...running.current])).every((error) => error === null), []);
  return { save, settled };
}

/** Saves when it is left. A figure it cannot read stays as typed, with the reason under the row. */
function BudgetField({
  line,
  save,
  field,
  errorId,
  error,
  setError,
}: {
  line: Line;
  save: SaveLine;
  field: RefObject<HTMLInputElement | null>;
  errorId: string;
  error: string | null;
  setError: (error: string | null) => void;
}) {
  const saved = asField(line.baseCents);
  const [text, setText] = useState(saved);
  const [seen, setSeen] = useState(saved);
  const [sent, setSent] = useState<string | null>(null);

  // The saved figure moved: show it, unless somebody is in the middle of typing another.
  if (seen !== saved) {
    setSeen(saved);
    setSent(null);
    if (text === seen || text === sent) setText(saved);
  }

  async function commit() {
    if (text === (sent ?? saved)) return setError(null);
    const cents = text.trim() === '' ? null : parseAmountToCents(text);
    if (text.trim() !== '' && (cents === null || cents < 0)) return setError(NOT_AN_AMOUNT);
    setError(null);
    if (cents === line.baseCents) return setText(saved);
    setSent(text);
    const refused = await save(line, cents);
    if (refused === null) return;
    setSent(null);
    setError(refused);
  }

  return (
    <input
      ref={field}
      type="text"
      inputMode="decimal"
      autoComplete="off"
      maxLength={20}
      value={text}
      placeholder="None"
      aria-label={`Budget for ${line.name}`}
      aria-invalid={error === null ? undefined : true}
      aria-describedby={error === null ? undefined : errorId}
      className="field-control text-right tabnum @max-xl:ml-auto @max-xl:block @max-xl:w-27.5"
      onChange={(event) => setText(event.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(event) => {
        if (event.key === 'Enter') void commit();
        if (event.key === 'Escape') {
          setText(saved);
          setError(null);
        }
      }}
    />
  );
}

interface Editing {
  of: BudgetOf;
  save: SaveLine;
  /** The last column holds suggestions; without any it stays Left. */
  suggesting: boolean;
  mayRollOver: boolean;
}

/** Its suggestion is not what it holds already. */
export const offers = (line: Line): boolean => line.suggestedCents !== null && line.suggestedCents !== line.baseCents;

/** The figures of one row while editing, after its name. */
function EditCells({ line, save, suggesting }: { line: Line } & Editing) {
  const field = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [using, startUsing] = useTransition();
  const errorId = useId();
  const suggested = line.suggestedCents;

  return (
    <>
      <SpentCells spentCents={line.spentCents} limitCents={line.limitCents} />
      {line.archived ? (
        <BudgetText limitCents={line.limitCents} />
      ) : (
        <span className={BUDGET_CELL}>
          <BudgetField line={line} save={save} field={field} errorId={errorId} error={error} setError={setError} />
        </span>
      )}
      {!suggesting ? (
        <Left spentCents={line.spentCents} limitCents={line.limitCents} />
      ) : (
        <span className={LAST_CELL}>
          {suggested === null || !offers(line) ? null : (
            <button
              type="button"
              disabled={using}
              aria-label={`Use ${exactly(suggested)} for ${line.name}`}
              className={buttonClass('text', 'sm', '-my-2 -mr-2 sm:my-0')}
              onClick={(event) => {
                // The button goes once it is used. A click from the keyboard reports no presses.
                if (event.detail === 0) field.current?.focus();
                startUsing(async () => setError(await save(line, suggested)));
              }}
            >
              Use {exactly(suggested)}
            </button>
          )}
        </span>
      )}
      {error === null ? null : (
        <span id={errorId} role="alert" className="col-span-full text-right text-sm text-negative @max-xl:row-start-4">
          {error}
        </span>
      )}
    </>
  );
}

/** What a row does with money left at the end of a month. */
function RollOver({ line, of, mayRollOver }: { line: Line; of: BudgetOf; mayRollOver: boolean }) {
  const say = useSay();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [on, setOn] = useOptimistic(line.rollsOver);

  const put = async (enabled: boolean, month: string): Promise<BudgetActionState> => {
    const result = await send(setRolloverAction, { ...of, month }, { categoryId: line.categoryId, ...(enabled ? { enabled: 'on' } : {}) });
    if (result.error !== undefined) return result;
    return { ...result, message: `${line.name}: unspent money ${enabled ? 'rolls over from now on' : 'no longer rolls over'}.` };
  };

  return (
    <>
      <label className="flex min-h-11 w-fit items-center gap-2.5 text-sm sm:min-h-9">
        <input
          type="checkbox"
          checked={on}
          disabled={!mayRollOver || pending}
          className="size-4.5 shrink-0"
          onChange={(event) => {
            const enabled = event.target.checked;
            start(async () => {
              setOn(enabled);
              const result = await put(enabled, of.month);
              setError(result.error ?? null);
              // Turning it back on has to start in the month it first did, or what rolled over is lost.
              if (result.error === undefined) say(result.message ?? '', { action: () => put(!enabled, result.since ?? of.month), fields: {} });
            });
          }}
        />
        Roll over unspent money
      </label>
      {mayRollOver ? null : <p className="pb-1.5 text-sm text-muted">Only an admin can change this.</p>}
      {error === null ? null : (
        <p role="alert" className="pb-1.5 text-sm text-negative">
          {error}
        </p>
      )}
      {line.rollsOver ? <SavingFor line={line} /> : null}
    </>
  );
}

/** Nothing to open when a row cannot roll over and does not. */
const folds = (line: Line, mayRollOver: boolean) => !line.archived && (mayRollOver || line.rollsOver);

function EditRow({ line, ...editing }: { line: Line } & Editing) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const note = lineNote(line);
  return (
    <>
      <BlockRow className={EDIT_GRID}>
        <span className="min-w-0">
          {folds(line, editing.mayRollOver) ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={id}
              onClick={() => setOpen(!open)}
              className="group/name -my-2 flex min-h-11 max-w-full items-center gap-1.5 text-left text-md text-ink sm:my-0 sm:min-h-0"
            >
              <ExpandIcon aria-hidden="true" className={`size-4.5 shrink-0 text-muted transition-transform ${open ? 'rotate-90' : ''}`} />
              <span className="min-w-0 wrap-anywhere underline-offset-3 group-hover/name:underline">{line.name}</span>
            </button>
          ) : (
            <span className="block pl-6 text-md wrap-anywhere text-ink">{line.name}</span>
          )}
          {note === null ? null : <span className="block pl-6 text-xs text-muted">{note}</span>}
        </span>
        <EditCells line={line} {...editing} />
      </BlockRow>
      <div id={id} hidden={!open} className="px-3.5 pb-1.5 pl-9.5 sm:pl-10 sm:pr-4">
        {open ? <RollOver line={line} of={editing.of} mayRollOver={editing.mayRollOver} /> : null}
      </div>
    </>
  );
}

function EditGroup({ group, ...editing }: { group: Group } & Editing) {
  const { own } = group;
  if (own !== null) {
    const foldable = folds(own, editing.mayRollOver);
    return (
      <Block
        title={group.name}
        sub={lineNote(own)}
        level={2}
        foldable={foldable}
        defaultOpen={false}
        barClassName={EDIT_GRID}
        cells={<EditCells line={own} {...editing} />}
      >
        {foldable ? (
          <div className="px-3.5 py-1.5 pl-9.5 sm:pl-10 sm:pr-4">
            <RollOver line={own} of={editing.of} mayRollOver={editing.mayRollOver} />
          </div>
        ) : null}
      </Block>
    );
  }
  return (
    <Block
      title={group.name}
      sub={group.limitCents === null ? null : 'Sum of the rows below'}
      level={2}
      barClassName={EDIT_GRID}
      cells={
        <>
          <SpentCells spentCents={group.spentCents} limitCents={group.limitCents} />
          <BudgetText limitCents={group.limitCents} />
          {editing.suggesting ? <span className={LAST_CELL} /> : <Left spentCents={group.spentCents} limitCents={group.limitCents} />}
        </>
      }
    >
      {shown(group).map((line) => (
        <EditRow key={line.categoryId} line={line} {...editing} />
      ))}
    </Block>
  );
}

/** "Everything else" in every group would be a row of nothing; it is there once it holds something. */
const shown = (group: Group) => group.lines.filter((line) => line.categoryId !== group.categoryId || !line.idle);

/** Every category, each with its budget as a field. */
export function EditBudget({ groups, ...editing }: { groups: Group[] } & Editing) {
  return (
    <Rows>
      <ColumnNames grid={EDIT_GRID} last={editing.suggesting ? 'Suggested' : 'Left'} />
      {groups.map((group) => (
        <EditGroup key={group.categoryId} group={group} {...editing} />
      ))}
    </Rows>
  );
}
