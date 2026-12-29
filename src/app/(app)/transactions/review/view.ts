import type { ReviewRow } from '@/lib/review';
import { NO_STORE_KEY, type ReviewData, type ReviewLine } from './types';

/**
 * What the Review tab shows: the server's list with this visit's answers laid over it. Filing takes
 * a purchase out of the list at once, and a newer read of the page always has the last word: a
 * purchase it lists again, undone here or anywhere else, is waiting again.
 */

/** What a store does from now on: ask, or file under this category. */
export type NextChoice = 'ask' | number;

/** What a person changed on a store's line. Nothing is filed until they accept. */
export interface Draft {
  off?: boolean;
  categoryId?: number;
  /** Null is Shared. */
  personId?: number | null;
  nextTime?: 'file' | 'ask';
}

/** `categoryId` is what it is filed under now, also when that was changed beside the list since. */
export interface FiledRow extends ReviewRow {
  /** What stands in for a category: `a split`, `a transfer` or `part of Car loan`. */
  became?: string;
}

/** One store, or one purchase of a store that asks or was answered in the panel, filed on this visit. */
export interface FiledGroup {
  changeId: number;
  key: string;
  name: string;
  where: 'check' | 'ask';
  rows: FiledRow[];
  /** What its store does from now on; null when there is no store, or nothing is decided about it. */
  nextTime: NextChoice | null;
  /** The server's time. */
  at: string;
  /** Undo works until then, by this browser's clock. */
  until: number;
  /** What had been changed on the line, for when it comes back. */
  draft?: Draft;
}

/** A store that asks and was touched on this visit: it keeps its block, its buttons and its place. */
export interface Pin {
  name: string;
  usual: number[];
  nextTime: NextChoice;
  /** Which read of the page it was set over. */
  at: string;
}

export interface Visit {
  filed: readonly FiledGroup[];
  /** Purchases already answered, with the server's time of the answer. */
  answered: Readonly<Record<number, string>>;
  pins: Readonly<Record<string, Pin>>;
}

export interface AskRow {
  row: FiledRow;
  filed: FiledGroup | null;
}

export interface AskLine {
  key: string;
  name: string;
  usual: number[];
  nextTime: NextChoice;
  /** Newest first, filed ones in their old place. */
  rows: AskRow[];
  waiting: ReviewRow[];
  totalCents: number;
}

export interface ReviewView {
  check: ReviewLine[];
  ask: AskLine[];
  /** Filed from the list on this visit, newest first. */
  filed: FiledGroup[];
  /** The same with the purchases of stores that ask: everything filed here that still is. */
  standing: FiledGroup[];
}

const total = (rows: readonly ReviewRow[]) => rows.reduce((sum, row) => sum + row.amountCents, 0);

export function reviewView(data: ReviewData, visit: Visit): ReviewView {
  const waiting = new Set<number>();
  const live = (line: ReviewLine): ReviewLine[] => {
    const rows = line.rows.filter((row) => !((visit.answered[row.id] ?? '') >= data.at));
    for (const row of rows) waiting.add(row.id);
    if (rows.length === 0) return [];
    // The same object while nothing changed, so an unchanged line is not drawn again.
    return [rows.length === line.rows.length ? line : { ...line, rows, totalCents: total(rows) }];
  };
  const listed = { check: data.check.flatMap(live), ask: data.ask.flatMap(live) };
  const filed = visit.filed.flatMap((group) => {
    const rows = group.rows.filter((row) => !waiting.has(row.id));
    return rows.length === 0 ? [] : [rows.length === group.rows.length ? group : { ...group, rows }];
  });

  const isPinned = (line: ReviewLine) => visit.pins[line.key] !== undefined;
  const asking = new Map<string, ReviewLine | null>(
    [...listed.ask, ...listed.check.filter(isPinned)].map((line) => [line.key, line]),
  );
  // A store whose every purchase is filed is in no list any more; its block stays until cleared.
  for (const group of filed) if (group.where === 'ask' && !asking.has(group.key)) asking.set(group.key, null);

  const ask = [...asking].map(([key, line]) => askLine(key, line, filed, visit.pins[key], data.at));
  ask.sort((a, b) => newest(b).localeCompare(newest(a)) || a.name.localeCompare(b.name));
  return { check: listed.check.filter((line) => !isPinned(line)), ask, filed: filed.filter((group) => group.where === 'check'), standing: filed };
}

const newest = (line: AskLine) => line.rows[0]?.row.date ?? '';

function askLine(key: string, line: ReviewLine | null, filed: readonly FiledGroup[], pin: Pin | undefined, readAt: string): AskLine {
  const waiting = line?.rows ?? [];
  const done = filed.filter((group) => group.where === 'ask' && group.key === key);
  const rows: AskRow[] = [
    ...waiting.map((row) => ({ row, filed: null })),
    ...done.flatMap((group) => group.rows.map((row) => ({ row, filed: group }))),
  ].sort((a, b) => b.row.date.localeCompare(a.row.date) || b.row.id - a.row.id);
  const known = line === null ? null : choiceOf(line);
  return {
    key,
    name: line?.name ?? pin?.name ?? done[0]?.name ?? key,
    usual: pin?.usual ?? line?.memory.usual.map((one) => one.categoryId) ?? [],
    nextTime: pin !== undefined && (known === null || pin.at >= readAt) ? pin.nextTime : (known ?? 'ask'),
    rows,
    waiting,
    totalCents: rows.reduce((sum, one) => sum + one.row.amountCents, 0),
  };
}

/** These groups without these purchases, for when one is answered again or waits again. */
export function withoutRows(groups: readonly FiledGroup[], rowIds: readonly number[]): FiledGroup[] {
  return groups.flatMap((group) => {
    const rows = group.rows.filter((row) => !rowIds.includes(row.id));
    return rows.length === group.rows.length ? [group] : rows.length === 0 ? [] : [{ ...group, rows }];
  });
}

/** Where a purchase waits on the page. */
export interface Spot {
  row: ReviewRow;
  line: { where: 'check'; key: string; name: string } | ({ where: 'ask' } & AskLine);
}

/** Every purchase that waits here now. */
export function spotsOf(view: ReviewView): [number, Spot][] {
  return [
    ...view.check.flatMap(({ key, name, rows }) => rows.map((row): [number, Spot] => [row.id, { row, line: { where: 'check', key, name } }])),
    ...view.ask.flatMap((line) => line.waiting.map((row): [number, Spot] => [row.id, { row, line: { where: 'ask', ...line } }])),
  ];
}

export function choiceOf(line: ReviewLine): NextChoice {
  const { nextTime } = line.memory;
  return nextTime.mode === 'file' ? nextTime.categoryId : 'ask';
}

/** The category this line would be filed under, or null when a person has to choose one. */
export const categoryOf = (line: ReviewLine, draft: Draft | undefined): number | null => draft?.categoryId ?? line.categoryId;

/** Goes with the next Accept: it has a category, and nobody took its tick away. */
export const isIncluded = (line: ReviewLine, draft: Draft | undefined): boolean => categoryOf(line, draft) !== null && draft?.off !== true;

/** The one person of all these purchases, or `mixed`. */
export function personOf(rows: readonly ReviewRow[]): number | null | 'mixed' {
  const first = rows[0]?.personId ?? null;
  return rows.every((row) => row.personId === first) ? first : 'mixed';
}

/** `$120.00 on Work expenses`, for one purchase whose category is about the rest of it. */
export function partlyOf(rows: readonly FiledRow[]): string | null {
  const [only, ...others] = rows;
  return only === undefined || others.length > 0 || only.became !== undefined ? null : (only.partly ?? null);
}

/** What these purchases are filed as, in one or two words. Where one is partly on a loan, what the rest of it is. */
export function filedAs(rows: readonly FiledRow[], nameOf: (categoryId: number) => string): string {
  const words = new Set(rows.map((row) => row.became ?? (row.categoryId === null ? 'No category' : nameOf(row.categoryId))));
  return words.size === 1 ? ([...words][0] as string) : 'different categories';
}

export const hasStore = (key: string): boolean => !NO_STORE_KEY.test(key);
