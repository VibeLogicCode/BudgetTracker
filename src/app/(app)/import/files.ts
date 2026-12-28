import type { BatchCommitAnswer, BatchCommitResult } from '@/app/api/import/batch/commit/route';
import type { BatchDetectRow } from '@/app/api/import/batch/detect/route';
import { completeMapping } from '@/lib/import/columns';
import type { FileCounts } from '@/lib/import/file-counts';
import type { MappingGuess } from '@/lib/import/guess-mapping';
import type { ImportMapping } from '@/lib/import/mapping';
import type { PreviewResult } from '@/lib/import/preview';

export interface AccountOption {
  id: number;
  name: string;
  /** Its bank, which names a new format. The account's own name when nobody said which bank. */
  bank: string;
  /** A credit card, whose file may show purchases as plus. */
  card: boolean;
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

/** What the server could tell about a file's columns. Which of it holds depends on the account. */
export type FoundColumns = Pick<BatchDetectRow, 'readBy' | 'guess'> & { formatId: number | null; certain: boolean };

/** How a file is read. Columns without a format are saved as a new one when the file is imported. */
export type FileColumns = Pick<ImportFile, 'formatId' | 'mapping' | 'guessed'>;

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
  found: FoundColumns;
  accountId: number | null;
  formatId: number | null;
  /** Null for an OFX file, which names its own columns, and for one somebody has to say them for. */
  mapping: ImportMapping | null;
  /** Somebody said what the columns are, so another account does not change them. */
  byHand: boolean;
  /** The bank's name as somebody typed it, for new columns. Null is the account's own bank. */
  bank: string | null;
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
  const found: FoundColumns = { formatId: row.profile?.id ?? null, certain: row.profileConfidence === 'certain', readBy: row.readBy, guess: row.guess };
  const columns = isOfx ? NO_COLUMNS : settleColumns(found, accounts.find((account) => account.id === accountId), formats);
  return {
    key,
    stagingId: row.stagingId,
    filename: row.filename,
    reason: row.reason,
    isOfx,
    found,
    accountId,
    ...columns,
    byHand: false,
    bank: null,
    // The server counted with the format it found. Read any other way, the file is counted again.
    counts: isOfx || (columns.formatId !== null && columns.formatId === found.formatId) ? row.counts : null,
    preview: null,
    choices: {},
    busy: false,
    error: null,
  };
}

const NO_COLUMNS: FileColumns = { formatId: null, mapping: null, guessed: false };

/** What the file itself says about its columns, for this account. */
export function guessFor(found: FoundColumns, account: AccountOption | undefined): MappingGuess | null {
  if (found.guess === null) return null;
  return account?.card ? found.guess.card : found.guess.other;
}

/**
 * The columns to read a file with, or none when somebody has to say. In this order: the format this
 * account's last import used, the one format that reads the file, what the file's own headings say. A
 * format the file contradicts is passed over: one that reads a purchase as money in reads every line
 * without an error.
 */
export function settleColumns(found: FoundColumns, account: AccountOption | undefined, formats: readonly FormatOption[]): FileColumns {
  if (account === undefined) return NO_COLUMNS;
  const using = (format: FormatOption, guessed = false): FileColumns => ({ formatId: format.id, mapping: format.mapping, guessed });
  const reads = (format: FormatOption) => found.readBy.find((reader) => reader.id === format.id);
  const guess = guessFor(found, account);

  const own = formats.find((format) => format.id === account.formatId);
  if (own !== undefined && reads(own)?.all) return using(own);
  const detected = formats.find((format) => format.id === found.formatId);
  const trusted = detected !== undefined && (guess === null || !contradicts(detected.mapping, guess)) ? detected : undefined;
  if (trusted !== undefined && found.certain) return using(trusted);
  if (guess?.sure) {
    const saved = formats.find((format) => reads(format)?.all && !contradicts(format.mapping, guess));
    return saved === undefined ? { ...NO_COLUMNS, mapping: completeMapping(guess.mapping) } : using(saved);
  }
  if (trusted !== undefined) return using(trusted, true);
  if (own !== undefined && reads(own) !== undefined) return using(own, true);
  return NO_COLUMNS;
}

/** Whether the file says otherwise than this format about its money or its dates. */
function contradicts(mapping: ImportMapping, { mapping: draft, named, leans }: MappingGuess): boolean {
  const sameMoney =
    mapping.amountMode === draft.amountMode &&
    mapping.amountCol === draft.amountCol &&
    mapping.debitCol === draft.debitCol &&
    mapping.creditCol === draft.creditCol;
  if (named && !sameMoney) return true;
  const sign = draft.signConvention ?? leans;
  if (sameMoney && mapping.amountMode === 'signed' && sign !== null && sign !== mapping.signConvention) return true;
  const isoAlike = (format: string) => format.replaceAll('/', '-');
  return named && mapping.dateCol === draft.dateCol && draft.dateFormat !== null && isoAlike(mapping.dateFormat) !== isoAlike(draft.dateFormat);
}

/** Two files laid out alike: what somebody said about the columns of one holds for the other. */
export function sameShape(a: ImportFile, b: ImportFile): boolean {
  const shape = ({ found }: ImportFile) =>
    found.guess === null ? null : JSON.stringify({ ...found.guess.other.mapping, dateFormat: null, signConvention: null });
  return shape(a) !== null && shape(a) === shape(b);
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

/** What the server reads a file with: a saved format, or columns with none yet. An OFX file has neither. */
export function columnsSent(file: Pick<ImportFile, 'isOfx' | 'formatId' | 'mapping'>) {
  if (file.isOfx) return {};
  return file.formatId === null ? { mapping: file.mapping } : { profileId: file.formatId, mapping: file.mapping };
}

/** What the import route is sent for one file. */
export function commitEntry(file: ImportFile) {
  const rowDecisions = Object.entries(file.choices).map(([key, action]) => ({ key, action }));
  return {
    stagingId: file.stagingId,
    filename: file.filename,
    accountId: file.accountId,
    ...columnsSent(file),
    ...(file.formatId === null && file.bank !== null ? { bank: file.bank } : {}),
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
