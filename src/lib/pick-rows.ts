import { getDb } from '@/db/client';
import { isSelfScoped, NOT_YOURS_ERROR, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { listCategories } from '@/lib/categories';
import { buildContext, type CategorizeContext } from '@/lib/categorize/engine';
import { decideStores, storeMemory, type SwitchedStore } from '@/lib/categorize/next-time';
import { purchaseAsks } from '@/lib/categorize/stores';
import { captureBefore, recordChange } from '@/lib/changes';
import { fileReview, type FileItem } from '@/lib/review';
import {
  applyEdit,
  editLabel,
  editProblem,
  NO_EDIT_ERROR,
  NO_ROWS_ERROR,
  rowsToEdit,
  switchedDetail,
  waitingAmong,
  type EditedRow,
  type RowEdit,
} from '@/lib/row-edits';
import { bulkAssignToLoan } from '@/lib/transactions';
import { getWarrantyItem } from '@/lib/warranty/items';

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
  kind?: 'spending' | 'transfer';
  note?: string;
  /** The loan all of these are part of. */
  loanId?: number;
}

export type PickRowsResult =
  | {
      ok: true;
      /** The one change the whole press is, or none when nothing was different. */
      changeIds: number[];
      changed: number;
      /** Gone, split into parts, a transfer given a category, or part of that loan or of a bill already. */
      skipped: number;
      switched: SwitchedStore[];
    }
  | { ok: false; error: string };

export const NEXT_TIME_NEEDS_CATEGORY_ERROR = 'Pick the category to file under first.';
export const LOAN_GONE_ERROR = 'That loan no longer exists.';

/** Thrown to take back what was already written when a later part is refused; never escapes this file. */
class Refused extends Error {}

/**
 * One answer for purchases anywhere in the list, waiting in Review or filed long ago: the category,
 * the person, what their stores do next time, the kind, a note, a loan. All of it happens or none
 * of it, and it is one change however many stores it names, so one Undo takes it back.
 */
export function pickForRows(input: { viewer: Viewer; rowIds: number[]; pick: RowPick; at: Date }): PickRowsResult {
  const { viewer, pick, at } = input;
  const { categoryId, personId, nextTime, kind, note, loanId } = pick;
  const ids = [...new Set(input.rowIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return { ok: false, error: NO_ROWS_ERROR };
  if (Object.values(pick).every((value) => value === undefined)) return { ok: false, error: NO_EDIT_ERROR };
  const own = isSelfScoped(viewer);
  if (own && (nextTime !== undefined || loanId !== undefined)) return { ok: false, error: SELF_ONLY_ERROR };
  if (nextTime === 'file' && typeof categoryId !== 'number') return { ok: false, error: NEXT_TIME_NEEDS_CATEGORY_ERROR };
  const filing: RowEdit = given({ categoryId, personId });
  const rest: RowEdit = given({ kind, note });
  const edit: RowEdit = { ...filing, ...rest };
  const problem = Object.keys(edit).length === 0 ? null : editProblem(viewer, edit);
  if (problem !== null) return { ok: false, error: problem };
  const loan = loanId === undefined ? null : getWarrantyItem(loanId, viewer);
  if (loanId !== undefined && loan === null) return { ok: false, error: LOAN_GONE_ERROR };

  try {
    return getDb().transaction(() => {
      let ctx = buildContext();
      const rows = rowsToEdit(ids);
      if (own && rows.some((row) => row.personId !== viewer.id)) throw new Refused(NOT_YOURS_ERROR);
      const waiting = waitingAmong(ids);
      const before = captureBefore({ rowIds: ids }, ctx);
      let skipped = ids.length - rows.length;
      let switched: SwitchedStore[] = [];
      let taught = false;

      // A self-only member's pick is about one purchase and teaches no store, so it is never a filing.
      const toFile = own || typeof categoryId !== 'number' ? [] : rows.filter((row) => waiting.has(row.id));
      const filed = toFile.length === 0 ? rows : rows.filter((row) => !waiting.has(row.id));
      if (typeof categoryId === 'number' && toFile.length > 0) {
        const items = fileItems(toFile, nextTime, ctx).map((item): FileItem => ({ ...item, categoryId, ...given({ personId }) }));
        const done = fileReview({ viewer, items, at, record: false });
        if (!done.ok) throw new Refused(done.error);
        skipped += done.skipped;
        taught = done.taught;
      }
      if (nextTime !== undefined && filed.length > 0) {
        const done = decideStores(
          {
            viewer,
            normalizedMerchants: filed.map((row) => row.merchant),
            nextTime: nextTime === 'ask' ? { mode: 'ask' } : { mode: 'file', categoryId: categoryId as number },
            at,
          },
          ctx,
        );
        if (!done.ok) throw new Refused(done.error);
        taught = true;
      }
      // What the guess learns depends on whether the store asks from now on.
      if (taught) ctx = buildContext();
      if (filed.length > 0 && Object.keys(filing).length > 0) {
        const done = applyEdit({ viewer, rows: filed, waiting, edit: filing, countCorrections: nextTime === undefined, at }, ctx);
        skipped += done.skipped.size;
        switched = done.switched;
      }
      if (Object.keys(rest).length > 0) {
        const done = applyEdit({ viewer, rows, waiting, edit: rest, countCorrections: false, at }, ctx);
        skipped = Math.max(skipped, ids.length - rows.length + done.skipped.size);
      }
      if (loan !== null) {
        const tied = bulkAssignToLoan(rows.map((row) => row.id), loan.id, viewer, at);
        if (tied.changed === 0) throw new Refused(`None of these could be tied to ${loan.name}. They may be part of it or of a bill already.`);
        skipped = Math.max(skipped, ids.length - rows.length + tied.skipped);
      }

      const press = { ...edit, ...given({ nextTime, loanName: loan?.name }) };
      const next = nextTime ?? (taught ? 'file' : undefined);
      const said = !taught || categoryId === undefined ? [] : [next === 'ask' ? 'Next time: Ask me' : `Next time: File as ${nameOf(categoryId)}`];
      const changeId = recordChange(
        {
          userId: viewer.id,
          kind: Object.keys(edit).length > 0 ? 'edit' : loan !== null ? 'part_of' : 'next_time',
          label: editLabel(rows, press, waiting, ctx),
          detail: [...said, ...switchedDetail(switched)].join('. '),
          before,
          at,
        },
        ctx,
      );
      return { ok: true as const, changeIds: changeId === null ? [] : [changeId], changed: ids.length - skipped, skipped, switched };
    });
  } catch (error) {
    if (error instanceof Refused) return { ok: false, error: error.message };
    throw error;
  }
}

/** Only what was said: a choice left out is not the same as one set to nothing. */
function given<T extends object>(choices: T): T {
  return Object.fromEntries(Object.entries(choices).filter(([, value]) => value !== undefined)) as T;
}

function nameOf(categoryId: number | null): string {
  return listCategories({ includeArchived: true }).find((category) => category.id === categoryId)?.name ?? '';
}

/** A store that asks goes on asking after one of its purchases is filed. */
function fileItems(rows: readonly EditedRow[], nextTime: RowPick['nextTime'], ctx: CategorizeContext): Pick<FileItem, 'rowIds' | 'nextTime'>[] {
  if (nextTime !== undefined) return [{ rowIds: rows.map((row) => row.id), nextTime }];
  const memory = storeMemory([...new Set(rows.map((row) => row.merchant))], ctx);
  const asks = (row: EditedRow) =>
    row.merchant !== '' && (memory.get(row.merchant)?.nextTime.mode === 'ask' || purchaseAsks(row.merchant, row.amountCents, ctx));
  return [
    { rowIds: rows.filter((row) => !asks(row)).map((row) => row.id), nextTime: 'file' as const },
    { rowIds: rows.filter(asks).map((row) => row.id), nextTime: 'ask' as const },
  ].filter((item) => item.rowIds.length > 0);
}
