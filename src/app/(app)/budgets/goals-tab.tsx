'use client';

import { useState } from 'react';
import Link from 'next/link';
import { GoalsIcon } from '@/components/icons';
import { Bar } from '@/components/ui/Bar';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureSummary } from '@/components/ui/Disclosure';
import { EmptyState } from '@/components/ui/EmptyState';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { PLACES } from '@/lib/places';
import { DialogButton } from '@/components/ui/DialogButton';
import { ActionButton, FormDialog } from '@/components/ui/Said';
import { setSavingsTargetAction } from './actions';
import { BudgetHead } from './budget-head';
import { addContributionAction, archiveGoalAction, createGoalAction, deleteContributionAction } from './goal-actions';
import type { GoalCard, GoalsData, Savings } from './goals';
import { asField, dollars, exactly } from './words';

export function GoalsTab({ goals, hasArchived, savings, people, today, showArchived }: GoalsData & { today: string; showArchived: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <BudgetHead
        tab="goals"
        actions={
          <DialogButton variant="primary" dialog={(close) => <AddGoal people={people} onClose={close} />}>
            Add goal
          </DialogButton>
        }
      />
      <SavingsShare savings={savings} month={today.slice(0, 7)} />
      {goals.length === 0 ? (
        <EmptyState
          icon={GoalsIcon}
          title={hasArchived ? 'No goals under way' : 'No goals yet'}
          action={
            <DialogButton dialog={(close) => <AddGoal people={people} onClose={close} />} ariaLabel="Add goal, the first one">
              Add goal
            </DialogButton>
          }
        >
          Name something to save for and how much it takes.
        </EmptyState>
      ) : (
        <ul className="grid gap-x-11 gap-y-9 sm:grid-cols-2 xl:grid-cols-3">
          {goals.map((goal) => (
            <li key={goal.id} className="min-w-0">
              <Goal goal={goal} today={today} />
            </li>
          ))}
        </ul>
      )}
      {hasArchived ? (
        <Link href={showArchived ? PLACES.goals.href : `${PLACES.goals.href}&archived=1`} className={buttonClass('text', 'sm', 'self-start')}>
          {showArchived ? 'Hide archived' : 'Show archived'}
        </Link>
      ) : null}
    </div>
  );
}

/** What the household means to keep each month. Home takes it off what is left to spend. */
function SavingsShare({ savings, month }: { savings: Savings; month: string }) {
  const { mode, value, cents } = savings;
  return (
    <p className="text-md">
      {mode === null ? (
        'No savings target.'
      ) : (
        <>
          Saving <b className="font-bold tabnum">{mode === 'percent' ? `${value}%` : exactly(value)}</b>
          {mode === 'percent' ? ' of income' : null} each month{cents === null ? null : <span className="tabnum"> ({dollars(cents)})</span>}
        </>
      )}{' '}
      <DialogButton
        variant="text"
        size="sm"
        className="-mx-2 -my-2"
        ariaLabel={mode === null ? 'Set a savings target' : 'Change the savings target'}
        dialog={(close) => <SavingsForm savings={savings} month={month} onClose={close} />}
      >
        {mode === null ? 'Set' : 'Change'}
      </DialogButton>
    </p>
  );
}

function SavingsForm({ savings, month, onClose }: { savings: Savings; month: string; onClose: () => void }) {
  const [mode, setMode] = useState(savings.mode ?? 'percent');
  const [none, setNone] = useState(false);
  // Each kind keeps its own figure: 15 percent is not 15 dollars.
  const saved = savings.mode === mode ? (mode === 'percent' ? String(savings.value) : asField(savings.value)) : '';
  const before = { month, mode: savings.mode ?? 'none', value: savings.mode === 'amount' ? asField(savings.value) : savings.value };
  return (
    <FormDialog
      dialogId="savings-target"
      title="Save each month"
      maxWidthClassName="max-w-sm"
      action={setSavingsTargetAction}
      fields={{ month }}
      submitLabel="Save"
      undo={() => ({ action: setSavingsTargetAction, fields: before })}
      onClose={onClose}
    >
      <Field label="How">
        <select
          name="mode"
          value={none ? 'none' : mode}
          className={selectClass}
          onChange={(event) => {
            const next = event.target.value;
            setNone(next === 'none');
            if (next === 'percent' || next === 'amount') setMode(next);
          }}
        >
          <option value="percent">A share of income</option>
          <option value="amount">The same amount</option>
          <option value="none">No target</option>
        </select>
      </Field>
      {none ? null : (
        <Field label={mode === 'percent' ? 'Percent of income' : 'Amount'}>
          <input key={mode} name="value" inputMode="decimal" autoComplete="off" required maxLength={20} defaultValue={saved} className={inputClass} />
        </Field>
      )}
    </FormDialog>
  );
}

function Goal({ goal, today }: { goal: GoalCard; today: string }) {
  const { id, name, who, savedCents, targetCents, lines, late, archived, mayEdit, history } = goal;
  return (
    <section aria-labelledby={`goal-${id}`} className="flex h-full flex-col gap-2 border-t-2 border-ink pt-4">
      <div className="flex items-baseline gap-3">
        <h2 id={`goal-${id}`} className="min-w-0 flex-1 text-lg font-bold wrap-anywhere text-ink">
          {name}
        </h2>
        <span className="max-w-32 shrink-0 truncate text-xs font-medium text-muted">{archived ? 'Archived' : (who ?? 'Shared')}</span>
      </div>
      <p>
        <b className="text-2xl font-bold tracking-tight text-ink tabnum">{dollars(savedCents)}</b>{' '}
        <span className="text-muted tabnum">of {dollars(targetCents)}</span>
      </p>
      <Bar tone="savings" value={Math.min(savedCents, targetCents)} max={targetCents} />
      {lines.map((line) => (
        <p key={line} className={`text-sm ${late ? 'text-negative' : 'text-muted'}`}>
          {line}
        </p>
      ))}
      {mayEdit ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {archived ? (
            <ActionButton
              action={archiveGoalAction}
              fields={{ goalId: id, archived: '0' }}
              undo={() => ({ action: archiveGoalAction, fields: { goalId: id, archived: '1' } })}
              ariaLabel={`Restore ${name}`}
            >
              Restore
            </ActionButton>
          ) : (
            <>
              <DialogButton size="sm" ariaLabel={`Add money to ${name}`} dialog={(close) => <AddMoney goal={goal} today={today} onClose={close} />}>
                Add money
              </DialogButton>
              <ActionButton
                variant="text"
                action={archiveGoalAction}
                fields={{ goalId: id, archived: '1' }}
                undo={() => ({ action: archiveGoalAction, fields: { goalId: id, archived: '0' } })}
                ariaLabel={`Archive ${name}`}
              >
                Archive
              </ActionButton>
            </>
          )}
        </div>
      ) : null}
      {history.length === 0 ? null : (
        <details className="group/disclosure text-sm">
          <DisclosureSummary className="min-h-11 sm:min-h-0">History ({history.length})</DisclosureSummary>
          <ul className="mt-1.5">
            {history.map((entry) => (
              <Entry key={entry.id} goal={goal} entry={entry} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function Entry({ goal, entry }: { goal: GoalCard; entry: GoalCard['history'][number] }) {
  const amount = exactly(entry.amountCents).replace('-', '−');
  return (
    <li className="flex min-h-11 items-center gap-2.5 border-t border-line py-1">
      <span className="min-w-0 flex-1">
        <span className="block truncate">
          {entry.date}, {entry.who}
        </span>
        {entry.note === null ? null : <span className="block text-xs wrap-anywhere text-muted">{entry.note}</span>}
      </span>
      <span className="shrink-0 text-right tabnum">{amount}</span>
      {goal.mayEdit ? (
        <DialogButton
          variant="text"
          size="sm"
          className="text-negative"
          ariaLabel={`Delete ${amount} from ${entry.date}`}
          dialog={(close) => (
            <FormDialog
              dialogId="delete-entry"
              title={`Delete ${amount} from ${goal.name}?`}
              maxWidthClassName="max-w-sm"
              action={deleteContributionAction}
              fields={{ goalId: goal.id, contributionId: entry.id }}
              submitLabel="Delete"
              danger
              onClose={close}
            >
              <p className="text-md">
                {entry.who} added it on {entry.date}. The goal goes down by the same amount.
              </p>
            </FormDialog>
          )}
        >
          Delete
        </DialogButton>
      ) : null}
    </li>
  );
}

function AddMoney({ goal, today, onClose }: { goal: GoalCard; today: string; onClose: () => void }) {
  return (
    <FormDialog
      dialogId="add-money"
      title={`Add money to ${goal.name}`}
      maxWidthClassName="max-w-sm"
      action={addContributionAction}
      fields={{ goalId: goal.id }}
      submitLabel="Add money"
      undo={({ contributionId }) =>
        contributionId === undefined ? undefined : { action: deleteContributionAction, fields: { goalId: goal.id, contributionId } }
      }
      onClose={onClose}
    >
      <Field label="Amount">
        <input name="amount" inputMode="decimal" autoComplete="off" required maxLength={20} className={inputClass} />
      </Field>
      <Field label="Date">
        <input type="date" name="date" defaultValue={today} required className={inputClass} />
      </Field>
      <Field label="Note (optional)">
        <input name="note" autoComplete="off" maxLength={200} className={inputClass} />
      </Field>
    </FormDialog>
  );
}

function AddGoal({ people, onClose }: { people: GoalsData['people']; onClose: () => void }) {
  return (
    <FormDialog dialogId="add-goal" title="Add goal" maxWidthClassName="max-w-sm" action={createGoalAction} submitLabel="Add goal" onClose={onClose}>
      <Field label="What for">
        <input name="name" autoComplete="off" required maxLength={80} className={inputClass} />
      </Field>
      <Field label="How much">
        <input name="target" inputMode="decimal" autoComplete="off" required maxLength={20} className={inputClass} />
      </Field>
      <Field label="Goal date (optional)">
        <input type="date" name="targetDate" className={inputClass} />
      </Field>
      <Field label="Who for">
        <select name="owner" defaultValue="shared" className={selectClass}>
          <option value="shared">Shared</option>
          {people.map((person) => (
            <option key={person.id} value={person.id}>
              {person.name}
            </option>
          ))}
        </select>
      </Field>
    </FormDialog>
  );
}
