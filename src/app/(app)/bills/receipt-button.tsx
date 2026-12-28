'use client';

import { useState } from 'react';
import { buttonClass } from '@/components/ui/Button';
import { RowDialog } from '@/components/ui/RowDialog';
import { ReceiptPicture, type ReceiptFile } from './receipt-picture';

/** Shows an item's receipts without leaving the list. */
export function ReceiptButton({ name, receipts }: { name: string; receipts: readonly ReceiptFile[] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label={`Receipt for ${name}`}
        onClick={() => setOpen(true)}
        className={buttonClass('secondary', 'sm', 'shrink-0')}
      >
        Receipt
      </button>
      {open ? (
        <RowDialog dialogId="receipt-dialog" title={name} onClose={() => setOpen(false)}>
          <ul className="flex flex-col gap-5">
            {receipts.map((receipt) => (
              <li key={receipt.id} className="flex min-w-0 flex-col gap-2">
                <ReceiptPicture receipt={receipt} large />
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => setOpen(false)} className={buttonClass('secondary', 'md', 'self-end')}>
            Close
          </button>
        </RowDialog>
      ) : null}
    </>
  );
}
