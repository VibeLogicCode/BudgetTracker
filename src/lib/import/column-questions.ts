import { monthLabel, parseDateString } from '@/lib/dates';
import { formatCents, parseAmountToCents } from '@/lib/money';
import { completeMapping, hasAmount, type ColumnDraft } from './columns';
import { cellsOf, dateReadings, directionOf, isPurchase } from './guess-mapping';
import type { ImportMapping, SignConvention } from './mapping';
import { linesAbove, readRows, type CandidateRow } from './read-rows';

/**
 * What a person choosing the columns is asked, answered from the first lines of the file wherever the
 * file can answer. `rows` is empty where there is no file to look at. Browser-safe.
 */

const bodyOf = (draft: ColumnDraft, rows: readonly string[][]) => rows.slice(linesAbove(draft));

/** The draft as it opens on a file: a date order none of its dates can be read with is no answer. */
export function openOn(draft: ColumnDraft, rows: readonly string[][]): ColumnDraft {
  const { dateCol, dateFormat } = draft;
  if (rows.length === 0 || dateCol === null) return draft;
  const values = cellsOf(bodyOf(draft, rows), dateCol);
  if (dateFormat !== null && values.some((value) => parseDateString(value, dateFormat) !== null)) return draft;
  return { ...draft, dateFormat: onlyReading(values) };
}

function onlyReading(values: readonly string[]): string | null {
  const { formats } = dateReadings(values);
  return formats.length === 1 ? formats[0] : null;
}

/** After somebody changed the columns, what the file answers by itself about the new ones. */
export function settleChange(before: ColumnDraft, next: ColumnDraft, rows: readonly string[][], card: boolean): ColumnDraft {
  if (rows.length === 0) return next;
  const body = bodyOf(next, rows);
  const settled = { ...next };
  if (next.dateCol !== null && (next.dateCol !== before.dateCol || next.dateFormat === null)) settled.dateFormat = onlyReading(cellsOf(body, next.dateCol));
  if (next.amountMode === 'signed' && next.amountCol !== null && next.amountCol !== before.amountCol) {
    settled.signConvention = directionOf(body, next.amountCol, next.descCols, card).sign;
  }
  return settled;
}

export interface Question<T> {
  /** The start of a sentence the answers finish. */
  ask: string;
  options: { label: string; value: T }[];
}

const spelledOut = (iso: string): string => `${monthLabel(iso.slice(0, 7)).split(' ')[0]} ${Number(iso.slice(8))}`;

/** Asked only when the dates themselves can be read two ways. */
export function dateQuestion(draft: ColumnDraft, rows: readonly string[][]): Question<string> | null {
  if (draft.dateCol === null) return null;
  const values = cellsOf(bodyOf(draft, rows), draft.dateCol);
  const { formats } = dateReadings(values);
  if (formats.length < 2) return null;
  for (const value of values) {
    const days = formats.map((format) => parseDateString(value, format));
    if (days.every((day) => day !== null) && new Set(days).size === formats.length) {
      return { ask: `${value} is`, options: formats.map((format, at) => ({ label: spelledOut(days[at] as string), value: format })) };
    }
  }
  return { ask: 'In a date', options: formats.map((format) => ({ label: format.startsWith('DD') ? 'the day comes first' : 'the month comes first', value: format })) };
}

/** Asked when nothing in the file settles it, and of anybody who says the columns look wrong. */
export function signQuestion(draft: ColumnDraft, rows: readonly string[][], card: boolean, always: boolean): Question<SignConvention> | null {
  const { amountCol, descCols } = draft;
  if (draft.amountMode !== 'signed' || amountCol === null) return null;
  const body = bodyOf(draft, rows);
  if (!always && directionOf(body, amountCol, descCols, card).sign !== null) return null;
  const figures = body.flatMap((row) => {
    const cents = parseAmountToCents(row[amountCol] ?? '');
    return cents ? [{ cents: Math.abs(cents), purchase: isPurchase(row, descCols) }] : [];
  });
  const figure = formatCents((figures.find((one) => one.purchase) ?? figures[0])?.cents ?? 3410, { currency: false });
  return {
    ask: 'Purchases are shown as',
    options: [
      { label: figure, value: 'positive_is_spend' },
      { label: `−${figure}`, value: 'negative_is_spend' },
    ],
  };
}

/** The first thing still needed before the file can be read, or null. */
export function stillMissing(draft: ColumnDraft, rows: readonly string[][]): string | null {
  if (draft.dateCol === null) return 'Choose which column holds the date.';
  if (draft.descCols.length === 0) return 'Choose which column holds the store.';
  if (!hasAmount(draft)) return 'Choose which column holds the amount.';
  if (draft.dateFormat === null) {
    const question = dateQuestion(draft, rows);
    if (question === null) return 'The dates in that column could not be read. Choose another, or say how they are written under More.';
    return question.ask.endsWith(' is') ? `Say which day ${question.ask.slice(0, -3)} is.` : 'Say whether the day or the month comes first.';
  }
  return completeMapping(draft) === null ? 'Say how purchases are shown.' : null;
}

/** One line of the file as the import would read it: a purchase when there is one. */
export function exampleRow<T extends Pick<CandidateRow, 'amountCents'>>(rows: readonly T[]): T | undefined {
  return rows.find((row) => row.amountCents < 0) ?? rows[0];
}

/** The lines of the file this mapping can read. */
export function readable(mapping: ImportMapping, rows: readonly string[][]): CandidateRow[] {
  return readRows(rows.slice(linesAbove(mapping)), mapping).rows;
}
