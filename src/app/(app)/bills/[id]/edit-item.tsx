'use client';

import { useEffect, useRef, useState } from 'react';
import { Field, inputClass, selectClass, textareaClass } from '@/components/ui/form';
import { itemWord, ownTypeName } from '@/lib/item-links';
import { BASIS_HINTS, BASIS_LABELS, BASIS_ORDER } from '@/lib/loans/basis-labels';
import type { InterestBasis } from '@/lib/loans/interest';
import { centsToInput, formatRateBps } from '@/lib/money';
import {
  LOAN_DIRECTIONS,
  LOAN_DIRECTION_LABELS,
  billingAllowedForKind,
  loanFieldsAllowedForKind,
  productFieldsAllowedForKind,
  type LoanDirection,
} from '@/lib/warranty/constants';
import type { WarrantyItemRow } from '@/lib/warranty/items';
import { updateWarrantyAction } from '../item-actions';
import { FormDialog } from '@/components/ui/Said';
import { InterestDayField } from '../interest-day-field';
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
  onClose,
}: {
  item: WarrantyItemRow;
  people: Person[];
  today: string;
  /** The loan was charged at some rate before, even if it has none now. */
  hadRate?: boolean;
  /** Opened to say how the rate is charged. */
  focusRate?: boolean;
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
          <Field label="Who owes" className="sm:col-span-2">
            <select name="loanDirection" value={direction} onChange={(event) => setDirection(event.target.value as LoanDirection)} className={selectClass}>
              {LOAN_DIRECTIONS.map((option) => (
                <option key={option} value={option}>
                  {LOAN_DIRECTION_LABELS[option]}
                </option>
              ))}
            </select>
          </Field>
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
  const [rate, setRate] = useState(oldRate);
  /*
    The commonest basis is offered to a loan that never had one, and is only saved with a rate: a
    monthly rate read as a yearly one is out by twelve, so a person looks at it before it counts.
  */
  const [basis, setBasis] = useState<string>(item.interestRateBasis ?? 'apr_monthly');
  const rateChanged = rate.trim() !== oldRate || basis !== (item.interestRateBasis ?? 'apr_monthly');
  /*
    Interest starts when the money goes out, so only a change needs a day: the one the new rate
    starts, with the days before it left at the old rate or free.
  */
  const isChange = hadRate || item.interestRateBasis !== null || item.interestRateBps === 0;
  const isFree = basis === 'none';
  /*
    The balance this form opened with, never refreshed. A payment can move the stored one while the
    form is open, and a name-only edit must not put the old figure back.
  */
  const [balanceSeed] = useState(centsToInput(item.currentBalanceCents ?? undefined));
  const [balance, setBalance] = useState(balanceSeed);
  const basisField = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (focusRate) basisField.current?.focus();
  }, [focusRate]);

  return (
    <>
      <Field label="Owing" hint="Payments you link take it down from here.">
        <input name="currentBalance" inputMode="decimal" value={balance} onChange={(event) => setBalance(event.target.value)} className={inputClass} />
      </Field>
      <input type="hidden" name="currentBalanceSeed" value={balanceSeed} />
      {/* Today unless somebody says otherwise. It used to open on the last statement's date, and today's
          figure on an old date counts everything linked since then a second time. */}
      {balance.trim() === balanceSeed || balance.trim() === '' ? null : (
        <Field label="The balance is from" hint="Today, or a statement’s own date if you copied it from one.">
          <input type="date" name="balanceAsOfDate" max={today} defaultValue={today} className={inputClass} />
        </Field>
      )}
      <Field label="Original amount">
        <input name="principal" inputMode="decimal" defaultValue={centsToInput(item.principalCents ?? undefined)} className={inputClass} />
      </Field>
      <Field label="Rate, %" hint={isChange ? undefined : 'Interest counts from the day the money goes out.'}>
        <input name="interestRate" inputMode="decimal" value={rate} onChange={(event) => setRate(event.target.value)} className={inputClass} />
      </Field>
      <Field label="How the rate is charged" hint={basis === '' ? undefined : BASIS_HINTS[basis as InterestBasis]} className="sm:col-span-2">
        <select ref={basisField} name="interestRateBasis" value={basis} onChange={(event) => setBasis(event.target.value)} className={selectClass}>
          {rate.trim() === '' ? <option value="">Not set</option> : null}
          {BASIS_ORDER.map((option) => (
            <option key={option} value={option}>
              {BASIS_LABELS[option]}
            </option>
          ))}
        </select>
      </Field>
      {isChange && rateChanged && (isFree || rate.trim() !== '') ? (
        <Field label={isFree ? 'Interest-free from' : 'New rate starts'} hint="Earlier days stay as they were.">
          <input type="date" name="rateEffectiveFrom" defaultValue={today} className={inputClass} />
        </Field>
      ) : null}
      <InterestDayField
        started={started}
        today={today}
        basis={basis}
        charged={!isFree && basis !== '' && Number(rate) > 0}
        day={item.postingDay}
        isNew={!isChange}
      />
    </>
  );
}
