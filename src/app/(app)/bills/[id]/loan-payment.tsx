'use client';

import { useState } from 'react';
import { Answers } from '@/components/ui/Answers';
import { buttonClass } from '@/components/ui/Button';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { Notice } from '@/components/ui/Notice';
import { RowDialog } from '@/components/ui/RowDialog';
import { FormDialog } from '@/components/ui/Said';
import { dayLabel, isIsoDate } from '@/lib/dates';
import type { ItemLedgerRow } from '@/lib/loans';
import { centsToInput, parseAmountToCents } from '@/lib/money';
import { isLoanRepayment, type LoanDirection } from '@/lib/warranty/constants';
// Relative: tests/ops/client-bundle.test.ts follows a '@/' value import into the database.
import { changeLoanPaymentAction, recordLoanPaymentAction } from '../loan-actions';
import { money, previewWords } from '../loan-words';
import type { PayFrom } from '../mark-paid';
import { EffectBox } from './effect-box';
import { useLoanFigures } from './use-loan-figures';

type What = 'payment' | 'more';
const WHAT: Record<LoanDirection, readonly { value: What; label: string }[]> = {
  lent: [
    { value: 'payment', label: 'They paid' },
    { value: 'more', label: 'You lent more' },
  ],
  owed: [
    { value: 'payment', label: 'A payment' },
    { value: 'more', label: 'You borrowed more' },
  ],
};

/**
 * Money that moved on a loan and that no bank will send: cash, or one from before the first import. It is an
 * ordinary transaction, so budgets and reports see it too. The same form changes one that was typed in here.
 */
export function LoanPaymentDialog({
  itemId,
  direction,
  owingCents,
  usualCents,
  startDate,
  balanceDays,
  from,
  change,
  today,
  onClose,
}: {
  itemId: number;
  direction: LoanDirection;
  /** Everything owed today, interest so far included. */
  owingCents: number | null;
  usualCents: number | null;
  startDate: string;
  /** The days a balance was typed in for. */
  balanceDays: readonly string[];
  from: PayFrom;
  /** The payment to change, when it is not a new one. */
  change?: ItemLedgerRow;
  today: string;
  onClose: () => void;
}) {
  const [what, setWhat] = useState<What>(change === undefined || isLoanRepayment(direction, change.amountCents) ? 'payment' : 'more');
  const [amount, setAmount] = useState(centsToInput(change === undefined ? (usualCents ?? undefined) : Math.abs(change.wholeCents)));
  const [paidOn, setPaidOn] = useState(change?.date ?? today);
  const [inBalance, setInBalance] = useState(change !== undefined && !change.afterBalance);

  const cents = Math.abs(parseAmountToCents(amount.trim()) ?? 0);
  const dayIsRight = isIsoDate(paidOn) && paidOn >= startDate && paidOn <= today;
  const onBalanceDay = balanceDays.includes(paidOn);
  const after = !(onBalanceDay && inBalance);
  const figures = useLoanFigures(
    itemId,
    cents === 0 || !dayIsRight ? null : new URLSearchParams({ asOf: paidOn, cents: String(cents), what, after: after ? '1' : '0', ...(change === undefined ? {} : { without: String(change.txnId) }) }).toString(),
  );

  const title = change === undefined ? 'Record a payment' : 'Change this payment';
  if (from.accounts.length === 0) {
    return (
      <RowDialog dialogId="loan-payment-dialog" title={title} onClose={onClose} maxWidthClassName="max-w-lg">
        <Notice tone="warning">Add a bank or cash account in Settings first. A payment has to come from somewhere.</Notice>
      </RowDialog>
    );
  }
  const accountId = from.accounts.some((account) => account.id === change?.accountId) ? change?.accountId : (from.accountId ?? from.accounts[0]!.id);
  return (
    <FormDialog
      dialogId="loan-payment-dialog"
      title={title}
      description={change === undefined ? 'For one the bank will not send. It is added to Transactions too.' : 'It changes in Transactions too.'}
      action={change === undefined ? recordLoanPaymentAction : changeLoanPaymentAction}
      fields={{ itemId, what, ...(change === undefined ? {} : { txnId: change.txnId }) }}
      submitLabel="Save payment"
      onClose={onClose}
    >
      <Answers label="What happened" options={WHAT[direction]} value={what} onPick={setWhat} />
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col items-start gap-1">
          <Field label="How much" className="w-full">
            <input name="amount" inputMode="decimal" required value={amount} onChange={(event) => setAmount(event.target.value)} className={inputClass} />
          </Field>
          {/* What a loan takes to be paid off has interest in it, and nobody types that from memory. */}
          {what === 'payment' && change === undefined && owingCents !== null && owingCents > 0 && cents !== owingCents && paidOn === today ? (
            <button type="button" onClick={() => setAmount(centsToInput(owingCents))} className={buttonClass('text', 'sm', '-ml-2')}>
              All of it, {money(owingCents)}
            </button>
          ) : null}
        </div>
        <Field label="Date">
          <input type="date" name="paidOn" required min={startDate} max={today} value={paidOn} onChange={(event) => setPaidOn(event.target.value)} className={inputClass} />
        </Field>
        <Field label="Account">
          <select name="accountId" defaultValue={String(accountId)} className={selectClass}>
            {from.accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Note (optional)">
          <input name="note" maxLength={200} defaultValue={change?.notes ?? ''} className={inputClass} />
        </Field>
      </div>
      {onBalanceDay ? (
        <label className="flex min-h-11 items-center gap-2.5 text-md text-ink sm:min-h-0">
          <input type="checkbox" name="inBalance" checked={inBalance} onChange={(event) => setInBalance(event.target.checked)} className="size-4 shrink-0 accent-accent" />
          Already in the balance of {dayLabel(paidOn, today)}
        </label>
      ) : null}
      {owingCents === null ? null : (
        <EffectBox words={figures?.preview == null ? null : previewWords(figures.preview, { amountCents: cents, isPayment: what === 'payment', date: paidOn, today })} />
      )}
    </FormDialog>
  );
}
