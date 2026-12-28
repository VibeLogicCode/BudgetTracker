import { and, inArray } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { transactions } from '@/db/schema';
import type { Viewer } from '@/lib/auth/viewer';
import { REVIEW_WHERE } from '@/lib/categorize/engine';
import { reviewStores, type ReviewWhy } from '@/lib/review';

export type WaitingCounts = Record<ReviewWhy, number>;

/** Of the purchases these imports added, how many wait in Review and why, as Review itself says it. */
export function waitingFrom(importIds: readonly number[], viewer: Viewer): WaitingCounts {
  const counts: WaitingCounts = { new: 0, asks: 0, suggested: 0, none: 0 };
  if (importIds.length === 0) return counts;
  const added = new Set(
    getDb()
      .select({ id: transactions.id })
      .from(transactions)
      .where(and(inArray(transactions.importId, [...importIds]), REVIEW_WHERE))
      .all()
      .map((row) => row.id),
  );
  if (added.size === 0) return counts;
  const { check, ask } = reviewStores(viewer);
  for (const store of [...check, ...ask]) counts[store.why] += store.rows.filter((row) => added.has(row.id)).length;
  return counts;
}
