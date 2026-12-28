'use client';

import { useState } from 'react';
import { ActionMenu } from '@/components/ui/ActionMenu';
import { buttonClass } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { Money } from '@/components/ui/Money';
import type { AccountType } from '@/lib/accounts';
import type { Discrepancy } from '@/lib/balance-reconcile';
import { addDaysIso, dayLabel } from '@/lib/dates';
import { discrepancyMessage } from '@/lib/discrepancy-message';
import { IMPORT_CADENCE_OPTIONS, cadenceFormValue, cadenceLabel } from '@/lib/import/cadence';
import { PLACES } from '@/lib/places';
import { factLine } from '../fact-line';
import { Row, Rows, RowText, SettingsFrame } from '../parts';
import { FormDialog, useRowActions } from '../row-actions';
import { createAccountAction, setAccountActiveAction, updateAccountAction } from './actions';

export interface AccountRow {
  id: number;
  name: string;
  institution: string;
  type: AccountType;
  /** null: shared, nobody in particular. */
  ownerUserId: number | null;
  isActive: boolean;
  isSimplefinManaged: boolean;
  /** The bank file format last used. It may since have been turned off, and still has to show here by name. */
  importProfileId: number | null;
  importProfileName: string | null;
  /** null: the household's own setting; 0: never remind; otherwise weeks. */
  expectedImportWeeks: number | null;
  /** Signed as stored: what is owed on a card is negative. null: no balance yet. */
  latestBalanceCents: number | null;
  /** The day of the statement the balance starts from, which is not today. */
  latestBalanceDate: string | null;
  /** Transactions added to that balance since. 0: the balance is that day's, exactly. */
  latestBalanceMovedCents: number | null;
  /** Stretches where the imported transactions do not add up to the statement. Shown, never corrected. */
  discrepancies: Discrepancy[];
  /** `column`: does the format say who used the card? null where that means nothing. `linked`: cards with a person. */
  cardholder?: { column: boolean | null; linked: number };
}

export interface PersonOption {
  id: number;
  name: string;
}

/** A bank file format an import would accept: on, and readable. */
export interface FormatOption {
  id: number;
  name: string;
}

const TYPE_NAMES: Record<AccountType, string> = {
  chequing: 'Chequing',
  credit: 'Credit card',
  cash: 'Cash',
  savings: 'Savings',
  asset: 'Something you own',
};

const TYPE_HINTS: Partial<Record<AccountType, string>> = {
  savings: 'Like chequing, but left out of what is left to spend.',
  asset: 'A house, a TFSA or an RRSP. You type its value in. It takes no transactions.',
};

const SHARED = 'Shared';

export function AccountsClient({
  accounts,
  people,
  formats,
  today,
}: {
  accounts: AccountRow[];
  people: PersonOption[];
  formats: FormatOption[];
  today: string;
}) {
  const { run, say, errorLine, note } = useRowActions();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<AccountRow | null>(null);
  const personOf = (account: AccountRow) => people.find((person) => person.id === account.ownerUserId)?.name ?? SHARED;

  return (
    <SettingsFrame
      title={PLACES.accounts.label}
      actions={
        accounts.length > 0 ? (
          <button type="button" className={buttonClass('primary')} onClick={() => setAdding(true)}>
            Add account
          </button>
        ) : null
      }
    >
      {errorLine}
      {accounts.length === 0 ? (
        <EmptyState
          title="No accounts yet"
          action={
            <button type="button" className={buttonClass('primary')} onClick={() => setAdding(true)}>
              Add account
            </button>
          }
        >
          Add one for each bank account or card you have.
        </EmptyState>
      ) : (
        <Rows label={PLACES.accounts.label}>
          {accounts.map((account) => (
            <Row key={account.id} wrap>
              <RowText
                title={account.name}
                detail={factLine([account.isActive ? null : 'hidden', TYPE_NAMES[account.type].toLowerCase(), account.institution, personOf(account)])}
              />
              <Balance account={account} today={today} />
              <ActionMenu
                label="More"
                subject={account.name}
                items={[
                  { label: 'Edit…', onSelect: () => setEditing(account) },
                  {
                    label: account.isActive ? 'Hide account' : 'Show account',
                    onSelect: () => run(setAccountActiveAction, { accountId: account.id, active: account.isActive ? '0' : '1' }),
                  },
                ]}
              />
              {account.discrepancies.length > 0 ? (
                <ul className="flex basis-full flex-col gap-1 rounded-md bg-warning-soft px-3 py-2 text-sm text-warning-soft-fg">
                  {account.discrepancies.map((discrepancy) => (
                    <li key={`${discrepancy.fromDate}-${discrepancy.toDate}`}>{discrepancyMessage(discrepancy)}</li>
                  ))}
                </ul>
              ) : null}
            </Row>
          ))}
        </Rows>
      )}

      {adding ? <AddAccount people={people} onClose={() => setAdding(false)} onDone={say} /> : null}
      {editing ? (
        <EditAccount
          key={editing.id}
          account={editing}
          person={personOf(editing)}
          people={people}
          formats={formats}
          today={today}
          onClose={() => setEditing(null)}
          onDone={say}
        />
      ) : null}
      {note}
    </SettingsFrame>
  );
}

/** A figure with transactions added on top is today's, so it may not carry the statement's date as its own. A fresh one needs no date. */
function Balance({ account, today }: { account: AccountRow; today: string }) {
  if (account.latestBalanceCents === null || account.latestBalanceDate === null) {
    return <span className="text-sm text-muted">No balance yet</span>;
  }
  const day = dayLabel(account.latestBalanceDate, today);
  const fresh = account.latestBalanceDate >= addDaysIso(today, -1);
  return (
    <span className="shrink-0 text-right">
      <Money cents={account.latestBalanceCents} plain className="block" />
      {fresh ? null : <span className="block text-sm text-muted">{account.latestBalanceMovedCents === 0 ? `on ${day}` : `Based on ${day}`}</span>}
    </span>
  );
}

function PersonField({ people, defaultValue }: { people: PersonOption[]; defaultValue: string }) {
  return (
    <Field label="Person">
      <select name="owner" defaultValue={defaultValue} className={selectClass}>
        <option value="">{SHARED}</option>
        {people.map((person) => (
          <option key={person.id} value={person.id}>
            {person.name}
          </option>
        ))}
      </select>
    </Field>
  );
}

function AddAccount({
  people,
  onClose,
  onDone,
}: {
  people: PersonOption[];
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [type, setType] = useState<AccountType>('chequing');
  return (
    <FormDialog
      dialogId="add-account"
      title="Add account"
      action={createAccountAction}
      submitLabel="Add account"
      onClose={onClose}
      onDone={onDone}
    >
      <Field label="Name">
        <input name="name" required maxLength={80} className={inputClass} />
      </Field>
      {/* By id: without one, a hint that comes and goes would rebuild the control and drop the focus. */}
      <Field label="Type" htmlFor="account-type" hint={TYPE_HINTS[type]}>
        <select
          id="account-type"
          name="type"
          value={type}
          onChange={(event) => setType(event.target.value as AccountType)}
          className={selectClass}
        >
          {Object.entries(TYPE_NAMES).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Bank (optional)">
        <input name="institution" maxLength={80} className={inputClass} />
      </Field>
      <PersonField people={people} defaultValue="" />
    </FormDialog>
  );
}

function EditAccount({
  account,
  person,
  people,
  formats,
  today,
  onClose,
  onDone,
}: {
  account: AccountRow;
  person: string;
  people: PersonOption[];
  formats: FormatOption[];
  today: string;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const format = account.importProfileId === null ? '' : String(account.importProfileId);
  const cadence = cadenceFormValue(account.expectedImportWeeks);
  const takesFiles = account.type !== 'asset';
  const isCard = account.type === 'credit';
  return (
    <FormDialog
      dialogId="edit-account"
      title={`Edit ${account.name}`}
      action={updateAccountAction}
      fields={{
        accountId: account.id,
        // Sent back as they are: a save without them would clear them.
        ...(takesFiles ? {} : { profile: format, cadence }),
      }}
      onClose={onClose}
      onDone={onDone}
    >
      <Field label="Name">
        <input name="name" required maxLength={80} defaultValue={account.name} className={inputClass} />
      </Field>
      <PersonField people={people} defaultValue={account.ownerUserId === null ? '' : String(account.ownerUserId)} />
      <div className="grid gap-4 sm:grid-cols-2">
        {/* Always blank: an empty field leaves the balance alone. */}
        <Field label={isCard ? 'You owe today' : 'Balance today'} hint="Leave it empty to keep the balance as it is.">
          <input name="balance" inputMode="decimal" className={inputClass} />
        </Field>
        <Field label="On">
          <input type="date" name="asOfDate" defaultValue={today} className={inputClass} />
        </Field>
      </div>
      {takesFiles ? (
        <>
          {account.isSimplefinManaged ? null : (
            <Field label="Bank file format" hint={whoTheRowsGoTo(account, person)}>
              <select name="profile" defaultValue={format} className={selectClass}>
                <option value="">Ask when importing</option>
                {formats.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                  </option>
                ))}
                {/* A format that was turned off stays picked, or saving a new name would clear it. */}
                {format !== '' && !formats.some((option) => String(option.id) === format) ? (
                  <option value={format}>{account.importProfileName ?? 'The one used before'} (off)</option>
                ) : null}
              </select>
            </Field>
          )}
          <Field label="Remind me to import">
            <select name="cadence" defaultValue={cadence} className={selectClass}>
              {IMPORT_CADENCE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
              {/* The same for a number of weeks this list does not offer. */}
              {IMPORT_CADENCE_OPTIONS.some((option) => option.value === cadence) ? null : (
                <option value={cadence}>{cadenceLabel(Number(cadence))}</option>
              )}
            </select>
          </Field>
        </>
      ) : null}
    </FormDialog>
  );
}

/** Without a column that says who used the card, everything goes to one person, which nothing else on screen shows. */
function whoTheRowsGoTo(account: AccountRow, person: string): string | undefined {
  const column = account.cardholder?.column ?? null;
  if (column === null) return undefined;
  if (!column) return `This format does not say who used the card, so new transactions go to ${person}.`;
  const linked = account.cardholder?.linked ?? 0;
  return `This format says who used the card. ${linked === 1 ? '1 card has' : `${linked} cards have`} a person.`;
}
