import type { RecentChange } from '@/lib/changes';
import type { DuplicateCandidate, ImportOrigin } from '@/lib/import/origin';
import type { FileItem, ReviewStore } from '@/lib/review';
import type { TransferPair } from '@/lib/transfer-pairs';

/** What the Review tab and the server say to each other. Safe in the browser. */

export interface ReviewLine extends ReviewStore {
  /** The category came from the local AI, not from anything the household filed. */
  byAi?: true;
}

/** An imported purchase held back because it looks like one already here. */
export interface HeldRow {
  id: number;
  date: string;
  amountCents: number;
  description: string;
  accountName: string;
  origin: ImportOrigin;
  /** The one it looks like; null when that has been deleted since. */
  twin: DuplicateCandidate | null;
  /** When it was held back: its place in the list. */
  heldAt: string;
  mayDelete: boolean;
}

export interface ReviewData {
  /** When this was read, by the server's clock: what was filed later is not in it. */
  at: string;
  today: string;
  /** One answer per store. */
  check: ReviewLine[];
  /** One answer per purchase. */
  ask: ReviewLine[];
  pairs: TransferPair[];
  held: HeldRow[];
}

export type Refused = { error: string };

export interface Filed {
  error?: undefined;
  /** When it was filed, by the server's clock. */
  at: string;
  /** One change per store, with the purchases it filed. */
  changes: { changeId: number; rowIds: number[] }[];
  filed: number;
  stores: number;
  /** Filed or deleted by somebody else before this arrived. */
  skipped: number;
}

export interface Undone {
  error?: undefined;
  at: string;
  /** Every change it took back: the ones asked for, and the later ones that stood on them. */
  undone: number[];
  /** How many purchases wait here again because of it. */
  back: number;
}

/** What the store of each of these purchases does next time; null when nothing is decided. */
export interface StoreAnswers {
  error?: undefined;
  nextTimes: Record<number, 'ask' | number | null>;
}

/** `at` is when an answer about two entries, or a change, was taken back. */
export type Done = { error?: undefined; at?: string };
export type { FileItem, RecentChange };

/** The store key of a purchase the bank gave no name: it stands alone, and nothing is remembered for it. */
export const NO_STORE_KEY = /^row:/;

/** As long as the server takes a change back (UNDO_MINUTES in lib/changes). */
export const UNDO_FOR_MS = 15 * 60_000;
