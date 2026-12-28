'use client';

import { Field, inputClass, selectClass } from '@/components/ui/form';
import { Notice } from '@/components/ui/Notice';
import { RowDialog } from '@/components/ui/RowDialog';
import { centsToInput } from '@/lib/money';
import type { LoanDirection } from '@/lib/warranty/constants';
import { recordLoanPaymentAction } from '../item-actions';
import type { PayFrom } from '../mark-paid';
import { FormDialog } from '@/components/ui/Said';

/**
 * A payment the bank never sent: cash, or one from before the first import. It is an ordinary
 * transaction, so budgets and reports see it too, and it can carry any date since the loan started.
 */
export function LoanPaymentDialog({
  itemId,
  direction,
  usualCents,
  startDate,
  from,
  today,
  onClose,
}: {
  itemId: number;
  direction: LoanDirection;
  usualCents: number | null;
  startDate: string;
  from: PayFrom;
  today: string;
  onClose: () => void;
}) {
  if (from.accounts.length === 0) {
    return (
      <RowDialog dialogId="loan-payment-dialog" title="Record a payment" onClose={onClose} maxWidthClassName="max-w-lg">
        <Notice tone="warning">Add a bank or cash account in Settings first. A payment has to come from somewhere.</Notice>
      </RowDialog>
    );
  }
  const lent = direction === 'lent';
  return (
    <FormDialog
      dialogId="loan-payment-dialog"
      title="Record a payment"
      description="For one the bank will not send. It is added to Transactions too."
      action={recordLoanPaymentAction}
      fields={{ itemId }}
      submitLabel="Record"
      onClose={onClose}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={lent ? 'Amount they paid' : 'Amount'}>
          <input name="amount" inputMode="decimal" required defaultValue={centsToInput(usualCents ?? undefined)} className={inputClass} />
        </Field>
        <Field label="Paid on">
          <input type="date" name="paidOn" required min={startDate} max={today} defaultValue={today} className={inputClass} />
        </Field>
        <Field label={lent ? 'Into' : 'From'}>
          <select name="accountId" defaultValue={String(from.accountId ?? from.accounts[0].id)} className={selectClass}>
            {from.accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Note (optional)">
          <input name="note" maxLength={200} className={inputClass} />
        </Field>
      </div>
    </FormDialog>
  );
}
