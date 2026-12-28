import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { billInstallments, warrantyItemTypes, warrantyItems } from '@/db/schema';
import { ownerScope, type Viewer } from '@/lib/auth/viewer';
import type { BudgetRow } from '@/lib/budgets';

export interface SinkingFund {
  categoryId: number;
  itemId: number;
  itemName: string;
  /** The next unpaid installment on that bill. */
  dueDate: string;
  targetCents: number;
  /** The budgets row's own carryCents -- what rollover has already accumulated. */
  carriedCents: number;
}

/**
 * v1.13.0 ruling R11 (item AQ), micro-ruling M9. READ-SIDE ONLY. It changes no limit, no
 * rollover and no total; it joins what the budgets page already has (a row with a carryCents)
 * to what the bills side already has (an unpaid installment on a linked item) so the row can
 * say what it is saving for.
 *
 * The report explicitly refused a per-category monthly target: rollover IS the envelope, and
 * this is the sentence that makes it legible. Do not add a target column here later without
 * reopening R11.
 *
 * One entry per category -- the SOONEST unpaid installment wins when two linked bills share
 * one (billInstallments is ordered due_date ASC, id ASC, and only the first match per category
 * is kept).
 */
export function sinkingFundsFor(input: {
  month: string;
  today: string;
  rows: BudgetRow[];
  viewer: Viewer;
}): Map<number, SinkingFund> {
  const carryByCategory = new Map<number, number>();
  for (const row of input.rows) {
    // A bill linked to a parent saves up in the parent's own row; the parent line's figure also
    // holds what its children have saved for themselves.
    const own = row.children.length === 0 ? row : row.everythingElse;
    carryByCategory.set(row.categoryId, own?.carryCents ?? 0);
    for (const child of row.children) carryByCategory.set(child.categoryId, child.carryCents);
  }

  const scope = ownerScope(input.viewer);
  const clauses = [eq(warrantyItemTypes.kind, 'bill'), isNotNull(warrantyItems.budgetCategoryId), isNull(billInstallments.paidAt)];
  if (scope !== null) clauses.push(eq(warrantyItems.ownerUserId, scope));

  const rows = getDb()
    .select({
      categoryId: warrantyItems.budgetCategoryId,
      itemId: warrantyItems.id,
      itemName: warrantyItems.name,
      dueDate: billInstallments.dueDate,
      amountCents: billInstallments.amountCents,
    })
    .from(billInstallments)
    .innerJoin(warrantyItems, eq(warrantyItems.id, billInstallments.itemId))
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(and(...clauses))
    .orderBy(asc(billInstallments.dueDate), asc(billInstallments.id))
    .all();

  const out = new Map<number, SinkingFund>();
  for (const row of rows) {
    if (row.categoryId === null) continue;
    if (out.has(row.categoryId)) continue;
    const carriedCents = carryByCategory.get(row.categoryId);
    if (carriedCents === undefined) continue;
    out.set(row.categoryId, {
      categoryId: row.categoryId,
      itemId: row.itemId,
      itemName: row.itemName,
      dueDate: row.dueDate,
      targetCents: row.amountCents,
      carriedCents,
    });
  }
  return out;
}
