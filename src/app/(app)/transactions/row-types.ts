import type { CategoryLike } from '@/lib/category-order';
import type { SplitRow } from '@/lib/splits';
import type { LoanDirection } from '@/lib/warranty/constants';

/** What the transaction screens and their server actions say to each other. Types only, safe in the browser. */

export interface Named {
  id: number;
  name: string;
}

export type StoreNextTime = { mode: 'file'; categoryId: number } | { mode: 'ask' } | { mode: 'unset' };

export interface PanelStore {
  key: string;
  name: string;
  /** This purchase's own bank text, which the amount option matches on. */
  merchant: string;
  nextTime: StoreNextTime;
  /** What the store filed under before the app made it ask, while that can still be brought back. */
  switchedFrom: Named | null;
}

export interface PanelLink {
  kind: 'loan' | 'bill';
  itemId: number;
  name: string;
  /** Which payment of a bill it is, `due Mar 3`. */
  detail: string | null;
  /** How much of the transaction it takes, without its sign. */
  cents: number;
  /** What was owed on the loan before this paid it back, when that is less than the transaction. */
  owedCents: number | null;
}

export interface PanelLoan extends Named {
  direction: LoanDirection;
  /** Everything owed on it today, interest so far included. Null when it has no balance. */
  owingCents: number | null;
}

export interface PanelPart extends SplitRow {
  /** The loan it is on, by name; `A loan` for somebody who cannot see it. */
  loan: string | null;
}

export interface PanelDue {
  installmentId: number;
  itemId: number;
  label: string;
}

/** What was said about "Is this store a bill?". */
export type BillAnswer = 'recurring' | 'not_recurring';

/** Everything the panel shows about one transaction, read for one viewer. */
export interface PanelData {
  id: number;
  name: string;
  bankText: string;
  renamed: boolean;
  /** `Mar 9`, with the year when it is not this one. */
  day: string;
  accountName: string;
  /** The viewer's own part of it, for a self-only member. */
  amountCents: number;
  transfer: boolean;
  /** Still in Review: `categoryId` is then only a suggestion, or null. */
  waiting: boolean;
  categoryId: number | null;
  filedBy: string | null;
  personId: number | null;
  personName: string | null;
  note: string;
  parts: PanelPart[];
  /** Divided by hand, so its parts are listed. False with one part on a loan: that still reads as one purchase. */
  divided: boolean;
  /** How much `categoryId` is about when parts take some of it, signed. Null without parts, or when each has its own answer. */
  restCents: number | null;
  /** What that leaves out: `$120.00 on Work expenses`. */
  partly: string | null;
  store: PanelStore | null;
  /** Whether its store is a bill, or null when the question makes no sense here. */
  bill: BillAnswer | 'unset' | null;
  /** The amounts "about this much" means for this purchase. */
  about: { minCents: number; maxCents: number };
  links: PanelLink[];
  /** The loan it pays, when that and no category is what it was filed as. */
  paysLoan: string | null;
  loans: PanelLoan[];
  dues: PanelDue[];
  categories: CategoryLike[];
  people: Named[];
  /** A category and a note are all this viewer may set. */
  selfOnly: boolean;
  canDelete: boolean;
  imported: boolean;
}

export type RowSaved =
  | {
      ok: true;
      message: string;
      /** What Undo takes back; empty when nothing changed or it cannot be undone. */
      changeIds: number[];
      /** When it was done, by the server's clock. */
      at: string;
      row: PanelData | null;
      /** The loan this started. */
      loanId?: number;
    }
  | { ok: false; error: string };

/** A save that worked. */
export type SavedRow = Extract<RowSaved, { ok: true }>;

export type RowsSaved = { ok: true; message: string; changeIds: number[] } | { ok: false; error: string };

export interface RowEditInput {
  rowId: number;
  categoryId?: number | null;
  /** Null is Shared. */
  personId?: number | null;
  kind?: 'spending' | 'transfer';
  note?: string;
}

/** What a transaction pays, or `unlink` to take that away again. `amountCents`, without a sign, is for only part of it. */
export type PartOf =
  | { kind: 'loan'; itemId: number; amountCents?: number }
  | { kind: 'bill'; itemId: number; installmentId: number }
  | { kind: 'unlink'; itemId: number };

export interface RowsEditInput {
  rowIds: number[];
  categoryId?: number;
  personId?: number | null;
  nextTime?: 'file' | 'ask';
  kind?: 'spending' | 'transfer';
  note?: string;
  loanId?: number;
}
