import { and, inArray } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { transactions } from '@/db/schema';
import { isSelfScoped, NOT_YOURS_ERROR, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { listAttributablePeople } from '@/lib/auth/users';
import { listCategories } from '@/lib/categories';
import { buildContext, fileRowsByHand, REVIEW_WHERE, setTransferFlag, type CategorizeContext } from '@/lib/categorize/engine';
import { categoryProblem, noteCorrections, type SwitchedStore } from '@/lib/categorize/next-time';
import { storeKey, storeName } from '@/lib/categorize/stores';
import { captureBefore, recordChange } from '@/lib/changes';
import { UNKNOWN_SPLIT_PERSON_ERROR } from '@/lib/splits';
import { bulkSetAttribution, bulkSetNotes, TRANSACTION_NOTE_MAX_CHARS } from '@/lib/transactions';

export interface RowEdit {
  /** Null takes the category away, so the purchase waits in Review again. */
  categoryId?: number | null;
  /** Null is Shared. */
  personId?: number | null;
  kind?: 'spending' | 'transfer';
  note?: string | null;
}

export type EditRowsResult =
  | {
      ok: true;
      /** Null when nothing was different. */
      changeId: number | null;
      /** Rows the edit could not be made on: gone, split into parts, or a transfer given a category. */
      skipped: number;
      /** Stores this edit made ask, because it was the second purchase moved away from them. */
      switched: SwitchedStore[];
    }
  | { ok: false; error: string };

/** One wording each, one place. */
export const NO_ROWS_ERROR = 'Pick at least one transaction.';
export const NO_EDIT_ERROR = 'Nothing was changed.';
export const NOTE_TOO_LONG_ERROR = `A note can be up to ${TRANSACTION_NOTE_MAX_CHARS} characters.`;

interface Row {
  id: number;
  merchant: string;
  amountCents: number;
  categoryId: number | null;
  isTransfer: boolean;
  personId: number | null;
}

const ID_CHUNK = 400;

function readRows(ids: readonly number[]): Row[] {
  const out: Row[] = [];
  for (let offset = 0; offset < ids.length; offset += ID_CHUNK) {
    out.push(
      ...getDb()
        .select({
          id: transactions.id,
          merchant: transactions.normalizedMerchant,
          amountCents: transactions.amountCents,
          categoryId: transactions.categoryId,
          isTransfer: transactions.isTransfer,
          personId: transactions.attributedUserId,
        })
        .from(transactions)
        .where(inArray(transactions.id, ids.slice(offset, offset + ID_CHUNK)))
        .all(),
    );
  }
  return out;
}

/** Which of these purchases still wait in Review. */
export function waitingAmong(ids: readonly number[]): Set<number> {
  const out = new Set<number>();
  for (let offset = 0; offset < ids.length; offset += ID_CHUNK) {
    const rows = getDb()
      .select({ id: transactions.id })
      .from(transactions)
      .where(and(inArray(transactions.id, ids.slice(offset, offset + ID_CHUNK)), REVIEW_WHERE))
      .all();
    for (const row of rows) out.add(row.id);
  }
  return out;
}

/**
 * Changes transactions a person is looking at: category, person, spending or transfer, note. It is
 * one change, so one Undo takes all of it back.
 *
 * It never writes what a store does next time. The one thing it can set off is the app's own
 * switch: the second purchase moved away from the category a store files under makes the store ask
 * (noteCorrections). Filing a purchase that still waits in Review corrects nothing.
 *
 * A self-only member can set a category and a note on their own purchases. Theirs is a choice about
 * one purchase: it counts toward no store and looks for no loan or bill.
 */
export function editRows(input: { viewer: Viewer; rowIds: number[]; edit: RowEdit; at: Date }): EditRowsResult {
  const { viewer, edit, at } = input;
  const own = isSelfScoped(viewer);
  const ids = [...new Set(input.rowIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return { ok: false, error: NO_ROWS_ERROR };
  if (own && (edit.personId !== undefined || edit.kind !== undefined)) return { ok: false, error: SELF_ONLY_ERROR };
  if (edit.categoryId === undefined && edit.personId === undefined && edit.kind === undefined && edit.note === undefined) {
    return { ok: false, error: NO_EDIT_ERROR };
  }
  const note = edit.note === undefined ? undefined : edit.note?.trim() || null;
  if (typeof note === 'string' && note.length > TRANSACTION_NOTE_MAX_CHARS) return { ok: false, error: NOTE_TOO_LONG_ERROR };
  if (edit.categoryId !== undefined && edit.categoryId !== null) {
    const problem = categoryProblem(edit.categoryId);
    if (problem !== null) return { ok: false, error: problem };
  }
  const person = edit.personId;
  if (person !== undefined && person !== null && !listAttributablePeople().some((one) => one.id === person)) {
    return { ok: false, error: UNKNOWN_SPLIT_PERSON_ERROR };
  }

  return getDb().transaction(() => {
    const rows = readRows(ids);
    if (own && rows.some((row) => row.personId !== viewer.id)) return { ok: false as const, error: NOT_YOURS_ERROR };
    const known = rows.map((row) => row.id);
    const skipped = new Set(ids.filter((id) => !known.includes(id)));
    const ctx = buildContext();
    const waiting = waitingAmong(known);
    const before = captureBefore({ rowIds: known }, ctx);
    const wasTransfer = new Set(rows.filter((row) => row.isTransfer).map((row) => row.id));

    if (edit.kind !== undefined) {
      const isTransfer = edit.kind === 'transfer';
      for (const row of rows) {
        if (row.isTransfer === isTransfer) continue;
        const flagged = setTransferFlag({ transactionId: row.id, isTransfer, userId: viewer.id, actorRole: viewer.role, learnRule: false, at });
        if (!flagged.ok) skipped.add(row.id);
      }
    }
    if (person !== undefined) bulkSetAttribution(known, person, at);
    if (note !== undefined) bulkSetNotes(known, note, at);

    let switched: SwitchedStore[] = [];
    if (edit.categoryId !== undefined) {
      const { categoryId } = edit;
      const done = fileRowsByHand({ rowIds: known, categoryId, matchPayments: !own, selfOnly: own, at }, ctx);
      for (const id of done.skipped) skipped.add(id);
      if (!own && categoryId !== null) {
        const moved = new Set(done.filed);
        switched = noteCorrections(
          {
            moved: rows
              .filter((row) => moved.has(row.id) && !waiting.has(row.id) && !wasTransfer.has(row.id))
              .map((row) => ({ merchant: row.merchant, amountCents: row.amountCents, fromCategoryId: row.categoryId })),
            toCategoryId: categoryId,
            at,
          },
          ctx,
        );
      }
    }

    const changeId = recordChange(
      {
        userId: viewer.id,
        kind: 'edit',
        label: editLabel(rows, { ...edit, note }, waiting, ctx),
        detail: switched.map((store) => `${store.name} asks from now on`).join('. '),
        before,
        at,
      },
      ctx,
    );
    return { ok: true as const, changeId, skipped: skipped.size, switched };
  });
}

/** `Corner Bistro: General to Restaurants`, `12 transactions: Groceries, person set to Sam`. */
function editLabel(rows: readonly Row[], edit: RowEdit, waiting: ReadonlySet<number>, ctx: CategorizeContext): string {
  const all = new Map(listCategories({ includeArchived: true }).map((category) => [category.id, category.name]));
  const only = rows.length === 1 ? (rows[0] as Row) : null;
  const keys = new Set(rows.map((row) => (row.merchant === '' ? `row:${row.id}` : storeKey(row.merchant, ctx))));
  const name = rows[0] !== undefined && rows[0].merchant !== '' ? storeName(rows[0].merchant, ctx) : 'No name';
  const what = only !== null ? name : keys.size === 1 ? `${name}, ${rows.length} purchases` : `${rows.length} transactions`;

  const parts: string[] = [];
  if (edit.categoryId !== undefined) {
    const to = edit.categoryId === null ? null : (all.get(edit.categoryId) ?? '');
    const from = only !== null && !waiting.has(only.id) && only.categoryId !== null ? all.get(only.categoryId) : undefined;
    parts.push(to === null ? 'back to Review' : from !== undefined ? `${from} to ${to}` : `filed as ${to}`);
  }
  if (edit.kind !== undefined) parts.push(edit.kind === 'transfer' ? 'marked as a transfer' : 'counted as spending');
  if (edit.personId !== undefined) {
    const to = edit.personId === null ? 'Shared' : (listAttributablePeople().find((person) => person.id === edit.personId)?.name ?? '');
    parts.push(`person set to ${to}`);
  }
  if (edit.note !== undefined) {
    if (only === null && parts.length === 0) return edit.note === null ? `Note removed from ${rows.length}` : `Note added to ${rows.length}`;
    parts.push(edit.note === null ? 'note removed' : 'note changed');
  }
  return `${what}: ${parts.join(', ')}`;
}
