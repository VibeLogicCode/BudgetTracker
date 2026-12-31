'use client';

import type { ReactNode } from 'react';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import type { LoanRule } from '@/lib/loans';
import { matchingBlurbForKind, type ItemKind, type LoanDirection } from '@/lib/warranty/constants';
import { DialogButton } from '@/components/ui/DialogButton';
import type { LoanNameState } from '../action-parts';
import { deleteLoanRuleAction, saveLoanRuleAction, undoLoanRuleAction } from '../item-actions';
import { ActionButton, FormDialog, type UndoStep } from '@/components/ui/Said';
import { Part } from './section';

export type AccountOption = { id: number; name: string };

/** Takes a name back with the past payments it linked. Nothing to offer when it linked none. */
export const undoName = ({ found }: LoanNameState): UndoStep | undefined => (found === undefined ? undefined : { action: undoLoanRuleAction, fields: found });

/** Opens the form that says how the bank writes a payment, so its transactions are found without being asked. */
export function AddNameButton({
  itemId,
  kind,
  direction = 'owed',
  accounts,
  children,
}: {
  itemId: number;
  kind: ItemKind;
  direction?: LoanDirection;
  accounts: readonly AccountOption[];
  children: ReactNode;
}) {
  return (
    <DialogButton
      size="sm"
      dialog={(close) => (
        <FormDialog
          dialogId="add-rule-dialog"
          title="Find payments by name"
          description={matchingBlurbForKind(kind, direction)}
          action={saveLoanRuleAction}
          fields={{ itemId }}
          submitLabel="Add name"
          undo={undoName}
          onClose={close}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name contains">
              <input name="merchantContains" required minLength={3} maxLength={120} placeholder="MAPLE AUTO" className={inputClass} />
            </Field>
            <Field label="Account">
              <select name="accountId" defaultValue="" className={selectClass}>
                <option value="">Any account</option>
                {accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {kind === 'loan' ? (
            <label className="flex items-start gap-2.5 text-md text-ink">
              <input type="checkbox" name="backfill" className="mt-1 size-4 shrink-0 accent-accent" />
              <span>
                Look through the last 12 months too
                <span className="block text-sm text-muted">
                  The ones since the newest balance change what is owed. Older ones are in it already.
                </span>
              </span>
            </label>
          ) : null}
        </FormDialog>
      )}
    >
      {children}
    </DialogButton>
  );
}

/** Which transactions are taken as payments without being asked. */
export function Matching({
  itemId,
  kind,
  direction = 'owed',
  rules,
  accounts,
}: {
  itemId: number;
  kind: ItemKind;
  direction?: LoanDirection;
  rules: readonly LoanRule[];
  accounts: readonly AccountOption[];
}) {
  const accountName = (id: number | null) => (id === null ? 'any account' : (accounts.find((account) => account.id === id)?.name ?? 'any account'));
  return (
    <Part
      title={direction === 'owed' ? 'Payments found by name' : 'Money to them, found by name'}
      action={
        <AddNameButton itemId={itemId} kind={kind} direction={direction} accounts={accounts}>
          Add a name
        </AddNameButton>
      }
    >
      {rules.length === 0 ? (
        <p className="text-md text-muted">None yet. {direction === 'owed' ? 'Payments are' : 'It is'} linked by hand from Transactions.</p>
      ) : (
        <ul className="border-y border-line">
          {rules.map((rule) => (
            <li key={rule.id} className="flex items-center gap-3 border-t border-line py-2 first:border-t-0">
              <span className="min-w-0 flex-1">
                <span className="block break-words font-semibold text-ink">{rule.merchantContains}</span>
                <span className="block text-sm text-muted">In {accountName(rule.accountId)}</span>
              </span>
              <ActionButton
                action={removeRule}
                fields={{ id: rule.id, itemId }}
                variant="text"
                className="text-negative"
                ariaLabel={`Delete ${rule.merchantContains}`}
              >
                Delete
              </ActionButton>
            </li>
          ))}
        </ul>
      )}
    </Part>
  );
}

/** This action takes only the form. */
const removeRule: Parameters<typeof ActionButton>[0]['action'] = (_previous, formData) => deleteLoanRuleAction(formData);
