'use client';

import { useCallback, useState } from 'react';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { ReceiptUploader, type StagedFile } from '@/components/warranty/ReceiptUploader';
import { BASIS_HINTS, BASIS_LABELS, BASIS_ORDER } from '@/lib/loans/basis-labels';
import type { InterestBasis } from '@/lib/loans/interest';
import { PLACES } from '@/lib/places';
import { LOAN_DIRECTIONS, LOAN_DIRECTION_LABELS, type LoanDirection } from '@/lib/warranty/constants';
import { InterestDayField } from '../interest-day-field';
import { TermField } from '../term-field';
import { factWords } from '../words';
import { AddForm, More, NotesField, PersonField, type AddFormProps } from './form-parts';

export function LoanForm({ people, currentUserId, today, prefill }: AddFormProps) {
  const [staged, setStaged] = useState<StagedFile[]>([]);
  const onStagedChange = useCallback((files: StagedFile[]) => setStaged(files), []);
  const [direction, setDirection] = useState<LoanDirection>('owed');
  const [rate, setRate] = useState('');
  const [basis, setBasis] = useState<InterestBasis>('apr_monthly');
  const [payment, setPayment] = useState('');
  const [started, setStarted] = useState(prefill?.date ?? today);
  const words = factWords('loan', direction);
  const lent = direction === 'lent';

  return (
    <AddForm
      title="Add a loan"
      back={{ href: PLACES.loans.href, label: 'Back to loans' }}
      kind="loan"
      submitLabel="Add loan"
      prefill={prefill}
      staged={staged}
    >
      <Field label="Name">
        <input name="name" required maxLength={200} placeholder="Line of credit" className={inputClass} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={lent ? 'Owed to you today' : 'Owing today'}>
          <input name="currentBalance" inputMode="decimal" required placeholder="5000.00" className={inputClass} />
        </Field>
        <Field label="Payment each month">
          <input
            name="billingAmount"
            inputMode="decimal"
            placeholder="150.00"
            value={payment}
            onChange={(event) => setPayment(event.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Rate, %">
          <input name="interestRate" inputMode="decimal" placeholder="6.5" value={rate} onChange={(event) => setRate(event.target.value)} className={inputClass} />
        </Field>
      </div>
      {payment.trim() === '' ? null : <input type="hidden" name="billingCycle" value="monthly" />}
      {/* Asked as soon as there is a rate: a mortgage and a car loan charge the same rate differently. */}
      {rate.trim() === '' ? null : (
        <Field label="How the rate is charged" hint={BASIS_HINTS[basis]}>
          <select name="interestRateBasis" value={basis} onChange={(event) => setBasis(event.target.value as InterestBasis)} className={selectClass}>
            {BASIS_ORDER.map((option) => (
              <option key={option} value={option}>
                {BASIS_LABELS[option]}
              </option>
            ))}
          </select>
        </Field>
      )}
      <InterestDayField started={started || today} today={today} basis={basis} charged={basis !== 'none' && Number(rate) > 0} isNew />
      <More>
        <Field label="Who owes">
          <select name="loanDirection" value={direction} onChange={(event) => setDirection(event.target.value as LoanDirection)} className={selectClass}>
            {LOAN_DIRECTIONS.map((option) => (
              <option key={option} value={option}>
                {LOAN_DIRECTION_LABELS[option]}
              </option>
            ))}
          </select>
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={words.payee}>
            <input name="vendor" maxLength={200} defaultValue={prefill?.store ?? ''} className={inputClass} />
          </Field>
          <Field label="Original amount" hint="Shows how much is paid off.">
            <input name="principal" inputMode="decimal" className={inputClass} />
          </Field>
          <Field label={words.started}>
            <input type="date" name="purchaseDate" required max={today} value={started} onChange={(event) => setStarted(event.target.value)} className={inputClass} />
          </Field>
          <Field label="The balance is from" hint="A statement’s own date, if you copied it from one.">
            <input type="date" name="balanceAsOfDate" max={today} defaultValue={today} className={inputClass} />
          </Field>
          <PersonField people={people} currentUserId={currentUserId} />
        </div>
        <TermField words={words} />
        <ReceiptUploader onStagedChange={onStagedChange} label="Add a statement or the agreement" />
        <NotesField />
      </More>
    </AddForm>
  );
}
