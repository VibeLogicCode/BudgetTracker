'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Answers } from '@/components/ui/Answers';
import { Field, hintClass, inputClass, selectClass, textareaClass } from '@/components/ui/form';
import { itemWord, ownTypeName } from '@/lib/item-links';
import { BASIS_HINTS, BASIS_LABELS, BASIS_ORDER } from '@/lib/loans/basis-labels';
import type { InterestBasis } from '@/lib/loans/interest';
import { centsToInput, formatRateBps } from '@/lib/money';
import { billingAllowedForKind, loanFieldsAllowedForKind, productFieldsAllowedForKind, type LoanDirection } from '@/lib/warranty/constants';
import type { WarrantyItemRow } from '@/lib/warranty/items';
import { updateWarrantyAction } from '../item-actions';
import { FormDialog } from '@/components/ui/Said';
import { InterestDayField } from '../interest-day-field';
import { WHO_OWES, isRate, rateLabel } from '../loan-kinds';
import { TermField } from '../term-field';
import { factWords } from '../words';

export type Person = { id: number; name: string };

/**
 * Everything typed about one bill, loan or warranty. What it is stays as it was made: that decides
 * what every other figure on it means.
 */
export function EditItemDialog({
  item,
  people,
  today,
  hadRate = false,
  focusRate = false,
  payments = 0,
  onClose,
}: {
  item: WarrantyItemRow;
  people: Person[];
  today: string;
  /** The loan was charged at some rate before, even if it has none now. */
  hadRate?: boolean;
  /** Opened to say how the rate is charged. */
  focusRate?: boolean;
  /** How many payments the loan has. Who owes is settled by the first one. */
  payments?: number;
  onClose: () => void;
}) {
  const [direction, setDirection] = useState<LoanDirection>(item.loanDirection);
  const [started, setStarted] = useState(item.purchaseDate);
  const words = factWords(item.kind, direction);
  const isProduct = productFieldsAllowedForKind(item.kind);
  return (
    <FormDialog
      dialogId="edit-item-dialog"
      title={`Edit ${item.name}`}
      action={updateWarrantyAction}
      fields={{ itemId: item.id, transactionId: item.transactionId ?? '', staged: '[]' }}
      submitLabel="Save"
      maxWidthClassName="max-w-2xl"
      onClose={onClose}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" className="sm:col-span-2">
          <input name="name" required maxLength={200} defaultValue={item.name} className={inputClass} />
        </Field>
        <Field label={words.payee}>
          <input name="vendor" maxLength={200} defaultValue={item.vendor ?? ''} className={inputClass} />
        </Field>
        <Field label={words.started}>
          <input type="date" name="purchaseDate" required max={today} value={started} onChange={(event) => setStarted(event.target.value)} className={inputClass} />
        </Field>
        {/* A value another kind left behind stays on the form, or saving would erase it. */}
        {isProduct || item.priceCents !== null ? (
          <Field label="Price">
            <input name="price" inputMode="decimal" defaultValue={centsToInput(item.priceCents ?? undefined)} className={inputClass} />
          </Field>
        ) : null}
        {isProduct || item.model !== null ? (
          <Field label="Model">
            <input name="model" maxLength={200} defaultValue={item.model ?? ''} className={inputClass} />
          </Field>
        ) : null}
        {isProduct || item.serial !== null ? (
          <Field label="Serial number">
            <input name="serial" maxLength={200} defaultValue={item.serial ?? ''} className={inputClass} />
          </Field>
        ) : null}
        {billingAllowedForKind(item.kind) ? (
          <>
            <Field label={item.kind === 'loan' ? 'Payment' : 'Amount'}>
              <input name="billingAmount" inputMode="decimal" defaultValue={centsToInput(item.billingAmountCents ?? undefined)} className={inputClass} />
            </Field>
            <Field label="How often">
              <select name="billingCycle" defaultValue={item.billingCycle ?? ''} className={selectClass}>
                <option value="">Not set</option>
                <option value="monthly">Monthly</option>
                <option value="annual">Yearly</option>
              </select>
            </Field>
          </>
        ) : null}
        {loanFieldsAllowedForKind(item.kind) || item.loanDirection !== 'owed' ? (
          <WhoOwes value={direction} onPick={setDirection} isLocked={payments > 0} />
        ) : null}
        {loanFieldsAllowedForKind(item.kind) ? <LoanFields item={item} today={today} started={started || item.purchaseDate} hadRate={hadRate} focusRate={focusRate} /> : null}
        <TermField words={words} months={item.warrantyMonths} isLifetime={item.isLifetime} className="sm:col-span-2" />
        <Field label="Person">
          <select name="ownerUserId" defaultValue={String(item.ownerUserId)} className={selectClass}>
            {people.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Notes" className="sm:col-span-2">
          <textarea name="notes" maxLength={2000} rows={3} defaultValue={item.notes ?? ''} className={textareaClass} />
        </Field>
      </div>
      {ownTypeName(item.typeName, item.kind) === null ? null : (
        <p className="text-sm text-muted">
          Filed as {item.typeName}. To make it something other than a {itemWord(item.kind).toLowerCase()}, delete it and add it again.
        </p>
      )}
    </FormDialog>
  );
}

function WhoOwes({ value, onPick, isLocked }: { value: LoanDirection; onPick: (value: LoanDirection) => void; isLocked: boolean }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5 sm:col-span-2">
      <fieldset disabled={isLocked} aria-describedby={isLocked ? id : undefined} className="min-w-0 disabled:opacity-60">
        <Answers label="Who owes" options={WHO_OWES} value={value} onPick={isLocked ? () => undefined : onPick} />
      </fieldset>
      {isLocked ? (
        <p id={id} className={hintClass}>
          Cannot change once there are payments on it.
        </p>
      ) : null}
      {/* Outside the fieldset: nothing in a disabled one is sent, and the save reads that as "We owe". */}
      <input type="hidden" name="loanDirection" value={value} />
    </div>
  );
}

function LoanFields({
  item,
  today,
  started,
  hadRate,
  focusRate,
}: {
  item: WarrantyItemRow;
  today: string;
  started: string;
  hadRate: boolean;
  focusRate: boolean;
}) {
  const oldRate = item.interestRateBps === null ? '' : formatRateBps(item.interestRateBps);
  const oldBasis = item.interestRateBasis ?? '';
  const [rate, setRate] = useState(oldRate);
  const [basis, setBasis] = useState<InterestBasis | ''>(oldBasis);
  /*
    A first rate counts from the start of the loan unless a person says it was free until some day. A
    changed one needs a day of its own, with the days before it left at the old rate or free.
  */
  const isChange = hadRate || item.interestRateBasis !== null || item.interestRateBps === 0;
  const isFree = basis === 'none';
  const hasRate = isRate(rate);
  const charges = hasRate && !isFree;
  const changed = rate.trim() !== oldRate || basis !== oldBasis;
  // Cleared, or typed as 0, a rate that was charged ends on a day too.
  const hasNewTerms = changed && (charges || isFree || hadRate || oldBasis !== '');
  // Null until a person picks a day: it goes along with the start of the loan.
  const [countsFrom, setCountsFrom] = useState<string | null>(null);
  function typeRate(typed: string): void {
    setRate(typed);
    // "No interest" is no way to charge a rate, and nobody's is guessed: the list asks again.
    if (isFree && isRate(typed)) setBasis('');
    if (basis === '' && oldBasis === 'none' && !isRate(typed)) setBasis('none');
  }
  const basisField = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (focusRate) basisField.current?.focus();
  }, [focusRate]);

  return (
    <>
      <p className="text-sm text-muted sm:col-span-2">To change what is owed, use Check the balance on the loan’s page.</p>
      <Field label="Original amount">
        <input name="principal" inputMode="decimal" defaultValue={centsToInput(item.principalCents ?? undefined)} className={inputClass} />
      </Field>
      <Field label={rateLabel(basis)}>
        <input name="interestRate" inputMode="decimal" value={rate} onChange={(event) => typeRate(event.target.value)} className={inputClass} />
      </Field>
      <Field label="How the rate is charged" hint={basis === '' ? 'The statement or the agreement says which.' : BASIS_HINTS[basis]} className="sm:col-span-2">
        {/* Never picked for anybody: a monthly rate read as a yearly one is out by twelve. */}
        <select
          ref={basisField}
          name="interestRateBasis"
          required={hasRate}
          value={basis}
          onChange={(event) => setBasis(event.target.value as InterestBasis | '')}
          className={selectClass}
        >
          {basis === '' || rate.trim() === '' ? <option value="">Not set</option> : null}
          {BASIS_ORDER.map((option) => (
            <option key={option} value={option}>
              {BASIS_LABELS[option]}
            </option>
          ))}
        </select>
      </Field>
      {isChange && hasNewTerms ? (
        <Field label={charges ? 'New rate starts' : 'Interest-free from'} hint="Earlier days stay as they were.">
          <input type="date" name="rateEffectiveFrom" max={today} defaultValue={today} className={inputClass} />
        </Field>
      ) : null}
      {!isChange && charges ? (
        <Field label="Interest counts from" hint="Pick a later day if it was free until then.">
          <input
            type="date"
            name="rateEffectiveFrom"
            required
            min={started}
            max={today}
            value={countsFrom ?? started}
            onChange={(event) => setCountsFrom(event.target.value)}
            className={inputClass}
          />
        </Field>
      ) : null}
      <InterestDayField
        started={started}
        today={today}
        charged={charges && basis !== ''}
        day={item.postingDay}
        usual={!isChange && basis === 'apr_daily' ? 'first' : 'start'}
      />
    </>
  );
}
