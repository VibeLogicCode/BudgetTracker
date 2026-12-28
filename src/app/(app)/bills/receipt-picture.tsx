import type { WarrantyReceiptRow } from '@/lib/warranty/items';

export type ReceiptFile = Pick<WarrantyReceiptRow, 'id' | 'originalFilename' | 'mime' | 'fileExists'>;

const LINK = 'font-medium text-accent-text hover:underline';

/**
 * One stored document. A PDF is linked, never shown inside the page: an inline PDF from our own
 * address would run its scripts as us. A file's name is somebody else's text, so it is only ever text.
 */
export function ReceiptPicture({ receipt, large = false }: { receipt: ReceiptFile; large?: boolean }) {
  const href = `/api/warranties/receipts/${receipt.id}`;
  if (!receipt.fileExists) return <p className="text-sm text-muted">The file is missing from the server.</p>;
  if (receipt.mime === 'application/pdf') {
    return (
      <a href={href} className={`${LINK} inline-flex min-h-11 items-center break-all`}>
        {large ? `Open ${receipt.originalFilename}` : 'Open the PDF'}
      </a>
    );
  }
  return (
    <a href={href} className="block">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={href}
        alt={receipt.originalFilename}
        className={large ? 'max-h-[65vh] w-full rounded-md object-contain' : 'h-32 w-full rounded-md object-contain'}
      />
    </a>
  );
}
