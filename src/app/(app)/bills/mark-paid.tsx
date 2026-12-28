'use client';

import { useState } from 'react';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { formatCents } from '@/lib/money';
import { DialogButton } from '@/components/ui/DialogButton';
import { markBillPaidAction, undoBillPaidAction, type PayState } from './pay-actions';
import { FormDialog } from '@/components/ui/Said';

/** What the dialog needs from the page: the accounts a payment can come from, and the one used last. */
export interface PayFrom {
  accounts: readonly { id: number; name: string }[];
  accountId: number | null;
  /** Only the bill's owner or an admin may add a transaction in the owner's name. */
  mayAdd: boolean;
}

export interface DueNow {
  installmentId: number;
  name: string;
  amountCents: number;
}

export function MarkPaidButton({ due, from, today, className = '' }: { due: DueNow; from: PayFrom; today: string; className?: string }) {
  return (
    <DialogButton
      size="sm"
      className={`shrink-0 ${className}`.trim()}
      ariaLabel={`Mark paid: ${due.name}`}
      dialog={(close) => <MarkPaidDialog due={due} from={from} today={today} onClose={close} />}
    >
      Mark paid
    </DialogButton>
  );
}

function MarkPaidDialog({ due, from, today, onClose }: { due: DueNow; from: PayFrom; today: string; onClose: () => void }) {
  const [add, setAdd] = useState(false);
  const mayAdd = from.mayAdd && from.accounts.length > 0;
  const first = from.accounts.find((account) => account.id === from.accountId) ?? from.accounts[0];
  return (
    <FormDialog<PayState>
      dialogId="mark-paid-dialog"
      title={`Mark ${due.name} paid`}
      action={markBillPaidAction}
      fields={{ installmentId: due.installmentId }}
      submitLabel="Mark paid"
      undo={(result) => ({
        action: undoBillPaidAction,
        fields: { installmentId: result.installmentId ?? due.installmentId, ...(result.txnId === undefined ? {} : { txnId: result.txnId }) },
      })}
      onClose={onClose}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Paid on">
          <input type="date" name="paidOn" required max={today} defaultValue={today} className={inputClass} />
        </Field>
        {add ? (
          <Field label="From">
            <select name="accountId" defaultValue={first?.id} className={selectClass}>
              {from.accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
      </div>
      {mayAdd ? (
        <label className="flex items-start gap-2.5 text-md text-ink">
          <input
            type="checkbox"
            name="addTransaction"
            checked={add}
            onChange={(event) => setAdd(event.target.checked)}
            className="mt-1 size-4 shrink-0 accent-accent"
          />
          <span>Also add a {formatCents(due.amountCents)} transaction. Leave this off if the bank will send it.</span>
        </label>
      ) : null}
    </FormDialog>
  );
}

