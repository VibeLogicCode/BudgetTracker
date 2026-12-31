'use client';

import { useState } from 'react';
import { ActionMenu, type ActionMenuItem } from '@/components/ui/ActionMenu';
import { BackLink } from '@/components/ui/BackLink';
import { itemPlace, itemWord } from '@/lib/item-links';
import { PLACES } from '@/lib/places';
import type { WarrantyItemRow } from '@/lib/warranty/items';
import { DialogButton } from '@/components/ui/DialogButton';
import { deleteWarrantyAction } from '../item-actions';
import { FormDialog } from '@/components/ui/Said';
import { AddDocumentDialog } from './documents';
import { EditItemDialog, type Person } from './edit-item';

const BACK = { bills: 'Back to bills', loans: 'Back to loans', warranties: 'Back to warranties' };

export function ItemHead({
  item,
  people,
  today,
  hadRate,
  payments = 0,
  typedPayments = 0,
  documents,
  more = [],
}: {
  item: WarrantyItemRow;
  people: Person[];
  today: string;
  hadRate?: boolean;
  /** How many payments a loan has. */
  payments?: number;
  /** How many of those were typed in by hand, and are this person's to delete. */
  typedPayments?: number;
  /** How many documents go with it when it is deleted. */
  documents: number;
  more?: readonly ActionMenuItem[];
}) {
  const [open, setOpen] = useState<'document' | 'delete' | null>(null);
  const place = itemPlace(item.kind);
  const word = itemWord(item.kind).toLowerCase();
  const close = () => setOpen(null);
  return (
    <div className="flex flex-col gap-3">
      <BackLink href={PLACES[place].href}>{BACK[place]}</BackLink>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5">
        <h1 className="mr-auto min-w-0 text-2xl font-semibold tracking-tight break-words text-ink sm:text-display">{item.name}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <DialogButton dialog={(done) => <EditItemDialog item={item} people={people} today={today} hadRate={hadRate} payments={payments} onClose={done} />}>
            Edit
          </DialogButton>
          <ActionMenu
            label="More"
            subject={item.name}
            size="md"
            items={[
              { label: 'Add a document', onSelect: () => setOpen('document') },
              ...more,
              { label: `Delete ${word}`, onSelect: () => setOpen('delete'), danger: true },
            ]}
          />
        </div>
      </div>
      {open === 'document' ? <AddDocumentDialog itemId={item.id} onClose={close} /> : null}
      {open === 'delete' ? (
        <FormDialog
          dialogId="delete-item-dialog"
          title={`Delete ${item.name}?`}
          description={[
            documents === 0 ? '' : `Its ${documents === 1 ? 'document goes' : `${documents} documents go`} too. `,
            // With some to choose about, the box below says what stays.
            typedPayments > 0 ? '' : 'Its payments stay in Transactions. ',
            'This cannot be undone.',
          ].join('')}
          action={deleteWarrantyAction}
          fields={{ itemId: item.id }}
          submitLabel={`Delete ${word}`}
          danger
          onClose={close}
        >
          {typedPayments > 0 ? (
            <div className="flex flex-col gap-1">
              <label className="flex min-h-11 items-center gap-2.5 text-md text-ink">
                <input type="checkbox" name="payments" value="delete" className="size-4 shrink-0 accent-accent" />
                {typedPayments === 1 ? 'Also delete the payment typed in here' : `Also delete the ${typedPayments} payments typed in here`}
              </label>
              <p className="text-sm text-muted">Payments from the bank always stay in Transactions.</p>
            </div>
          ) : null}
        </FormDialog>
      ) : null}
    </div>
  );
}
