'use client';

import { useCallback, useState } from 'react';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import {
  ReceiptUploader,
  type FilledField,
  type StagedFile,
  type SuggestedFieldsDto,
  type SuggestionSource,
} from '@/components/warranty/ReceiptUploader';
import { categorySelectOptions, type CategoryLike } from '@/lib/category-order';
import { centsToInput, parseAmountToCents } from '@/lib/money';
import { PLACES } from '@/lib/places';
import { TermField } from '../term-field';
import { factWords } from '../words';
import { AddForm, More, NotesField, PersonField, SuggestedInput, useSuggestedFields, type AddFormProps } from './form-parts';

type Often = 'monthly' | 'annual' | 'dates';

export function BillForm({ people, currentUserId, today, prefill, categories }: AddFormProps & { categories: CategoryLike[] }) {
  const [often, setOften] = useState<Often>('monthly');
  const hasDates = often === 'dates';
  const [staged, setStaged] = useState<StagedFile[]>([]);
  const onStagedChange = useCallback((files: StagedFile[]) => setStaged(files), []);
  const fields = useSuggestedFields(
    {
      name: prefill?.store ?? '',
      amount: prefill === null ? '' : centsToInput(prefill.amountCents),
      payee: prefill?.store ?? '',
      charged: prefill?.date ?? '',
      due: '',
    },
    { charged: today },
  );
  const { suggest } = fields;

  // Both dates are kept, so changing "How often" after the read still finds the right one filled.
  const onSuggestions = useCallback(
    (found: SuggestedFieldsDto, source: SuggestionSource = 'receipt'): FilledField[] => {
      const filled: FilledField[] = [];
      if (found.vendor && suggest('payee', found.vendor, source)) filled.push('vendor');
      const charged = found.purchaseDate !== undefined && suggest('charged', found.purchaseDate, source);
      const due = found.dueDate !== undefined && suggest('due', found.dueDate, source);
      if (hasDates ? due : charged) filled.push('date');
      if (found.priceCents !== undefined && suggest('amount', centsToInput(found.priceCents), source)) filled.push('amount');
      return filled;
    },
    [suggest, hasDates],
  );

  const { values } = fields;
  return (
    <AddForm
      title="Add a bill or subscription"
      back={{ href: PLACES.bills.href, label: 'Back to bills' }}
      kind={hasDates ? 'bill' : 'subscription'}
      submitLabel="Add bill"
      prefill={prefill}
      staged={staged}
    >
      <SuggestedInput fields={fields} field="name" label="Name" name="name" required maxLength={200} placeholder="Phone plan" />
      <div className="grid gap-4 sm:grid-cols-2">
        <SuggestedInput
          fields={fields}
          field="amount"
          label="Amount"
          name={hasDates ? 'amountDue' : 'billingAmount'}
          inputMode="decimal"
          required={!hasDates}
          placeholder="45.00"
        />
        <Field label="How often">
          <select value={often} onChange={(event) => setOften(event.target.value as Often)} className={selectClass}>
            <option value="monthly">Monthly</option>
            <option value="annual">Yearly</option>
            <option value="dates">On dates I enter</option>
          </select>
        </Field>
        {hasDates ? (
          <SuggestedInput fields={fields} field="due" label="First due date" name="dueDate" type="date" />
        ) : (
          <SuggestedInput fields={fields} field="charged" label="Last charged on" name="purchaseDate" type="date" required max={today} />
        )}
        {hasDates ? (
          <Field label="Category">
            <select name="categoryId" defaultValue="" className={selectClass}>
              <option value="">None</option>
              {categorySelectOptions(categories, { kind: 'assign', current: null }).map((option) =>
                'options' in option ? (
                  <optgroup key={option.label} label={option.label}>
                    {option.options.map((child) => (
                      <option key={child.value} value={child.value}>
                        {child.label}
                      </option>
                    ))}
                  </optgroup>
                ) : (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ),
              )}
            </select>
          </Field>
        ) : null}
      </div>
      {hasDates ? <input type="hidden" name="purchaseDate" value={today} /> : <input type="hidden" name="billingCycle" value={often} />}
      <More>
        <ReceiptUploader
          onStagedChange={onStagedChange}
          onSuggestions={onSuggestions}
          onPickAmount={(cents) => fields.type('amount', centsToInput(cents))}
          onPickDate={(iso) => fields.type(hasDates ? 'due' : 'charged', iso)}
          dateField={hasDates ? 'dueDate' : 'purchaseDate'}
          inUse={{
            amountCents: parseAmountToCents(values.amount.value) ?? undefined,
            date: (hasDates ? values.due.value : values.charged.value) || undefined,
          }}
          label="Add a photo of the bill"
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <SuggestedInput fields={fields} field="payee" label="Paid to" name="vendor" maxLength={200} />
          <PersonField people={people} currentUserId={currentUserId} />
        </div>
        <TermField words={factWords(hasDates ? 'bill' : 'subscription')} />
        <NotesField />
      </More>
    </AddForm>
  );
}
