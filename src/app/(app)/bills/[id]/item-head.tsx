'use client';

import { useState, type ReactNode } from 'react';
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
  anchorDate,
  hadRate,
  documents,
  actions,
  more = [],
}: {
  item: WarrantyItemRow;
  people: Person[];
  today: string;
  anchorDate?: string | null;
  hadRate?: boolean;
  /** How many documents go with it when it is deleted. */
  documents: number;
  /** What this kind of page is mostly opened to do, before Edit. */
  actions?: ReactNode;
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
          {actions}
          <DialogButton dialog={(done) => <EditItemDialog item={item} people={people} today={today} anchorDate={anchorDate} hadRate={hadRate} onClose={done} />}>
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
          description={
            documents === 0
              ? 'Its payments stay in Transactions. This cannot be undone.'
              : `Its ${documents === 1 ? 'document goes' : `${documents} documents go`} too. Its payments stay in Transactions. This cannot be undone.`
          }
          action={deleteWarrantyAction}
          fields={{ itemId: item.id }}
          submitLabel={`Delete ${word}`}
          danger
          onClose={close}
        />
      ) : null}
    </div>
  );
}
