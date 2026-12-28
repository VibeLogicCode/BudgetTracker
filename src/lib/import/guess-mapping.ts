import { DATE_FORMATS, parseDateString, type DateFormat } from '@/lib/dates';
import { parseAmountToCents } from '@/lib/money';
import { completeMapping, EMPTY_DRAFT, MAX_LINES_ABOVE, type ColumnDraft } from './columns';
import type { SignConvention } from './mapping';
import { linesAbove, readRows } from './read-rows';

/**
 * Works out a bank's columns from the file itself: by its headings, in English or French, and by what
 * stands in the columns where they do not help. Pure, over lines already split into cells.
 */

export interface MappingGuess {
  /** What was worked out. Null where the file can be read two ways: that is for a person to say. */
  mapping: ColumnDraft;
  /** The headings themselves name the date, the store and the amount. */
  named: boolean;
  /**
   * They do, every line reads, no date has two readings and the direction of
   * money is settled. Only then may a file go on without anybody having looked.
   */
  sure: boolean;
  /** Which way round purchases seem to be shown, settled or not. */
  leans: SignConvention | null;
}

type Heading = 'date' | 'posted' | 'store' | 'details' | 'amount' | 'out' | 'in' | 'balance' | 'person';

/** Headings as plainHeading() leaves them. In each list the better name for the column comes first. */
const HEADINGS: Record<Heading, readonly string[]> = {
  date: [
    'transaction date', 'trans date', 'date of transaction', 'purchase date', 'date',
    'date de transaction', 'date de la transaction', 'date transaction', 'date de l operation', 'date d operation', 'date operation', 'date d achat',
  ],
  posted: [
    'posted date', 'date posted', 'post date', 'posting date', 'posted', 'date processed', 'processed date', 'process date', 'settlement date',
    'booking date', 'value date', 'effective date', 'date de comptabilisation', 'date comptable', 'date d inscription', 'date de report',
    'date de valeur', 'date valeur',
  ],
  store: [
    'description', 'transaction description', 'description of transaction', 'merchant', 'merchant name', 'store', 'payee', 'payee name', 'name',
    'description de la transaction', 'libelle', 'commercant', 'nom du commercant', 'marchand', 'nom du marchand', 'beneficiaire',
  ],
  details: ['details', 'transaction details', 'detail', 'details de la transaction', 'narrative', 'particulars', 'memo'],
  amount: [
    'amount', 'transaction amount', 'amt', 'value', 'cad',
    'montant', 'montant de la transaction', 'montant transaction', 'montant de l operation',
  ],
  out: [
    'debit', 'debits', 'debit amount', 'amount debit', 'withdrawal', 'withdrawals', 'withdrawal amount', 'money out', 'paid out', 'spent',
    'charge', 'charges', 'charge amount', 'amount charged',
    'retrait', 'retraits', 'montant du retrait', 'montant debit', 'montant du debit', 'sortie', 'sorties',
  ],
  in: [
    'credit', 'credits', 'credit amount', 'amount credit', 'deposit', 'deposits', 'deposit amount', 'money in', 'paid in',
    'depot', 'depots', 'montant du depot', 'montant credit', 'montant du credit', 'entree', 'entrees',
  ],
  balance: ['balance', 'running balance', 'account balance', 'closing balance', 'solde', 'solde du compte', 'solde courant'],
  person: [
    'card member', 'cardmember', 'cardholder', 'card holder', 'cardholder name', 'card holder name', 'name on card',
    'titulaire', 'titulaire de la carte', 'detenteur', 'detenteur de la carte',
  ],
};

const plain = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** `Dépôts ($)` and `Deposits` alike: no accents, brackets, currency or punctuation. */
function plainHeading(text: string): string {
  const words = plain(text)
    .replace(/\(.*?\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return words.replace(/ ?\bcad\b ?/g, ' ').trim() || words;
}

/** The columns a heading line names, best name first. */
type Named = Record<Heading, number[]>;

function namesIn(row: readonly string[]): Named {
  const headings = row.map(plainHeading);
  const named = {} as Named;
  for (const kind of Object.keys(HEADINGS) as Heading[]) {
    named[kind] = HEADINGS[kind].flatMap((name) => headings.flatMap((heading, column) => (heading === name ? [column] : [])));
  }
  // `Description 1` and `Description 2` are one description in two pieces.
  const pieces = headings.flatMap((heading, column) => (/^description \d$/.test(heading) ? [column] : []));
  if (named.store.length === 0) named.store = pieces;
  return named;
}

function findHeadings(rows: readonly string[][]): { at: number; named: Named } | null {
  let best: { at: number; named: Named; score: number } | null = null;
  rows.slice(0, MAX_LINES_ABOVE).forEach((row, at) => {
    const named = namesIn(row);
    const score = Object.values(named).filter((columns) => columns.length > 0).length;
    if (score >= 2 && (best === null || score > best.score)) best = { at, named, score };
  });
  return best;
}

export const cellsOf = (rows: readonly string[][], column: number): string[] => rows.map((row) => (row[column] ?? '').trim());

export interface DateReadings {
  /** Every way of reading that fits the most values. More than one: day and month can be swapped. */
  formats: DateFormat[];
  /** No value was left unread. */
  complete: boolean;
}

/** Over every value, not a sample: the one day past the twelfth may be the last line. */
export function dateReadings(values: readonly string[]): DateReadings {
  const distinct = [...new Set(values.map((value) => value.trim()).filter((value) => value !== ''))];
  let formats: DateFormat[] = [];
  let most = 0;
  for (const format of DATE_FORMATS) {
    // Both ISO forms take either mark, so the second never says anything the first did not.
    if (format === 'YYYY/MM/DD') continue;
    const read = distinct.filter((value) => parseDateString(value, format) !== null).length;
    if (read === 0 || read < most) continue;
    formats = read > most ? [format] : [...formats, format];
    most = read;
  }
  return { formats, complete: most === distinct.length };
}

/** Words of money moving between the household's own hands, or coming in. Not a purchase. */
const NOT_A_PURCHASE =
  /\b(payments?|pymt|pmt|paiements?|autopay|thank you|thanks|merci|payroll|salary|salaire|paie|deposits?|depots?|interest|interets?|refunds?|remboursements?|credits?|cash ?back|reversal|rebate|dividends?|transfers?|virements?|e ?transfer)\b/;

export function isPurchase(row: readonly string[], descCols: readonly number[]): boolean {
  return !NOT_A_PURCHASE.test(plain(descCols.map((column) => row[column] ?? '').join(' ')).replace(/[^a-z0-9]+/g, ' '));
}

interface Direction {
  sign: SignConvention | null;
  leans: SignConvention | null;
}

/** Which way round one amount column shows purchases. */
export function directionOf(rows: readonly string[][], amountCol: number, descCols: readonly number[], card: boolean): Direction {
  let minus = 0;
  let plus = 0;
  let anyMinus = false;
  for (const row of rows) {
    const cents = parseAmountToCents(row[amountCol] ?? '');
    if (cents === null || cents === 0) continue;
    if (cents < 0) anyMinus = true;
    if (!isPurchase(row, descCols)) continue;
    if (cents < 0) minus += 1;
    else plus += 1;
  }
  if (minus > plus) {
    // A lone minus on a card may be a payment under a name nobody listed above.
    const settled = !card || minus > 1;
    return { sign: settled ? 'negative_is_spend' : null, leans: 'negative_is_spend' };
  }
  if (card && plus > minus) return { sign: anyMinus ? 'positive_is_spend' : null, leans: 'positive_is_spend' };
  return { sign: null, leans: null };
}

interface NumberColumn {
  column: number;
  cents: (number | null)[];
  filled: number;
}

/** The columns of money: every filled cell is a number, and written with cents where any column is. */
function moneyColumns(rows: readonly string[][], columns: readonly number[]): NumberColumn[] {
  const found = columns.flatMap((column) => {
    const cells = cellsOf(rows, column);
    const cents = cells.map(parseAmountToCents);
    const filled = cells.filter((value) => value !== '').length;
    const read = cents.filter((value) => value !== null).length;
    if (filled === 0 || read < filled * 0.8) return [];
    return [{ column, cents, filled, hasCents: cells.some((value) => /[.,]\d{2}\)?$/.test(value)) }];
  });
  const withCents = found.filter((one) => one.hasCents);
  return withCents.length > 0 ? withCents : found;
}

/** Whether `balance` moves by `amount` from line to line, whichever end of the file is the newest. */
function runsWith(balance: NumberColumn, amounts: readonly NumberColumn[]): boolean {
  let steps = 0;
  let agreed = 0;
  for (let at = 1; at < balance.cents.length; at += 1) {
    const [before, after] = [balance.cents[at - 1], balance.cents[at]];
    if (before === null || after === null) continue;
    steps += 1;
    const step = Math.abs(after - before);
    if (amounts.some(({ cents }) => Math.abs(cents[at] ?? -1) === step || Math.abs(cents[at - 1] ?? -1) === step)) agreed += 1;
  }
  return steps > 0 && agreed >= steps * 0.8;
}

/** Fills in what the headings did not name, from what stands in the columns they left over. */
function byContent(draft: ColumnDraft, rows: readonly string[][], free: Set<number>): ColumnDraft {
  const next = { ...draft };
  const take = (column: number) => {
    free.delete(column);
    return column;
  };

  if (next.dateCol === null) {
    let most = 0;
    for (const column of free) {
      const cells = cellsOf(rows, column);
      const read = cells.filter((value) => DATE_FORMATS.some((format) => parseDateString(value, format) !== null)).length;
      if (read > most && read >= rows.length / 2) {
        most = read;
        next.dateCol = column;
      }
    }
    if (next.dateCol !== null) take(next.dateCol);
  }

  if (next.amountCol === null && next.debitCol === null && next.creditCol === null) {
    let money = moneyColumns(rows, [...free]);
    if (next.balanceCol === null && money.length > 1) {
      const last = money[money.length - 1];
      const others = money.slice(0, -1);
      if (last.filled === rows.length && (runsWith(last, others) || others.length > 1)) {
        next.balanceCol = take(last.column);
        money = others;
      }
    }
    const [first, second] = money;
    const apart = second !== undefined && first.cents.every((cents, at) => !cents || !second.cents[at]);
    if (apart) {
      next.amountMode = 'debit_credit';
      next.debitCol = take(first.column);
      next.creditCol = take(second.column);
    } else if (first !== undefined) next.amountCol = take(first.column);
  }

  if (next.descCols.length === 0) {
    let longest = 0;
    let words: number | null = null;
    for (const column of free) {
      const letters = cellsOf(rows, column).reduce((sum, value) => sum + (value.match(/\p{L}/gu)?.length ?? 0), 0);
      if (letters > longest) {
        longest = letters;
        words = column;
      }
    }
    if (words !== null) next.descCols = [take(words)];
  }
  return next;
}

/** How many lines come before the first one with a date in it, for a file whose headings say nothing. */
function linesBeforeDates(rows: readonly string[][]): number {
  const at = rows.findIndex((row) => row.some((value) => DATE_FORMATS.some((format) => parseDateString(value, format) !== null)));
  return at < 0 || at > MAX_LINES_ABOVE ? 0 : at;
}

export function guessMapping(rows: readonly string[][], { card = false }: { card?: boolean } = {}): MappingGuess {
  const headings = findHeadings(rows);
  const above = headings === null ? linesBeforeDates(rows) : headings.at + 1;
  const body = rows.slice(above);
  let draft: ColumnDraft = { ...EMPTY_DRAFT, hasHeader: above > 0, headerRows: above };
  let named = false;

  if (headings !== null) {
    const of = headings.named;
    const pair = of.out.length > 0 && (of.in.length > 0 || of.amount.length === 0);
    const numbered = of.store.length > 1 && of.store.every((column) => /\d$/.test(plainHeading(rows[headings.at][column])));
    const words = of.store.length > 0 ? of.store : of.details;
    draft = {
      ...draft,
      dateCol: of.date[0] ?? of.posted[0] ?? null,
      descCols: numbered ? of.store : words.slice(0, 1),
      amountMode: pair ? 'debit_credit' : 'signed',
      amountCol: pair ? null : (of.amount[0] ?? null),
      debitCol: pair ? of.out[0] : null,
      creditCol: pair ? (of.in[0] ?? null) : null,
      balanceCol: of.balance[0] ?? null,
      cardCol: of.person[0] ?? null,
    };
    // Two columns called Amount are two readings of the file.
    named = draft.dateCol !== null && draft.descCols.length > 0 && (pair ? of.out.length === 1 && of.in.length < 2 : of.amount.length === 1);
  }

  const width = body.reduce((most, row) => Math.max(most, row.length), 0);
  const taken = new Set([draft.dateCol, ...draft.descCols, draft.amountCol, draft.debitCol, draft.creditCol, draft.balanceCol, draft.cardCol]);
  const free = new Set(Array.from({ length: width }, (_, column) => column).filter((column) => !taken.has(column)));
  // A second date is never the store or the amount.
  for (const column of headings?.named.posted ?? []) free.delete(column);
  if (!named) draft = byContent(draft, body, free);

  if (draft.dateCol !== null) {
    const { formats } = dateReadings(cellsOf(body, draft.dateCol));
    draft.dateFormat = formats.length === 1 ? formats[0] : null;
  }
  let leans: SignConvention | null = null;
  if (draft.amountCol !== null) {
    const direction = directionOf(body, draft.amountCol, draft.descCols, card);
    draft.signConvention = direction.sign;
    leans = direction.leans;
  }

  return { mapping: draft, named, sure: named && readsPlainly(draft, rows), leans };
}

/** Every line reads, and money out is not written with a minus, which would arrive as money in. */
function readsPlainly(draft: ColumnDraft, rows: readonly string[][]): boolean {
  const mapping = completeMapping(draft);
  if (mapping === null) return false;
  const body = rows.slice(linesAbove(mapping));
  const read = readRows(body, mapping);
  if (read.rows.length === 0 || read.errors.length > 0) return false;
  const { debitCol } = mapping;
  if (debitCol === null) return true;
  const out = cellsOf(body, debitCol).map((value) => parseAmountToCents(value) ?? 0);
  return out.filter((cents) => cents < 0).length <= out.filter((cents) => cents > 0).length;
}
