import { inArray } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { transactions } from '@/db/schema';
import { isSelfScoped, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { buildContext } from '@/lib/categorize/engine';
import { setNextTime, storeMemory, type SwitchedStore } from '@/lib/categorize/next-time';
import { purchaseAsks, storeKey } from '@/lib/categorize/stores';
import { fileReview, type FileItem } from '@/lib/review';
import { editRows, NO_EDIT_ERROR, NO_ROWS_ERROR, waitingAmong, type RowEdit } from '@/lib/row-edits';

export interface RowPick {
  /** Null takes the category away, so the purchase waits in Review again. */
  categoryId?: number | null;
  /** Null is Shared. */
  personId?: number | null;
  /**
   * What the stores of these purchases do from now on. Left out, a purchase still waiting is filed
   * the way Review files it (its store remembers the answer, unless it is a store that asks), and
   * one that is already filed changes nothing about its store.
   */
  nextTime?: 'file' | 'ask';
}

export type PickRowsResult =
  | {
      ok: true;
      /** One press can make more than one change; undoChanges takes them all back together. */
      changeIds: number[];
      changed: number;
      /** Gone, split into parts, or a transfer given a category. */
      skipped: number;
      switched: SwitchedStore[];
    }
  | { ok: false; error: string };

export const NEXT_TIME_NEEDS_CATEGORY_ERROR = 'Pick the category to file under first.';

/** Thrown to take back what was already written when a later part is refused; never escapes this file. */
class Refused extends Error {}

/**
 * One answer for purchases anywhere in the list, waiting in Review or filed long ago: the category,
 * the person, and what their stores do next time. All of it happens or none of it.
 */
export function pickForRows(input: { viewer: Viewer; rowIds: number[]; pick: RowPick; at: Date }): PickRowsResult {
  const { viewer, pick, at } = input;
  const { categoryId, personId, nextTime } = pick;
  const ids = [...new Set(input.rowIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return { ok: false, error: NO_ROWS_ERROR };
  if (categoryId === undefined && personId === undefined && nextTime === undefined) return { ok: false, error: NO_EDIT_ERROR };
  const own = isSelfScoped(viewer);
  if (own && nextTime !== undefined) return { ok: false, error: SELF_ONLY_ERROR };
  if (nextTime === 'file' && typeof categoryId !== 'number') return { ok: false, error: NEXT_TIME_NEEDS_CATEGORY_ERROR };

  try {
    return getDb().transaction(() => {
      const out = { ok: true as const, changeIds: [] as number[], changed: 0, skipped: 0, switched: [] as SwitchedStore[] };
      // A self-only member's pick is about one purchase and teaches no store, so it is never a filing.
      const waiting = own || typeof categoryId !== 'number' ? new Set<number>() : waitingAmong(ids);
      const filed = ids.filter((id) => !waiting.has(id));

      if (typeof categoryId === 'number' && waiting.size > 0) {
        const items = fileItems([...waiting], nextTime).map((item): FileItem => ({
          ...item,
          categoryId,
          ...(personId === undefined ? {} : { personId }),
        }));
        const done = fileReview({ viewer, items, at });
        if (!done.ok) throw new Refused(done.error);
        out.changeIds.push(...done.changeIds);
        out.changed += done.filed;
        out.skipped += done.skipped;
      }

      if (filed.length > 0 && (categoryId !== undefined || personId !== undefined)) {
        const edit: RowEdit = { ...(categoryId === undefined ? {} : { categoryId }), ...(personId === undefined ? {} : { personId }) };
        const done = editRows({ viewer, rowIds: filed, edit, at });
        if (!done.ok) throw new Refused(done.error);
        if (done.changeId !== null) out.changeIds.push(done.changeId);
        out.changed += filed.length - done.skipped;
        out.skipped += done.skipped;
        out.switched = done.switched;
      }

      if (nextTime !== undefined) {
        for (const merchant of storesAmong(filed)) {
          const done = setNextTime({
            viewer,
            normalizedMerchant: merchant,
            nextTime: nextTime === 'ask' ? { mode: 'ask' } : { mode: 'file', categoryId: categoryId as number },
            at,
          });
          if (!done.ok) throw new Refused(done.error);
          if (done.changeId !== null) out.changeIds.push(done.changeId);
        }
        // Somebody just said what these stores do, so the app's own switch is not news.
        out.switched = [];
      }
      return out;
    });
  } catch (error) {
    if (error instanceof Refused) return { ok: false, error: error.message };
    throw error;
  }
}

interface Purchase {
  id: number;
  merchant: string;
  amountCents: number;
}

function purchases(ids: readonly number[]): Purchase[] {
  const out: Purchase[] = [];
  for (let offset = 0; offset < ids.length; offset += 400) {
    out.push(
      ...getDb()
        .select({ id: transactions.id, merchant: transactions.normalizedMerchant, amountCents: transactions.amountCents })
        .from(transactions)
        .where(inArray(transactions.id, ids.slice(offset, offset + 400)))
        .all(),
    );
  }
  return out;
}

/** A store that asks goes on asking after one of its purchases is filed. */
function fileItems(ids: number[], nextTime: RowPick['nextTime']): Pick<FileItem, 'rowIds' | 'nextTime'>[] {
  if (nextTime !== undefined) return [{ rowIds: ids, nextTime }];
  const ctx = buildContext();
  const rows = purchases(ids);
  const memory = storeMemory([...new Set(rows.map((row) => row.merchant))], ctx);
  const asks = (row: Purchase) =>
    row.merchant !== '' && (memory.get(row.merchant)?.nextTime.mode === 'ask' || purchaseAsks(row.merchant, row.amountCents, ctx));
  return [
    { rowIds: rows.filter((row) => !asks(row)).map((row) => row.id), nextTime: 'file' as const },
    { rowIds: rows.filter(asks).map((row) => row.id), nextTime: 'ask' as const },
  ].filter((item) => item.rowIds.length > 0);
}

/** One bank text for each store among these purchases; a purchase with no name has no store. */
function storesAmong(ids: readonly number[]): string[] {
  const ctx = buildContext();
  const byKey = new Map<string, string>();
  for (const { merchant } of purchases(ids)) {
    const key = storeKey(merchant, ctx);
    if (merchant !== '' && !byKey.has(key)) byKey.set(key, merchant);
  }
  return [...byKey.values()];
}
