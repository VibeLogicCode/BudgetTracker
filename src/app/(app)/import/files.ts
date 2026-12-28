import type { BatchCommitAnswer, BatchCommitResult } from '@/app/api/import/batch/commit/route';
import type { BatchDetectRow } from '@/app/api/import/batch/detect/route';
import type { FileCounts } from '@/lib/import/file-counts';
import type { ImportMapping } from '@/lib/import/mapping';
import type { PreviewResult } from '@/lib/import/preview';

export interface AccountOption {
  id: number;
  name: string;
  /** The format this account's last import used. */
  formatId: number | null;
}
export interface FormatOption {
  id: number;
  name: string;
  mapping: ImportMapping;
}
export interface PersonOption {
  id: number;
  name: string;
}

/** MAX_BATCH_FILES in the batch routes, which a browser file cannot import. */
export const FILES_AT_ONCE = 25;

/** What somebody said about one row that may already be here. */
export type RowChoice = 'skip' | 'import';

/** One chosen file, from being read to being imported. */
export interface ImportFile {
  key: string;
  /** The server's copy, or null when there is nothing to import from it. */
  stagingId: string | null;
  filename: string;
  /** Why it was skipped. Only without a `stagingId`. */
  reason: string | null;
  isOfx: boolean;
  accountId: number | null;
  formatId: number | null;
  /** Null for an OFX file, which names its own columns, and for one no format could read. */
  mapping: ImportMapping | null;
  /** The format was a guess, so the rows are shown without being asked for. */
  guessed: boolean;
  counts: FileCounts | null;
  preview: PreviewResult | null;
  /** By row key, only the rows somebody decided. The rest is decided in Review. */
  choices: Readonly<Record<string, RowChoice>>;
  busy: boolean;
  error: string | null;
}

export type FileState = 'skipped' | 'reading' | 'account' | 'columns' | 'unread' | 'nothing' | 'ready';

export function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-CA')} ${n === 1 ? one : many}`;
}

export function fromDetected(row: BatchDetectRow, key: string, accounts: readonly AccountOption[], formats: readonly FormatOption[]): ImportFile {
  const accountId = row.account?.id ?? null;
  const isOfx = row.source === 'ofx';
  const format = isOfx ? undefined : (formats.find((f) => f.id === row.profile?.id) ?? rememberedFormat(accountId, accounts, formats));
  return {
    key,
    stagingId: row.stagingId,
    filename: row.filename,
    reason: row.reason,
    isOfx,
    accountId,
    formatId: format?.id ?? null,
    mapping: format?.mapping ?? null,
    guessed: !isOfx && row.profileConfidence === 'likely',
    counts: row.counts,
    preview: null,
    choices: {},
    busy: false,
    error: null,
  };
}

/** The format the account's last import used, when it is still one that can be chosen. */
export function rememberedFormat(
  accountId: number | null,
  accounts: readonly AccountOption[],
  formats: readonly FormatOption[],
): FormatOption | undefined {
  const formatId = accounts.find((account) => account.id === accountId)?.formatId;
  return formats.find((format) => format.id === formatId);
}

/** The server can only read a file whose account and columns are both known. */
export function canRead(file: ImportFile): boolean {
  return file.stagingId !== null && file.accountId !== null && (file.isOfx || file.mapping !== null);
}

export function fileState(file: ImportFile): FileState {
  if (file.stagingId === null) return 'skipped';
  if (file.busy) return 'reading';
  if (file.accountId === null) return 'account';
  if (!file.isOfx && file.mapping === null) return 'columns';
  const { counts } = file;
  if (counts === null) return 'unread';
  if (counts.totalRows > 0 && counts.errorCount >= counts.totalRows) return file.isOfx ? 'nothing' : 'columns';
  return arriving(file) + toReview(file) === 0 ? 'nothing' : 'ready';
}

/** Rows this file will add, counting the ones somebody said to add anyway. */
export function arriving(file: ImportFile): number {
  const added = Object.values(file.choices).filter((choice) => choice === 'import').length;
  return (file.counts?.willImport ?? 0) + added;
}

/** Possible duplicates nobody has decided here: the import holds them for Review. */
export function toReview(file: ImportFile): number {
  const decided = (file.preview?.setAside ?? []).filter((row) => row.kind === 'possible_duplicate' && file.choices[row.key] !== undefined);
  return (file.counts?.possibleCount ?? 0) - decided.length;
}

/** `62 new, 3 already here, 1 could not be read`. */
export function countsLine(file: ImportFile): string {
  const { counts } = file;
  if (counts === null) return '';
  const parts = [`${arriving(file).toLocaleString('en-CA')} new`];
  const add = (n: number, words: string) => {
    if (n > 0) parts.push(`${n.toLocaleString('en-CA')} ${words}`);
  };
  add(counts.duplicateCount, 'already here');
  add(counts.possibleCount, 'may already be here');
  add(counts.setAsideCount - counts.possibleCount, 'left out before');
  add(counts.errorCount, 'could not be read');
  return parts.join(', ');
}

/** What the import route is sent for one file. An OFX file has no format to name. */
export function commitEntry(file: ImportFile) {
  const rowDecisions = Object.entries(file.choices).map(([key, action]) => ({ key, action }));
  return {
    stagingId: file.stagingId,
    filename: file.filename,
    accountId: file.accountId,
    ...(file.isOfx ? {} : { profileId: file.formatId, mapping: file.mapping }),
    ...(rowDecisions.length > 0 ? { rowDecisions } : {}),
  };
}

export type ImportedFile = BatchCommitResult & { importId: number; accountName: string };

export interface ImportOutcome {
  files: ImportedFile[];
  waiting: BatchCommitAnswer['waiting'];
}

export function mergeOutcomes(a: ImportOutcome | null, b: ImportOutcome): ImportOutcome {
  if (a === null) return b;
  return {
    files: [...a.files, ...b.files],
    waiting: {
      new: a.waiting.new + b.waiting.new,
      asks: a.waiting.asks + b.waiting.asks,
      suggested: a.waiting.suggested + b.waiting.suggested,
      none: a.waiting.none + b.waiting.none,
    },
  };
}
