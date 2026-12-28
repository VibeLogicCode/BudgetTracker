import { parseDateString } from '@/lib/dates';
import { parseAmountToCents } from '@/lib/money';
import type { ImportMapping } from './mapping';

/**
 * A statement's lines, already split into cells, read with a mapping. Pure: parse.ts reads a whole
 * file with it, and the browser reads the first lines with it while somebody chooses the columns, so
 * the two cannot disagree about a line.
 */

/** The longest cell a row may hold. A row with a longer one is a row error, and its cells are cut to this. */
export const MAX_CELL_CHARS = 2_000;
/** The longest raw description an import keeps: a CSV's joined description columns, an OFX name and memo. */
export const MAX_RAW_DESCRIPTION_CHARS = 500;

export interface CandidateRow {
  rowIndex: number;
  rawDate: string;
  date: string;
  rawDescription: string;
  amountCents: number;
  /**
   * The account's running balance immediately after this row, read out of
   * `mapping.balanceCol` (v1.8.0, spec 2026-08-23 Task 3) via the SAME parseAmountToCents
   * helper amountCol/debitCol/creditCol already use — thousands separators, currency symbols
   * and parenthesised negatives all behave identically to every other money cell in this
   * file. null means either the mapping has no balance column at all, or this particular
   * cell did not parse — ruling R6: an unparseable balance is NOT a row error, the
   * transaction still imports, and only that date's snapshot (closingBalancesByDate below) is
   * skipped.
   */
  balanceCents: number | null;
  /**
   * v1.13.0 ruling R9: the provider's stable per-transaction id (OFX FITID). null for every
   * CSV row. commitImport ALREADY dedups on this when set, and stores NULL in dedup_hash for
   * such a row (src/lib/import/commit.ts:196-198,231-233) -- the SimpleFIN path built exactly
   * this machinery and OFX needs no change to commit, undo or the transactions_external_id_uq
   * index at all.
   */
  externalId?: string | null;
  cells: string[];
}

export type RowErrorReason =
  | 'unparseable date'
  | 'missing description'
  | 'unparseable amount'
  | 'missing amount'
  | 'ambiguous amount'
  | 'malformed row'
  | 'cell too long'
  // v1.13.0 fix round 2 (OFX, src/lib/import/ofx.ts): a truncated download -- the file stops
  // mid-<STMTTRN>, no closing tag at all -- has no CSV equivalent, so it gets its own literal
  // rather than being squeezed into 'malformed row'.
  | 'statement ended mid-transaction'
  // A template-literal member (not a second free-form `string` arm, which would swallow every
  // other literal above) so a repeated FITID's row error can name the actual id -- e.g.
  // 'duplicate external id FIT-0001' -- while every other reason stays a closed, typo-proof set.
  | `duplicate external id ${string}`;

export interface RowError {
  rowIndex: number;
  cells: string[];
  reason: RowErrorReason;
}

function cell(cells: string[], index: number | null): string {
  if (index === null) return '';
  const value = cells[index];
  return typeof value === 'string' ? value : '';
}

/** How many lines stand above the first transaction. */
export function linesAbove(mapping: Pick<ImportMapping, 'hasHeader' | 'headerRows'>): number {
  return mapping.hasHeader ? Math.max(mapping.headerRows, 1) : mapping.headerRows;
}

export function readRows(dataRows: readonly string[][], mapping: ImportMapping): { rows: CandidateRow[]; errors: RowError[]; skipped: number } {
  const rows: CandidateRow[] = [];
  const errors: RowError[] = [];
  let skipped = 0;

  dataRows.forEach((cells, rowIndex) => {
    // Checked before anything else reads the row: the skip rules, the date, the amount.
    if (cells.some((value) => typeof value === 'string' && value.length > MAX_CELL_CHARS)) {
      errors.push({ rowIndex, cells: cells.map((value) => String(value).slice(0, MAX_CELL_CHARS)), reason: 'cell too long' });
      return;
    }

    if (mapping.skipRules && mapping.skipRules.containsAny.length > 0) {
      const joined = cells.join(' ').toUpperCase();
      if (mapping.skipRules.containsAny.some((needle) => joined.includes(needle.toUpperCase()))) {
        skipped += 1;
        return;
      }
    }

    if (cells.length === 1 && cells[0].trim() === '') {
      errors.push({ rowIndex, cells, reason: 'malformed row' });
      return;
    }

    const rawDate = cell(cells, mapping.dateCol).trim();
    const date = parseDateString(rawDate, mapping.dateFormat);
    if (date === null) {
      errors.push({ rowIndex, cells, reason: 'unparseable date' });
      return;
    }

    const rawDescription = mapping.descCols
      .map((index) => cell(cells, index).trim())
      .filter((part) => part.length > 0)
      .join(' ')
      .slice(0, MAX_RAW_DESCRIPTION_CHARS)
      .trim();
    if (rawDescription.length === 0) {
      errors.push({ rowIndex, cells, reason: 'missing description' });
      return;
    }

    let amountCents: number;
    if (mapping.amountMode === 'signed') {
      const parsed = parseAmountToCents(cell(cells, mapping.amountCol));
      if (parsed === null) {
        const blank = cell(cells, mapping.amountCol).trim().length === 0;
        errors.push({ rowIndex, cells, reason: blank ? 'missing amount' : 'unparseable amount' });
        return;
      }
      amountCents = mapping.signConvention === 'positive_is_spend' ? -parsed : parsed;
    } else {
      const debitRaw = cell(cells, mapping.debitCol).trim();
      const creditRaw = cell(cells, mapping.creditCol).trim();
      const debit = debitRaw.length === 0 ? null : parseAmountToCents(debitRaw);
      const credit = creditRaw.length === 0 ? null : parseAmountToCents(creditRaw);

      if (debitRaw.length > 0 && debit === null) {
        errors.push({ rowIndex, cells, reason: 'unparseable amount' });
        return;
      }
      if (creditRaw.length > 0 && credit === null) {
        errors.push({ rowIndex, cells, reason: 'unparseable amount' });
        return;
      }
      if (debit === null && credit === null) {
        errors.push({ rowIndex, cells, reason: 'missing amount' });
        return;
      }
      if (debit !== null && credit !== null && debit !== 0 && credit !== 0) {
        errors.push({ rowIndex, cells, reason: 'ambiguous amount' });
        return;
      }
      // -debit (not -|debit|) so a negative debit reads as a refund.
      amountCents = debit !== null && debit !== 0 ? -debit : (credit ?? 0);
    }

    // Ruling R6: reuses the SAME parseAmountToCents helper as amountCol/debitCol/creditCol
    // above (no second number parser), and its failure is discarded rather than turned into
    // a RowError -- an unparseable balance cell does not stop the transaction itself from
    // importing. mapping.balanceCol === null (every mapping before v1.8.0, and every built-in
    // preset except TD Chequing/Debit) short-circuits to null without even reading a cell.
    const balanceCents = mapping.balanceCol === null ? null : parseAmountToCents(cell(cells, mapping.balanceCol));

    // Stamped explicitly (not merely absent) so a CSV row and an OFX row differ in this ONE
    // field's value, never in whether the field exists on the object.
    rows.push({ rowIndex, rawDate, date, rawDescription, amountCents, balanceCents, externalId: null, cells });
  });

  return { rows, errors, skipped };
}
