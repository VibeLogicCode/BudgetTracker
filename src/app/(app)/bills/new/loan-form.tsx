'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Answers } from '@/components/ui/Answers';
import { Field, hintClass, inputClass, labelClass, selectClass } from '@/components/ui/form';
import { ReceiptUploader, type StagedFile } from '@/components/warranty/ReceiptUploader';
import { BASIS_HINTS, BASIS_LABELS, BASIS_ORDER } from '@/lib/loans/basis-labels';
import type { InterestBasis } from '@/lib/loans/interest';
import { PLACES } from '@/lib/places';
import type { LoanDirection } from '@/lib/warranty/constants';
import { InterestDayField } from '../interest-day-field';
import { LOAN_KINDS, WHO_OWES, isRate, rateLabel, type LoanKind } from '../loan-kinds';
import { TermField } from '../term-field';
import { factWords } from '../words';
import { AddForm, More, NotesField, PersonField, type AddFormProps } from './form-parts';

export function LoanForm({ people, currentUserId, today, prefill }: AddFormProps) {
  const [staged, setStaged] = useState<StagedFile[]>([]);
  const onStagedChange = useCallback((files: StagedFile[]) => setStaged(files), []);
  const [direction, setDirection] = useState<LoanDirection>('owed');
  const [rate, setRate] = useState('');
  const [payment, setPayment] = useState('');
  /* Each of these is null until a person says so themselves, and follows the answers above it until then. */
  const [pickedKind, setPickedKind] = useState<LoanKind | null>(null);
  const [pickedBasis, setPickedBasis] = useState<InterestBasis | null>(null);
  const [typedOn, setTypedOn] = useState<string | null>(null);
  const [typedStart, setTypedStart] = useState<string | null>(null);

  const words = factWords('loan', direction);
  const lent = direction === 'lent';
  const kindValue = pickedKind ?? (lent ? 'people' : null);
  const kind = LOAN_KINDS.find((option) => option.value === kindValue);
  const byPayment = kind?.byPayment ?? false;
  const basis = pickedBasis ?? kind?.basis ?? '';
  // Today is no answer to when the last payment was.
  const on = typedOn ?? (byPayment ? '' : (prefill?.date ?? today));
  const started = typedStart ?? on;
  const hasRate = isRate(rate);

  /* A rate read the wrong way is out by up to twelve times, so nobody's is guessed: the browser stops the
     save at the rate, which is always in sight, and not at the list, which is folded away. */
  const needsKind = hasRate && basis === '';
  const rateField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    rateField.current?.setCustomValidity(needsKind ? 'Pick what kind of loan it is first.' : '');
  }, [needsKind]);

  return (
    <AddForm
      title="Add a loan"
      back={{ href: PLACES.loans.href, label: 'Back to loans' }}
      kind="loan"
      submitLabel="Add loan"
      prefill={prefill}
      staged={staged}
    >
      <Answers label="Who owes" options={WHO_OWES} value={direction} onPick={setDirection} />
      <input type="hidden" name="loanDirection" value={direction} />
      <Field label="Name">
        <input name="name" required maxLength={200} placeholder={lent ? 'Loan to Riley' : 'Line of credit'} className={inputClass} />
      </Field>
      <KindField
        value={kindValue}
        onPick={setPickedKind}
        note={
          needsKind
            ? 'Pick one, so the interest is worked out right.'
            : kind !== undefined && basis !== kind.basis
              ? 'The rate is still charged the way you set under More.'
              : null
        }
      />
      <div className="flex flex-col gap-1.5">
        {/* Lined up at the foot: on a phone the first name takes two lines. */}
        <div className="grid grid-cols-2 items-end gap-4">
          <Field label={byPayment ? `Owed after ${lent ? 'their' : 'your'} last payment` : 'Owed now'} className="min-w-0">
            <input name="currentBalance" inputMode="decimal" required placeholder="5000.00" className={inputClass} />
          </Field>
          <Field label={byPayment ? 'Date of that payment' : 'On'} className="min-w-0">
            <input type="date" name="balanceAsOfDate" required max={today} value={on} onChange={(event) => setTypedOn(event.target.value)} className={inputClass} />
          </Field>
        </div>
        {byPayment ? <p className={hintClass}>No payment yet? Use the amount and the day the loan started.</p> : null}
      </div>
      <Field label={rateLabel(basis)} hint="Empty if there is none.">
        <input ref={rateField} name="interestRate" inputMode="decimal" placeholder="6.5" value={rate} onChange={(event) => setRate(event.target.value)} className={inputClass} />
      </Field>
      <InterestDayField
        started={started || today}
        paidOn={byPayment ? on : undefined}
        today={today}
        charged={hasRate && basis !== '' && basis !== 'none'}
        usual={byPayment ? 'paid' : basis === 'apr_daily' || kind !== undefined ? 'first' : 'start'}
      />
      <More>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Original amount" hint="Shows how much is paid off.">
            <input name="principal" inputMode="decimal" className={inputClass} />
          </Field>
          <Field label="Payment each month">
            <input name="billingAmount" inputMode="decimal" placeholder="150.00" value={payment} onChange={(event) => setPayment(event.target.value)} className={inputClass} />
          </Field>
          <Field label={words.started} hint="You can add payments from this day on.">
            <input
              type="date"
              name="purchaseDate"
              // It only waits for the same day as the balance, which stops the save by itself.
              required={on !== ''}
              max={on || today}
              value={started}
              onChange={(event) => setTypedStart(event.target.value)}
              // The browser cannot point at a field that is folded away, and would stop the save without a word.
              onInvalid={(event) => event.currentTarget.closest('details')?.setAttribute('open', '')}
              className={inputClass}
            />
          </Field>
          <Field label={words.payee}>
            <input name="vendor" maxLength={200} defaultValue={prefill?.store ?? ''} className={inputClass} />
          </Field>
        </div>
        {payment.trim() === '' ? null : <input type="hidden" name="billingCycle" value="monthly" />}
        <Field label="How the rate is charged" hint={basis === '' ? 'The kind of loan sets this. Change it if your agreement says otherwise.' : BASIS_HINTS[basis]}>
          <select
            // Without a rate only "no interest" is an answer worth sending.
            name={rate.trim() !== '' || basis === 'none' ? 'interestRateBasis' : undefined}
            value={basis}
            onChange={(event) => {
              const next = event.target.value as InterestBasis | '';
              // Set back to the kind's own way, it goes along with the kind again.
              setPickedBasis(next === '' || next === kind?.basis ? null : next);
            }}
            className={selectClass}
          >
            {kind === undefined ? <option value="">Not set</option> : null}
            {BASIS_ORDER.map((option) => (
              <option key={option} value={option}>
                {BASIS_LABELS[option]}
              </option>
            ))}
          </select>
        </Field>
        <PersonField people={people} currentUserId={currentUserId} />
        <TermField words={words} />
        <ReceiptUploader onStagedChange={onStagedChange} label="Add a statement or the agreement" />
        <NotesField />
      </More>
    </AddForm>
  );
}

function KindField({ value, onPick, note }: { value: LoanKind | null; onPick: (value: LoanKind) => void; note: string | null }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <span id={id} className={labelClass}>
        What kind of loan
      </span>
      <div role="group" aria-labelledby={id} aria-describedby={`${id}-note`} className="grid grid-cols-2 gap-2">
        {LOAN_KINDS.map((option) => {
          const on = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={on}
              onClick={() => onPick(option.value)}
              className={`min-h-11 min-w-0 rounded-sm border px-2 py-1.5 text-sm font-semibold ${
                on ? 'border-accent-text bg-accent-soft text-accent-soft-fg' : 'border-field-border bg-surface text-ink hover:bg-surface-2'
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>
      <p id={`${id}-note`} role="status" className={`${hintClass} empty:hidden`}>
        {note}
      </p>
    </div>
  );
}
