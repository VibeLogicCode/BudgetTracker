'use client';

import { useRef, useState, useTransition, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { buttonClass } from '@/components/ui/Button';
import { selectClass } from '@/components/ui/form';
import { MonthNav } from '@/components/ui/MonthNav';
import { monthLabel } from '@/lib/dates';
import { PLACES } from '@/lib/places';
import { ActionButton } from '@/components/ui/Said';
import { applyAllSuggestionsAction, undoSuggestionsAction } from './actions';
import { BudgetHead } from './budget-head';
import { CategoryRows } from './category-rows';
import { EditBudget, useSaveLine } from './edit-budget';
import type { BudgetOf, Group } from './lines';
import { OpenRow } from './open-row';
import type { OpenPurchase } from './purchases';
import { dollars, overBy } from './words';

export interface SpendingFigures {
  /** Rows with a budget only, so the two figures are about the same spending. */
  spentCents: number;
  plannedCents: number;
  /** Spending in categories without a budget. */
  unbudgetedCents: number;
  /** Spending with no category, which is in none of the figures above. */
  uncategorized: { cents: number; href: string; label: string } | null;
}

export interface SpendingTabProps {
  of: BudgetOf;
  groups: Group[];
  figures: SpendingFigures;
  /** People to choose from while personal budgets are on; empty otherwise. */
  people: { id: number; name: string }[];
  mayEdit: boolean;
  mayRollOver: boolean;
  /** "Use all suggested" has something to fill in. */
  mayFill: boolean;
}

function PersonPick({ of, people }: { of: BudgetOf; people: SpendingTabProps['people'] }) {
  const router = useRouter();
  if (people.length === 0) return null;
  return (
    <div className="w-40">
      <select
        aria-label="Whose budget"
        value={of.userId ?? ''}
        className={selectClass}
        onChange={(event) => {
          const person = event.target.value;
          router.push(`${PLACES.budget.href}?${new URLSearchParams({ month: of.month, ...(person ? { person } : {}) })}`, { scroll: false });
        }}
      >
        <option value="">Household</option>
        {people.map((person) => (
          <option key={person.id} value={person.id}>
            {person.name}
          </option>
        ))}
      </select>
    </div>
  );
}

const Figure = ({ children }: { children: ReactNode }) => <b className="font-bold tabnum">{children}</b>;

function Summary({ figures, planned }: { figures: SpendingFigures; planned: boolean }) {
  const { spentCents, plannedCents, unbudgetedCents, uncategorized } = figures;
  const over = overBy(spentCents, plannedCents);
  return (
    <div className="flex flex-col gap-1">
      {planned ? (
        <p className="text-md">
          <Figure>{dollars(spentCents)}</Figure> spent of <Figure>{dollars(plannedCents)}</Figure> planned,{' '}
          {over > 0 ? (
            <b className="font-bold text-negative tabnum">{dollars(over)} over</b>
          ) : (
            <Figure>{dollars(Math.max(0, plannedCents - spentCents))} left</Figure>
          )}
          .
        </p>
      ) : (
        <p className="text-md">
          <Figure>{dollars(unbudgetedCents)}</Figure> spent. No budget yet.
        </p>
      )}
      {planned && unbudgetedCents >= 50 ? (
        <p className="text-sm text-muted">{dollars(unbudgetedCents)} more went to categories without a budget.</p>
      ) : null}
      {uncategorized === null ? null : (
        <p className="text-sm text-muted">
          {dollars(uncategorized.cents)} more has no category yet.{' '}
          <Link href={uncategorized.href} className={buttonClass('text', 'sm', '-mx-2 -my-2')}>
            {uncategorized.label}
          </Link>
        </p>
      )}
    </div>
  );
}

export function SpendingTab({ of, groups, figures, people, mayEdit, mayRollOver, mayFill }: SpendingTabProps) {
  const [editing, setEditing] = useState(false);
  const [opened, setOpened] = useState<OpenPurchase | null>(null);
  const [round, setRound] = useState(0);
  const [closing, startClosing] = useTransition();
  const { save, settled } = useSaveLine(of);
  const list = useRef<HTMLDivElement>(null);

  const planned = groups.some((group) => group.limitCents !== null);
  const suggesting = groups.some((group) => (group.own ? [group.own] : group.lines).some((line) => line.suggestedCents !== null));
  const month = monthLabel(of.month);

  /** Leaves editing once everything is saved; a figure that was refused gets the focus instead. */
  const done = () =>
    startClosing(async () => {
      const saved = await settled();
      const wrong = () => list.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
      if (saved && !wrong()) return setEditing(false);
      // The refusal is drawn after this; the field is marked by then.
      setTimeout(() => wrong()?.focus());
    });

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <BudgetHead
        tab="spending"
        actions={
          editing ? (
            <>
              {mayFill ? (
                <ActionButton
                  className="sm:min-h-9.5 sm:text-sm"
                  action={applyAllSuggestionsAction}
                  fields={{ ...of, userId: of.userId ?? '' }}
                  undo={({ filled }) =>
                    filled === undefined ? undefined : { action: undoSuggestionsAction, fields: { ...of, userId: of.userId ?? '', filled } }
                  }
                >
                  Use all suggested
                </ActionButton>
              ) : null}
              <button type="button" onClick={done} disabled={closing} className={buttonClass('primary')}>
                Done
              </button>
            </>
          ) : mayEdit ? (
            <button
              type="button"
              className={buttonClass(planned ? 'secondary' : 'primary')}
              onClick={() => {
                setOpened(null);
                setEditing(true);
              }}
            >
              {planned ? 'Edit budget' : 'Set a budget'}
            </button>
          ) : null
        }
        aside={
          editing ? (
            <p className="text-sm text-muted">Changes start in {month}.</p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <PersonPick of={of} people={people} />
              <MonthNav month={of.month} basePath={PLACES.budget.href} extraParams={of.userId === null ? {} : { person: String(of.userId) }} />
            </div>
          )
        }
      />
      <Summary figures={figures} planned={planned} />
      <div className="detail-split">
        <div ref={list} className="min-w-0">
          {editing ? (
            <EditBudget groups={groups} of={of} save={save} suggesting={suggesting} mayRollOver={mayRollOver} />
          ) : groups.every((group) => group.idle) ? (
            <p className="border-y border-line py-3.5 text-md text-muted">Nothing spent in {month}.</p>
          ) : (
            <CategoryRows groups={groups} purchases={{ of, opened, onOpen: setOpened, round }} />
          )}
        </div>
        {opened === null ? null : (
          <OpenRow row={opened} onClose={() => setOpened(null)} onChanged={() => setRound((before) => before + 1)} />
        )}
      </div>
    </div>
  );
}
