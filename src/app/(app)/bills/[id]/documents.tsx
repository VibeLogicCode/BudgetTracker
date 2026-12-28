'use client';

import { useCallback, useState } from 'react';
import { ReceiptUploader, type StagedFile } from '@/components/warranty/ReceiptUploader';
import type { WarrantyReceiptRow } from '@/lib/warranty/items';
import { attachReceiptsAction, deleteReceiptAction, reRunOcrAction } from '../item-actions';
import { DialogButton } from '@/components/ui/DialogButton';
import { ReceiptPicture } from '../receipt-picture';
import { ActionButton, FormDialog } from '@/components/ui/Said';
import { stagedField } from '../staged';

export function AddDocumentDialog({ itemId, onClose }: { itemId: number; onClose: () => void }) {
  const [staged, setStaged] = useState<StagedFile[]>([]);
  // A stable function: the uploader reports on it from an effect.
  const onStagedChange = useCallback((files: StagedFile[]) => setStaged(files), []);
  return (
    <FormDialog
      dialogId="add-document-dialog"
      title="Add a document"
      description="A photo or a PDF. It stays on your own server."
      action={attachReceiptsAction}
      fields={{ itemId, staged: stagedField(staged) }}
      submitLabel="Add"
      onClose={onClose}
    >
      <ReceiptUploader onStagedChange={onStagedChange} label="Choose a file" />
    </FormDialog>
  );
}

const READ_WORDS: Record<WarrantyReceiptRow['ocrStatus'], string> = {
  pending: 'Being read…',
  done: 'Read, so its words can be searched.',
  failed: 'Could not be read.',
};

/** The photos and PDFs kept with an item. What the reader found in them is never shown here. */
export function Documents({ itemId, documents, empty }: { itemId: number; documents: readonly WarrantyReceiptRow[]; empty: string }) {
  return (
    <div className="flex flex-col gap-4">
      {documents.length === 0 ? (
        <p className="text-md text-muted">{empty}</p>
      ) : (
        <ul className="grid gap-x-5 gap-y-6 sm:grid-cols-2 lg:grid-cols-3">
          {documents.map((document) => (
            <li key={document.id} className="flex min-w-0 flex-col gap-1.5">
              <ReceiptPicture receipt={document} />
              <p className="truncate text-sm font-semibold text-ink">{document.originalFilename}</p>
              <p className="text-sm text-muted">
                {Math.max(1, Math.round(document.sizeBytes / 1024))} KB. {READ_WORDS[document.ocrStatus]} {document.ocrError}
              </p>
              <div className="-ml-2 flex flex-wrap gap-1">
                <ActionButton
                  action={reRunOcrAction}
                  fields={{ receiptId: document.id }}
                  variant="text"
                  ariaLabel={`Read again: ${document.originalFilename}`}
                >
                  Read again
                </ActionButton>
                <DialogButton
                  variant="text"
                  size="sm"
                  className="text-negative"
                  ariaLabel={`Delete ${document.originalFilename}`}
                  dialog={(close) => (
                    <FormDialog
                      dialogId="delete-document-dialog"
                      title={`Delete ${document.originalFilename}?`}
                      description="This cannot be undone."
                      action={deleteReceiptAction}
                      fields={{ receiptId: document.id }}
                      submitLabel="Delete"
                      danger
                      onClose={close}
                    />
                  )}
                >
                  Delete
                </DialogButton>
              </div>
            </li>
          ))}
        </ul>
      )}
      <DialogButton size="sm" className="self-start" dialog={(close) => <AddDocumentDialog itemId={itemId} onClose={close} />}>
        Add a document
      </DialogButton>
    </div>
  );
}
