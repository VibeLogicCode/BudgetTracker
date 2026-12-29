import { and, eq, like } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { settings, warrantyItems, warrantyItemTypes } from '@/db/schema';
import { deleteSetting, setSetting } from '@/lib/settings';

/**
 * "Still right": somebody looked at a loan's balance and it needs no change.
 *
 * Kept apart from the statements on purpose. A statement is where a loan's balance is counted from,
 * and one dated today would cut an open interest period short. This only answers the reminder, so no
 * figure moves. One date per loan in `settings`; loan ids are never used twice.
 */
const PREFIX = 'loan_balance_checked:';

/** When each loan's balance was last said to be right, by item id. */
export function loanBalanceChecks(): Map<number, string> {
  const rows = getDb().select().from(settings).where(like(settings.key, `${PREFIX}%`)).all();
  return new Map(rows.map((row) => [Number(row.key.slice(PREFIX.length)), row.value]));
}

/** Stores the check, or takes it back (Undo). False when there is no such loan. */
export function setLoanBalanceCheck(input: { itemId: number; on: string; checked: boolean }): boolean {
  const loan = getDb()
    .select({ id: warrantyItems.id })
    .from(warrantyItems)
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(and(eq(warrantyItems.id, input.itemId), eq(warrantyItemTypes.kind, 'loan')))
    .get();
  if (loan === undefined) return false;
  if (input.checked) setSetting(`${PREFIX}${input.itemId}`, input.on);
  else deleteSetting(`${PREFIX}${input.itemId}`);
  return true;
}
