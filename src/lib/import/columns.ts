import type { ImportMapping, SignConvention } from './mapping';

/**
 * Which column of a bank's file holds what, as a person says it: one word per column. The saved form
 * is ImportMapping; this is the same thing while some of it is still unsaid. Browser-safe.
 */

/** The most columns one description is built from. */
export const MAX_DESC_COLS = 8;
/** The most lines that may stand above the first transaction. */
export const MAX_LINES_ABOVE = 20;
/** The most skip-rule phrases one mapping holds, and the longest phrase. */
export const MAX_SKIP_RULES = 50;
export const MAX_SKIP_RULE_CHARS = 100;

/** A mapping in the making: null where neither the file nor a person has said yet. */
export type ColumnDraft = Omit<ImportMapping, 'dateCol' | 'dateFormat' | 'signConvention'> & {
  dateCol: number | null;
  dateFormat: string | null;
  signConvention: SignConvention | null;
};

export type ColumnRole = 'date' | 'store' | 'amount' | 'out' | 'in' | 'balance' | 'person' | 'none';

export const COLUMN_ROLES: readonly { role: ColumnRole; label: string }[] = [
  { role: 'date', label: 'Date' },
  { role: 'store', label: 'Store' },
  { role: 'amount', label: 'Amount' },
  { role: 'out', label: 'Money out' },
  { role: 'in', label: 'Money in' },
  { role: 'balance', label: 'Balance' },
  { role: 'person', label: 'Person' },
  { role: 'none', label: 'Not used' },
];

export const EMPTY_DRAFT: ColumnDraft = {
  hasHeader: false,
  headerRows: 0,
  dateCol: null,
  dateFormat: null,
  descCols: [],
  amountMode: 'signed',
  amountCol: null,
  debitCol: null,
  creditCol: null,
  signConvention: null,
  encoding: 'auto',
  skipRules: null,
  cardCol: null,
  balanceCol: null,
};

export function roleOf(draft: ColumnDraft, column: number): ColumnRole {
  if (draft.dateCol === column) return 'date';
  if (draft.descCols.includes(column)) return 'store';
  if (draft.amountMode === 'signed') {
    if (draft.amountCol === column) return 'amount';
  } else {
    if (draft.debitCol === column) return 'out';
    if (draft.creditCol === column) return 'in';
  }
  if (draft.balanceCol === column) return 'balance';
  if (draft.cardCol === column) return 'person';
  return 'none';
}

function without(draft: ColumnDraft, column: number): ColumnDraft {
  switch (roleOf(draft, column)) {
    case 'date':
      return { ...draft, dateCol: null };
    case 'store':
      return { ...draft, descCols: draft.descCols.filter((one) => one !== column) };
    case 'amount':
      return { ...draft, amountCol: null };
    case 'out':
      return { ...draft, debitCol: null };
    case 'in':
      return { ...draft, creditCol: null };
    case 'balance':
      return { ...draft, balanceCol: null };
    case 'person':
      return { ...draft, cardCol: null };
    case 'none':
      return draft;
  }
}

/** Says what a column holds. What it held before is dropped, and so is the column that held this before. */
export function withRole(draft: ColumnDraft, column: number, role: ColumnRole): ColumnDraft {
  if (roleOf(draft, column) === role) return draft;
  const rest = without(draft, column);
  switch (role) {
    case 'date':
      return { ...rest, dateCol: column };
    case 'store':
      return { ...rest, descCols: [column] };
    case 'amount':
      return { ...rest, amountMode: 'signed', amountCol: column, debitCol: null, creditCol: null };
    case 'out':
      return { ...rest, amountMode: 'debit_credit', amountCol: null, debitCol: column };
    case 'in':
      return { ...rest, amountMode: 'debit_credit', amountCol: null, creditCol: column };
    case 'balance':
      return { ...rest, balanceCol: column };
    case 'person':
      return { ...rest, cardCol: column };
    case 'none':
      return rest;
  }
}

/** Whether some column holds an amount at all. */
export function hasAmount(draft: ColumnDraft): boolean {
  return draft.amountMode === 'signed' ? draft.amountCol !== null : draft.debitCol !== null || draft.creditCol !== null;
}

/** The mapping, once everything it needs has been said. */
export function completeMapping(draft: ColumnDraft): ImportMapping | null {
  const { dateCol, dateFormat, signConvention } = draft;
  if (dateCol === null || dateFormat === null || draft.descCols.length === 0 || !hasAmount(draft)) return null;
  // With money out and money in apart, a minus says nothing.
  const sign = signConvention ?? (draft.amountMode === 'debit_credit' ? 'negative_is_spend' : null);
  return sign === null ? null : { ...draft, dateCol, dateFormat, signConvention: sign };
}

/** The highest column a mapping names, counted from 0; -1 when it names none. */
export function lastColumn(draft: ColumnDraft): number {
  const named = [draft.dateCol, ...draft.descCols, draft.amountCol, draft.debitCol, draft.creditCol, draft.balanceCol, draft.cardCol];
  return Math.max(-1, ...named.filter((column) => column !== null));
}
