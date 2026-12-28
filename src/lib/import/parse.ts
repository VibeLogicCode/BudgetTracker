import Papa from 'papaparse';
import { decodeBuffer, type DetectedEncoding } from './decode';
import type { EncodingChoice, ImportMapping } from './mapping';
import { linesAbove, readRows, type CandidateRow, type RowError } from './read-rows';

export { MAX_CELL_CHARS, MAX_RAW_DESCRIPTION_CHARS, type CandidateRow, type RowError, type RowErrorReason } from './read-rows';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_ROWS = 10_000;

export class ImportLimitError extends Error {
  readonly code: 'file_too_large' | 'too_many_rows';
  constructor(code: 'file_too_large' | 'too_many_rows', message: string) {
    super(message);
    this.name = 'ImportLimitError';
    this.code = code;
  }
}

export interface ParseResult {
  rows: CandidateRow[];
  errors: RowError[];
  encoding: DetectedEncoding;
  skipped: number;
  /**
   * Whether this file's rows run oldest-to-newest or newest-to-oldest, DETECTED from the
   * first vs. last successfully-parsed row's date (v1.8.0, spec 2026-08-23 Task 3, ruling
   * R5) — never assumed. Feeds closingBalancesByDate below, which needs to know which
   * physical row of a same-date group is that date's chronologically LAST (closing) row.
   * Assuming a direction instead of detecting it silently inverts every balance for a bank
   * that exports the other way. A file with zero or one parsed row, or every parsed row
   * sharing one date, has nothing to detect direction from and is treated as oldest_first.
   */
  dateOrder: 'oldest_first' | 'newest_first';
}

function splitRows(text: string): string[][] {
  const parsed = Papa.parse<string[]>(text, {
    header: false,
    skipEmptyLines: 'greedy',
    // papaparse handles quoted embedded newlines and commas natively (Amex needs both).
  });
  return parsed.data.filter((row) => Array.isArray(row));
}

export function parseCsv(buf: Buffer, mapping: ImportMapping): ParseResult {
  if (buf.length > MAX_FILE_BYTES) {
    throw new ImportLimitError('file_too_large', `File is larger than ${MAX_FILE_BYTES} bytes`);
  }

  const { text, encoding } = decodeBuffer(buf, mapping.encoding);
  const allRows = splitRows(text);
  const dataRows = allRows.slice(linesAbove(mapping));

  if (dataRows.length > MAX_ROWS) {
    throw new ImportLimitError('too_many_rows', `File has more than ${MAX_ROWS} rows`);
  }

  const { rows, errors, skipped } = readRows(dataRows, mapping);

  // Ruling R5: detected from the first vs. last ACCEPTED row (error/skipped rows never reach
  // `rows`, so they cannot skew this), never assumed. `rows` is a subsequence of file order
  // (readRows only ever appends, in the order dataRows was walked), so rows[0] and
  // rows[rows.length - 1] are exactly the first and last surviving rows as they appeared in
  // the file. Equal dates (a single-date file, however many rows) fail the `<` comparison and
  // fall through to oldest_first, matching R5's explicit rule for that case.
  const dateOrder: ParseResult['dateOrder'] =
    rows.length > 1 && rows[rows.length - 1].date < rows[0].date ? 'newest_first' : 'oldest_first';

  return { rows, errors, encoding, skipped, dateOrder };
}

/**
 * That date's CLOSING balance per ruling R4: the balance on the last row of the date group in
 * chronological order. For an oldest-first file that is the last such row in file order; for
 * a newest-first file it is the first. Rows whose balance cell did not parse (ruling R6) are
 * skipped entirely (never treated as a zero), and a date with no parseable balance at all gets
 * no entry rather than a fabricated one.
 *
 * Implementation note: walking the (optionally reversed) rows left-to-right and letting a
 * plain Map.set for the same date key OVERWRITE is what "last one processed wins" means here
 * -- for dateOrder 'newest_first' the array is reversed first, so the row that ends up
 * "last processed" is the file's FIRST row of that date's group, exactly as R5 requires.
 */
export function closingBalancesByDate(
  rows: CandidateRow[],
  dateOrder: ParseResult['dateOrder'],
): Map<string, number> {
  const out = new Map<string, number>();
  const ordered = dateOrder === 'newest_first' ? [...rows].reverse() : rows;
  for (const row of ordered) {
    if (row.balanceCents === null) continue;
    out.set(row.date, row.balanceCents); // later write wins => last row of the group
  }
  return out;
}

export function previewRawRows(
  buf: Buffer,
  encoding: EncodingChoice,
  limit = 10,
): { rows: string[][]; encoding: DetectedEncoding } {
  if (buf.length > MAX_FILE_BYTES) {
    throw new ImportLimitError('file_too_large', `File is larger than ${MAX_FILE_BYTES} bytes`);
  }
  const decoded = decodeBuffer(buf, encoding);
  return { rows: splitRows(decoded.text).slice(0, limit), encoding: decoded.encoding };
}
