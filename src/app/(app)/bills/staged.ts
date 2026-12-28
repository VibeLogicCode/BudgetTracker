import type { StagedFile } from '@/components/warranty/ReceiptUploader';

/** What the save actions read about files that are uploaded but not kept yet. */
export function stagedField(files: readonly StagedFile[]): string {
  return JSON.stringify(files.map(({ stagingId, originalFilename }) => ({ stagingId, originalFilename })));
}
