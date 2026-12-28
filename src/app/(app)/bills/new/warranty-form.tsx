'use client';

import { useCallback, useState } from 'react';
import { Field, inputClass } from '@/components/ui/form';
import {
  ReceiptUploader,
  type FilledField,
  type StagedFile,
  type SuggestedFieldsDto,
  type SuggestionSource,
} from '@/components/warranty/ReceiptUploader';
import { dayLabel, isIsoDate } from '@/lib/dates';
import { centsToInput, parseAmountToCents } from '@/lib/money';
import { PLACES } from '@/lib/places';
import { computeExpiryDate } from '@/lib/warranty/expiry';
import { TermField } from '../term-field';
import { factWords } from '../words';
import { AddForm, More, NotesField, PersonField, SuggestedInput, useSuggestedFields, type AddFormProps } from './form-parts';

export function WarrantyForm({ people, currentUserId, today, prefill }: AddFormProps) {
  const [staged, setStaged] = useState<StagedFile[]>([]);
  const onStagedChange = useCallback((files: StagedFile[]) => setStaged(files), []);
  const fields = useSuggestedFields({
    store: prefill?.store ?? '',
    bought: prefill?.date ?? '',
    price: prefill === null ? '' : centsToInput(prefill.amountCents),
  });
  const { suggest } = fields;
  const [term, setTerm] = useState({ months: '', isLifetime: false });

  const onSuggestions = useCallback(
    (found: SuggestedFieldsDto, source: SuggestionSource = 'receipt'): FilledField[] => {
      const filled: FilledField[] = [];
      if (found.vendor && suggest('store', found.vendor, source)) filled.push('vendor');
      if (found.purchaseDate && suggest('bought', found.purchaseDate, source)) filled.push('date');
      if (found.priceCents !== undefined && suggest('price', centsToInput(found.priceCents), source)) filled.push('amount');
      return filled;
    },
    [suggest],
  );

  const bought = fields.values.bought.value;
  const months = /^[1-9]\d*$/.test(term.months) ? Number(term.months) : null;
  const ends = months === null || !isIsoDate(bought) ? null : computeExpiryDate({ purchaseDate: bought, warrantyMonths: months, isLifetime: false });

  return (
    <AddForm
      title="Add a warranty"
      intro="Start with a photo of the receipt and the rest fills itself in."
      back={{ href: PLACES.warranties.href, label: 'Back to warranties' }}
      kind="warranty"
      submitLabel="Add warranty"
      prefill={prefill}
      staged={staged}
    >
      <ReceiptUploader
        onStagedChange={onStagedChange}
        onSuggestions={onSuggestions}
        onPickAmount={(cents) => fields.type('price', centsToInput(cents))}
        onPickDate={(iso) => fields.type('bought', iso)}
        dateField="purchaseDate"
        inUse={{ amountCents: parseAmountToCents(fields.values.price.value) ?? undefined, date: bought || undefined }}
        label="Take or choose a photo"
      />
      <Field label="Item">
        <input name="name" required maxLength={200} className={inputClass} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <SuggestedInput fields={fields} field="store" label="Store" name="vendor" maxLength={200} />
        <SuggestedInput fields={fields} field="price" label="Price" name="price" inputMode="decimal" />
        <SuggestedInput fields={fields} field="bought" label="Bought" name="purchaseDate" type="date" required max={today} />
        <TermField words={factWords('warranty')} onChange={setTerm} note={ends === null ? null : `Ends ${dayLabel(ends, today)}.`} />
      </div>
      <More>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Model">
            <input name="model" maxLength={200} className={inputClass} />
          </Field>
          <Field label="Serial number">
            <input name="serial" maxLength={200} className={inputClass} />
          </Field>
          <PersonField people={people} currentUserId={currentUserId} />
        </div>
        <NotesField />
      </More>
    </AddForm>
  );
}
