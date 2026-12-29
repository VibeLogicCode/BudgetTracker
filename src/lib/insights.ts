import { and, asc, gte, lt, sql } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { transactions } from '@/db/schema';
import { ownerScope, type Viewer } from '@/lib/auth/viewer';
import { addDaysIso } from '@/lib/dates';
import { listDismissedKeys } from '@/lib/insight-dismissals';
import { formatCents } from '@/lib/money';
import { duplicateChargeKey, subscriptionCreepKey, unusualTransactionKey } from '@/lib/notify/events';
import {
  creepVerdict,
  findDuplicates,
  hasEnoughHouseholdHistory,
  unusualVerdict,
  type SpendRow,
} from '@/lib/predict/anomalies';
import { DUPLICATE_LOOKBACK_DAYS, DUPLICATE_WINDOW_DAYS, UNUSUAL_BASELINE_DAYS, UNUSUAL_LOOKBACK_DAYS } from '@/lib/predict/constants';
import { SPEND_ROW_WHERE } from '@/lib/spend-where';
import { COUNTED_AMOUNT, soleOwnerClause, splitsForTransactions } from '@/lib/splits';

/**
 * v1.13.0 ruling R6 (item AJ / PROD-2). The maths already existed and was tested; it was
 * reachable only as a Telegram or email notification, so a household member with no channel
 * configured never learned that a subscription went up. This module is the READ-ONLY surface
 * for it.
 *
 * WHY IT IS NOT UNDER src/lib/predict/ (micro-ruling M4): tests/ops/predict-invariants.test.ts
 * fails any file in that tree except history.ts that imports @/db. This one needs the database,
 * so it cannot live there.
 *
 * WHY IT DOES NOT REUSE src/lib/notify/evaluate/anomalies.ts's queries (micro-ruling M4): that
 * module is built around a module-level fingerprint cache and per-user enqueue caps, both of
 * which exist to stop a notification firing twice. A page render wants neither, and threading
 * them through a shared helper would be a larger and riskier diff than the one query below.
 */
export type InsightKind = 'unusual' | 'duplicate' | 'creep';

export interface InsightRow {
  kind: InsightKind;
  /**
   * What this finding IS, in the vocabulary the notification outbox already uses
   * (unusualTransactionKey and friends, src/lib/notify/events.ts). Two surfaces naming the same
   * anomaly two different ways is how a dismissal on one of them fails to hold on the other.
   */
  key: string;
  /** The transaction the card row links to. A duplicate pair links to the SECOND charge. */
  transactionId: number;
  date: string;
  merchant: string;
  amountCents: number;
  /** One sentence, already formatted. The card renders it verbatim (MUST-19.11). */
  sentence: string;
}

/** The card is a nudge, not a report. Eight rows is a glance; forty is a second inbox. */
export const INSIGHTS_MAX_ROWS = 8;

/**
 * C-02 fix: `SPEND_ROW_WHERE` (src/lib/spend-where.ts) excludes both transfers and
 * loan-principal movements. A $4,500 lend-out categorised under Groceries is money out and,
 * before this fix, surfaced here as "Needs a look: $4,500 unusual charge" while Budgets and
 * Reports both correctly said $0 -- the same disagreement this task exists to remove, on a
 * third surface.
 *
 * v1.63.0 (plan 2026-11-12, S3): a finding is about a whole charge -- its merchant baseline, its
 * duplicate, its price -- so a personal read keeps a charge only when it is the person's and no part
 * of it is set to anyone else (soleOwnerClause). A shared charge stays in household reads, whole;
 * splitting its baseline per person is not built. v2.1.0: a charge partly on a loan is read at what
 * counts of it (COUNTED_AMOUNT).
 */
function readSlice(sliceStart: string, scope: number | null): SpendRow[] {
  const clauses = [gte(transactions.date, sliceStart), ...SPEND_ROW_WHERE, lt(transactions.amountCents, 0)];
  if (scope !== null) clauses.push(soleOwnerClause(scope));
  const rows = getDb()
    .select({
      id: transactions.id,
      date: transactions.date,
      merchant: transactions.normalizedMerchant,
      categoryId: transactions.categoryId,
      amountCents: COUNTED_AMOUNT,
    })
    .from(transactions)
    .where(and(...clauses))
    .orderBy(asc(transactions.date), asc(transactions.id))
    .all();
  // Split ids are looked up only for rows already in the scoped slice. A split charge's
  // category_id is stale, so it joins no per-category baseline (decision 30); the merchant
  // baseline, duplicates and price rises still see it whole.
  const split = splitsForTransactions(rows.map((row) => row.id));
  return rows.map((row) => ({ ...row, isSplit: split.has(row.id) }));
}

/** The first transaction there is, for one person or (null) the household. */
export function earliestDate(scope: number | null): string | null {
  const row = getDb()
    .select({ first: sql<string | null>`min(${transactions.date})` })
    .from(transactions)
    .where(scope === null ? undefined : soleOwnerClause(scope))
    .get();
  return row?.first ?? null;
}

/**
 * Newest-first, up to `limit` rows. Self-hides entirely (R6) when the household has too
 * little history to have a baseline at all, and respects R2 for a self viewer -- every query
 * below is scoped through ownerScope exactly like the rest of this release's readers.
 */
export function householdInsights(input: {
  today: string;
  viewer: Viewer;
  /**
   * Spec 2026-10-05 §2.1. How many rows: INSIGHTS_MAX_ROWS when omitted (the Dashboard card),
   * null for every finding (the Insights page).
   */
  limit?: number | null;
}): InsightRow[] {
  const { today } = input;
  const scope = ownerScope(input.viewer);

  // The same first gate the notification evaluator applies: a household that has been using
  // the app for a fortnight has no baseline, and a "baseline" drawn from three rows is a guess
  // presented as a finding.
  if (!hasEnoughHouseholdHistory(earliestDate(scope), today)) return [];

  const baselineStart = addDaysIso(today, -UNUSUAL_BASELINE_DAYS);
  const slice = readSlice(baselineStart, scope);
  const lookbackStart = addDaysIso(today, -UNUSUAL_LOOKBACK_DAYS);
  const rows: InsightRow[] = [];

  for (const candidate of slice) {
    if (candidate.date < lookbackStart) continue;
    const merchantSample = slice
      .filter((row) => row.id !== candidate.id && row.merchant === candidate.merchant)
      .map((row) => Math.abs(row.amountCents));
    const categorySample =
      candidate.categoryId === null || candidate.isSplit
        ? []
        : slice.filter((row) => row.id !== candidate.id && !row.isSplit && row.categoryId === candidate.categoryId).map((row) => Math.abs(row.amountCents));
    const verdict = unusualVerdict({ amountCents: candidate.amountCents, merchantSample, categorySample });
    if (verdict === null) continue;
    rows.push({
      kind: 'unusual',
      key: unusualTransactionKey(candidate.id),
      transactionId: candidate.id,
      date: candidate.date,
      merchant: candidate.merchant,
      amountCents: candidate.amountCents,
      sentence: `${formatCents(Math.abs(candidate.amountCents))} at ${candidate.merchant}, usually about ${formatCents(verdict.baselineCents)}.`,
    });
  }

  // Wider than the 14-day lookback so a duplicate pair straddling the boundary keeps its
  // earlier half -- same reasoning as src/lib/notify/evaluate/anomalies.ts's own sliceStart: a
  // superset here is strictly safer, and findDuplicates() itself still enforces (a) the later
  // charge lands within DUPLICATE_LOOKBACK_DAYS of today and (b) the pair's gap is within
  // DUPLICATE_WINDOW_DAYS, so no out-of-window pair can slip through despite the wider input.
  const duplicateSliceStart = addDaysIso(today, -(DUPLICATE_LOOKBACK_DAYS + DUPLICATE_WINDOW_DAYS));
  for (const pair of findDuplicates({ rows: slice.filter((row) => row.date >= duplicateSliceStart), today })) {
    rows.push({
      kind: 'duplicate',
      key: duplicateChargeKey(pair.lowerId, pair.higherId),
      // The SECOND (higher-id) charge: it is the one a person would question, and the one
      // they would reverse.
      transactionId: pair.higherId,
      date: pair.laterDateIso,
      merchant: pair.merchant,
      amountCents: pair.amountCents,
      sentence: `${pair.merchant} charged ${formatCents(Math.abs(pair.amountCents))} twice on ${pair.laterDateIso}.`,
    });
  }

  const byMerchant = new Map<string, SpendRow[]>();
  for (const row of slice) {
    const bucket = byMerchant.get(row.merchant);
    if (bucket) bucket.push(row);
    else byMerchant.set(row.merchant, [row]);
  }
  for (const [merchant, charges] of byMerchant) {
    const verdict = creepVerdict({ charges, today });
    if (verdict === null) continue;
    const source = charges.find((charge) => charge.id === verdict.transactionId);
    if (source === undefined) continue; // defensive: creepVerdict always returns an id from `charges`
    rows.push({
      kind: 'creep',
      key: subscriptionCreepKey(verdict.transactionId),
      transactionId: verdict.transactionId,
      date: verdict.dateIso,
      merchant,
      amountCents: source.amountCents,
      sentence: `${merchant} went from ${formatCents(verdict.baselineCents)} to ${formatCents(verdict.newAmountCents)}.`,
    });
  }

  // Newest first, so the card leads with what just happened.
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.transactionId - a.transactionId));
  /*
    Reported 2026-09-20. Cleared findings come out BEFORE the cap, not after: filtering afterwards
    would leave a gap on a card that was already full, so clearing a row you had checked would cost
    you the ninth finding rather than showing it to you.
  */
  const dismissed = listDismissedKeys();
  const kept = rows.filter((row) => !dismissed.has(row.key));
  const limit = input.limit === undefined ? INSIGHTS_MAX_ROWS : input.limit;
  return limit === null ? kept : kept.slice(0, limit);
}
