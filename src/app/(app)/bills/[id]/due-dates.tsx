'use client';

import { useCallback, useRef, useState } from 'react';
import Link from 'next/link';
import { Field, inputClass } from '@/components/ui/form';
import {
  ReceiptUploader,
  type FilledField,
  type StagedFile,
  type SuggestedFieldsDto,
} from '@/components/warranty/ReceiptUploader';
import { dayLabel } from '@/lib/dates';
import { centsToInput, formatCents, parseAmountToCents } from '@/lib/money';
import { transactionsHref } from '@/lib/transaction-links';
import type { InstallmentRow } from '@/lib/warranty/installments';
import { DialogButton } from '@/components/ui/DialogButton';
import { addInstallmentAction, editInstallmentAction, removeInstallmentAction, setInstallmentPaidAction } from '../item-actions';
import { MarkPaidButton, type PayFrom } from '../mark-paid';
import { FormDialog } from '@/components/ui/Said';
import { stagedField } from '../staged';

/** What is due and when, for a bill with its own dates. */
export function DueDates({
  itemId,
  name,
  rows,
  mayPay,
  from,
  today,
}: {
  itemId: number;
  name: string;
  rows: readonly InstallmentRow[];
  /** Off for an old item of another kind that still holds dates: they can be read, unmarked and deleted. */
  mayPay: boolean;
  from: PayFrom;
  today: string;
}) {
  if (rows.length === 0) return <p className="border-y border-line py-3.5 text-md text-muted">No due dates yet.</p>;
  return (
    <ul className="border-y border-line">
      {rows.map((row) => {
        const day = dayLabel(row.dueDate, today);
        return (
          <li
            key={row.id}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-t border-line py-2.5 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_auto_6.5rem]"
          >
            <span className="min-w-0">
              <span className="block font-semibold text-ink">{day}</span>
              <Status row={row} today={today} />
            </span>
            <b className="tabnum text-right font-semibold text-ink sm:order-last">{formatCents(row.amountCents)}</b>
            <span className="col-span-2 flex items-center gap-1 sm:col-span-1">
              {row.paidAt === null && mayPay ? (
                <MarkPaidButton due={{ installmentId: row.id, name: `${name}, ${day}`, amountCents: row.amountCents }} from={from} today={today} />
              ) : null}
              <DialogButton
                variant="text"
                size="sm"
                ariaLabel={`Edit the due date ${day}`}
                dialog={(close) => <EditDueDate itemId={itemId} row={row} day={day} onClose={close} />}
              >
                Edit
              </DialogButton>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function Status({ row, today }: { row: InstallmentRow; today: string }) {
  if (row.paidAt === null) {
    if (row.state === 'overdue') return <span className="block text-sm font-semibold text-negative">Late</span>;
    return row.state === 'due_soon' ? <span className="block text-sm font-semibold text-warning">Due soon</span> : null;
  }
  const txn = row.paidTxn;
  if (txn === null) return <span className="block text-sm text-muted">Marked paid</span>;
  const gap = Math.abs(txn.amountCents) - row.amountCents;
  return (
    <span className="block text-sm break-words text-muted">
      Paid {dayLabel(txn.date, today)} by{' '}
      <Link
        href={transactionsHref({ range: null, person: null }, { kind: 'merchant', merchant: txn.description })}
        className="underline-offset-3 hover:text-accent-text hover:underline"
      >
        {txn.description}
      </Link>
      {gap === 0 ? null : `, ${formatCents(Math.abs(gap))} ${gap > 0 ? 'more' : 'less'} than this`}
    </span>
  );
}

/** A paid date is a record of what happened, so it is unmarked before it can be changed or deleted. */
function EditDueDate({ itemId, row, day, onClose }: { itemId: number; row: InstallmentRow; day: string; onClose: () => void }) {
  const [asking, setAsking] = useState(false);
  const fields = { id: row.id, itemId };
  if (asking) {
    return (
      <FormDialog
        dialogId="delete-due-date-dialog"
        title={`Delete the due date ${day}?`}
        description="This cannot be undone."
        action={removeInstallmentAction}
        fields={fields}
        submitLabel="Delete"
        danger
        onClose={onClose}
      />
    );
  }
  if (row.paidAt !== null) {
    return (
      <FormDialog
        dialogId="unmark-due-date-dialog"
        title={`${day} is marked paid`}
        description={
          row.paidTxn === null
            ? 'Mark it as not paid to change or delete it.'
            : 'Mark it as not paid to change or delete it. The transaction that paid it stays in Transactions.'
        }
        action={setInstallmentPaidAction}
        fields={{ ...fields, paid: 'false' }}
        submitLabel="Mark as not paid"
        onClose={onClose}
      />
    );
  }
  return (
    <FormDialog
      dialogId="edit-due-date-dialog"
      title={`Edit ${day}`}
      action={editInstallmentAction}
      fields={fields}
      submitLabel="Save"
      extra={{ label: 'Delete…', onSelect: () => setAsking(true) }}
      onClose={onClose}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Due">
          <input type="date" name="dueDate" required defaultValue={row.dueDate} className={inputClass} />
        </Field>
        <Field label="Amount">
          <input name="amount" inputMode="decimal" required defaultValue={centsToInput(row.amountCents)} className={inputClass} />
        </Field>
      </div>
    </FormDialog>
  );
}

/** Adds a date, from a photo of the bill or typed. The photo is kept with the bill. */
export function AddDueDateDialog({ itemId, onClose }: { itemId: number; onClose: () => void }) {
  const [staged, setStaged] = useState<StagedFile[]>([]);
  const onStagedChange = useCallback((files: StagedFile[]) => setStaged(files), []);
  const [dueDate, setDueDate] = useState('');
  const [amount, setAmount] = useState('');
  // A read can finish after a person has typed: what they typed stays.
  const typed = useRef({ dueDate: false, amount: false });

  const onSuggestions = useCallback((found: SuggestedFieldsDto): FilledField[] => {
    const filled: FilledField[] = [];
    if (found.priceCents !== undefined && !typed.current.amount) {
      setAmount(centsToInput(found.priceCents));
      filled.push('amount');
    }
    if (found.dueDate !== undefined && !typed.current.dueDate) {
      setDueDate(found.dueDate);
      filled.push('date');
    }
    return filled;
  }, []);

  const typeAmount = (value: string) => {
    typed.current.amount = true;
    setAmount(value);
  };
  const typeDate = (value: string) => {
    typed.current.dueDate = true;
    setDueDate(value);
  };

  return (
    <FormDialog
      dialogId="add-due-date-dialog"
      title="Add a due date"
      description="Choose a photo of the bill, or type it from the bill."
      action={addInstallmentAction}
      fields={{ itemId, staged: stagedField(staged) }}
      submitLabel="Add due date"
      onClose={onClose}
    >
      <ReceiptUploader
        onStagedChange={onStagedChange}
        onSuggestions={onSuggestions}
        onPickAmount={(cents) => typeAmount(centsToInput(cents))}
        onPickDate={typeDate}
        dateField="dueDate"
        inUse={{ amountCents: parseAmountToCents(amount) ?? undefined, date: dueDate || undefined }}
        label="Choose the bill"
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Due">
          <input type="date" name="dueDate" required value={dueDate} onChange={(event) => typeDate(event.target.value)} className={inputClass} />
        </Field>
        <Field label="Amount">
          <input name="amount" inputMode="decimal" required value={amount} onChange={(event) => typeAmount(event.target.value)} className={inputClass} />
        </Field>
      </div>
    </FormDialog>
  );
}
