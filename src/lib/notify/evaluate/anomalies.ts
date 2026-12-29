import { and, asc, eq, gte, inArray, lt, ne, sql } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { viewerFor } from '@/lib/auth/users';
import { isSelfScoped } from '@/lib/auth/viewer';
import { accounts, transactions } from '@/db/schema';
import { listCategories } from '@/lib/categories';
import { addDaysIso, todayIso } from '@/lib/dates';
import { isEventEnabled, notifiableUsers } from '@/lib/notify/config';
import { familyChannelNeedsOwnPass } from '@/lib/notify/family-pass';
import { CHANNELS, duplicateChargeKey, subscriptionCreepKey, unusualTransactionKey } from '@/lib/notify/events';
import { enqueue, enqueuedAnything } from '@/lib/notify/outbox';
import { renderEvent } from '@/lib/notify/render';
import { creepVerdict, findDuplicates, hasEnoughHouseholdHistory, unusualVerdict, type SpendRow } from '@/lib/predict/anomalies';
import {
  CREEP_BASELINE_DAYS,
  CREEP_LOOKBACK_DAYS,
  CREEP_MAX_PER_EVALUATION,
  DUPLICATE_LOOKBACK_DAYS,
  DUPLICATE_MAX_PER_EVALUATION,
  DUPLICATE_WINDOW_DAYS,
  UNUSUAL_BASELINE_DAYS,
  UNUSUAL_LOOKBACK_DAYS,
  UNUSUAL_MAX_PER_EVALUATION,
  UNUSUAL_MIN_ABS_CENTS,
} from '@/lib/predict/constants';
import { COUNTED_AMOUNT, splitsForTransactions } from '@/lib/splits';
import { NOT_SPLIT_PARENT, SPEND_ROW_WHERE } from '@/lib/spend-where';

/**
 * MUST-10.4: evaluateAnomalies runs on EVERY tick, so it needs the same guard evaluateBudgets
 * uses. A restart clears this cache and costs exactly one extra evaluation, which is dedup
 * safe because enqueue() is itself idempotent.
 */
let lastAnomalyKey: string | null = null;

/** MUST-10.7: called from the shared test reset helper, beside resetBudgetFingerprintForTests. */
export function resetAnomalyFingerprintForTests(): void {
  lastAnomalyKey = null;
}

interface AnomalyParticipant {
  /**
   * v1.32.0 (ruling R23): null is THE FAMILY CHANNEL, evaluating as itself. It is a genuine
   * recipient of these two events -- an admin routes them to the household's group chat through
   * setHouseholdEventPref, which asks nobody's permission and reads nobody's toggles -- and
   * v1.31.0's item-M-8 ruling made a household with no admin subscriber, and therefore no family
   * row at all, the ORDINARY case rather than a corner: participants() below now skips every
   * non-admin, so a household whose one admin leaves both events off used to route them into a
   * silence nothing could explain.
   */
  userId: number | null;
  unusual: boolean;
  duplicate: boolean;
}

interface SliceRow extends SpendRow {
  accountName: string;
}

/**
 * MUST-10.10: a household with no user having either tick event enabled skips the fingerprint
 * query entirely. Zero enabled participants means zero queries.
 *
 * v1.31.0 a ruling (item M-8, .superpowers/sdd/2026-09-02-review-for-opus/whole-branch-review.md): the recipient
 * list for these two events narrows to `role === 'admin'`. Checked FIRST, before either event's
 * isEventEnabled query, so a household of five with one admin costs four fewer queries than
 * checking role last would.
 *
 * Deliberately role, not visibility: an admin whose row says `visibility: 'self'` is treated as
 * unrestricted everywhere else in this codebase (micro-ruling M1, and ownerScope's own shape --
 * see src/lib/auth/viewer.ts), and a household can reasonably have one. Filtering on visibility
 * here would both under-filter (a household-visibility adult who is not an admin would still see
 * another member's merchant and amount, which is exactly the leak this ruling closes) and
 * over-filter (a self-scoped admin would wrongly lose an alert MUST-9.36 says they are entitled
 * to act on).
 */
function participants(): AnomalyParticipant[] {
  const out: AnomalyParticipant[] = [];
  for (const user of notifiableUsers()) {
    if (user.role !== 'admin') continue;
    const unusual = CHANNELS.some((channel) => isEventEnabled(user.id, 'unusual_transaction', channel));
    const duplicate = CHANNELS.some((channel) => isEventEnabled(user.id, 'duplicate_charge', channel));
    if (!unusual && !duplicate) continue;
    out.push({ userId: user.id, unusual, duplicate });
  }
  return out;
}

/**
 * MUST-10.4: one indexed count over the slice both tick detectors read, concatenated with the
 * participant list. MUST-10.5: max(updated_at) is in it so that re-categorising an existing
 * transaction, which changes neither the count nor the max id, still triggers a re-evaluation.
 * That matters because the unusual category baseline depends on category_id.
 */
function fingerprint(sliceStart: string, people: AnomalyParticipant[]): string {
  const row = getDb()
    .select({
      n: sql<number>`count(*)`,
      maxId: sql<number>`coalesce(max(${transactions.id}), 0)`,
      maxUpdated: sql<string>`coalesce(max(${transactions.updatedAt}), '')`,
    })
    .from(transactions)
    .where(gte(transactions.date, sliceStart))
    .get();

  // -1 sorts the family channel first and can never collide with a user id (SQLite rowids start
  // at 1), so routing an event -- or the last subscriber switching one off -- moves this string
  // and the very next tick re-evaluates. Neither writes a transaction, so nothing else here
  // would have noticed.
  const roster = people
    .slice()
    .sort((a, b) => (a.userId ?? -1) - (b.userId ?? -1))
    .map((person) => `${person.userId ?? 'household'}:${person.unusual ? 1 : 0}${person.duplicate ? 1 : 0}`)
    .join(',');
  return `${sliceStart}|${row?.n ?? 0}|${row?.maxId ?? 0}|${row?.maxUpdated ?? ''}|${roster}`;
}

/**
 * MUST-9.10 condition 1's input: the household's plain earliest transaction. Task 8 review
 * ruling (LOW): condition 1 reads "measured from min(transactions.date) to today", with no
 * non-transfer filter; that filter belongs to condition 2's candidate rows, not to this one,
 * and a household whose first-ever row is a transfer has still been using the app that long.
 */
function earliestTransactionDate(): string | null {
  const row = getDb()
    .select({ first: sql<string | null>`min(${transactions.date})` })
    .from(transactions)
    .get();
  return row?.first ?? null;
}

/**
 * The one slice read (MUST-10.9), oldest first so MUST-9.13's cap takes the oldest five.
 *
 * C-02 fix: `SPEND_ROW_WHERE` (src/lib/spend-where.ts) excludes loan-principal movements
 * alongside transfers, the twin of insights.ts's own readSlice -- a categorised lend-out is
 * money out and would otherwise fire an unusual_transaction notification the moment Budgets and
 * Reports both correctly say $0. v2.1.0: a charge partly on a loan is read, here and in the
 * baselines, at what counts of it (COUNTED_AMOUNT).
 */
function readSlice(sliceStart: string): SliceRow[] {
  const rows = getDb()
    .select({
      id: transactions.id,
      date: transactions.date,
      merchant: transactions.normalizedMerchant,
      categoryId: transactions.categoryId,
      amountCents: COUNTED_AMOUNT,
      accountName: accounts.name,
    })
    .from(transactions)
    .innerJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(and(gte(transactions.date, sliceStart), ...SPEND_ROW_WHERE, lt(transactions.amountCents, 0)))
    .orderBy(asc(transactions.date), asc(transactions.id))
    .all();
  // A split charge's category_id is stale (a split never changes it), so it is marked here and
  // gets no category sample in baselineSamples; its merchant baseline, duplicates and price
  // rises still use the whole charge.
  const split = splitsForTransactions(rows.map((row) => row.id));
  return rows.map((row) => ({ ...row, isSplit: split.has(row.id) }));
}

interface CategoryBaselineRow {
  id: number;
  magnitude: number;
}

/**
 * Task 8 review fix (MEDIUM, perf): every candidate in the same category previously re-ran an
 * identical scan of that category's spend. The category's full magnitude list (its own id kept
 * alongside, so a specific candidate can be excluded from it afterward without a second query)
 * is fetched once per evaluation and cached here, keyed by category id.
 */
function categoryBaselineRows(
  categoryId: number,
  yearStart: string,
  cache: Map<number, CategoryBaselineRow[]>,
): CategoryBaselineRow[] {
  const cached = cache.get(categoryId);
  if (cached) return cached;
  const rows = getDb()
    .select({ id: transactions.id, magnitude: sql<number>`abs(${COUNTED_AMOUNT})` })
    .from(transactions)
    .where(
      and(
        gte(transactions.date, yearStart),
        ...SPEND_ROW_WHERE,
        lt(transactions.amountCents, 0),
        NOT_SPLIT_PARENT,
        eq(transactions.categoryId, categoryId),
      ),
    )
    .all();
  cache.set(categoryId, rows);
  return rows;
}

/**
 * One merchant baseline aggregate per candidate (MUST-10.9). MUST-9.11: the tested row is
 * excluded in the WHERE, because including it pulls the median toward the outlier. Selects
 * only the magnitude column (Task 8 review fix): nothing downstream needs the merchant or
 * category text back, only the numbers that feed medianCents.
 */
function merchantBaselineMagnitudes(candidate: SliceRow, yearStart: string): number[] {
  return getDb()
    .select({ magnitude: sql<number>`abs(${COUNTED_AMOUNT})` })
    .from(transactions)
    .where(
      and(
        gte(transactions.date, yearStart),
        ...SPEND_ROW_WHERE,
        lt(transactions.amountCents, 0),
        ne(transactions.id, candidate.id),
        eq(transactions.normalizedMerchant, candidate.merchant),
      ),
    )
    .all()
    .map((row) => row.magnitude);
}

/** The two baselines a candidate needs, per MUST-9.10 condition 4. */
function baselineSamples(
  candidate: SliceRow,
  yearStart: string,
  categoryCache: Map<number, CategoryBaselineRow[]>,
): { merchantSample: number[]; categorySample: number[] } {
  const merchantSample = merchantBaselineMagnitudes(candidate, yearStart);
  const categorySample =
    candidate.categoryId === null || candidate.isSplit
      ? []
      : categoryBaselineRows(candidate.categoryId, yearStart, categoryCache)
          .filter((row) => row.id !== candidate.id)
          .map((row) => row.magnitude);
  return { merchantSample, categorySample };
}

interface UnusualFinding {
  row: SliceRow;
  baselineCents: number;
  baselineKind: 'merchant' | 'category';
}

function findUnusual(slice: SliceRow[], today: string): UnusualFinding[] {
  const lookbackStart = addDaysIso(today, -UNUSUAL_LOOKBACK_DAYS);
  const yearStart = addDaysIso(today, -UNUSUAL_BASELINE_DAYS);
  // Task 8 review fix (MEDIUM, perf): shared across every candidate in this call, so a category
  // with several candidates in the same evaluation is queried once, not once per candidate.
  const categoryCache = new Map<number, CategoryBaselineRow[]>();
  const findings: UnusualFinding[] = [];
  for (const row of slice) {
    // MUST-9.13: oldest first, and stop querying once the cap is met. The remainder are simply
    // not enqueued; this is a deliberate cap on noise, not a queue.
    if (findings.length >= UNUSUAL_MAX_PER_EVALUATION) break;
    // MUST-9.10 condition 2 bounds the window on both sides ("within the last 14 days"). Task 8
    // review fix (LOW): a future-dated row (a post-dated entry or a bad import) is not "within
    // the last 14 days" either, so it is excluded here rather than treated as a candidate.
    if (row.date < lookbackStart || row.date > today) continue;
    // MUST-9.10 condition 3, checked before any baseline query (Task 8 review fix, MEDIUM,
    // perf): a spend under the floor can never be unusual no matter what the baseline says, so
    // there is nothing worth querying for yet.
    if (Math.abs(row.amountCents) < UNUSUAL_MIN_ABS_CENTS) continue;
    const { merchantSample, categorySample } = baselineSamples(row, yearStart, categoryCache);
    const verdict = unusualVerdict({ amountCents: row.amountCents, merchantSample, categorySample });
    if (verdict === null) continue;
    findings.push({ row, baselineCents: verdict.baselineCents, baselineKind: verdict.baselineKind });
  }
  return findings;
}

/**
 * MUST-9.36: unusual_transaction and duplicate_charge stay household-wide in what they NAME. The
 * merchant, amount and account are read from readSlice() with no attribution filter, because a
 * large charge is a household fact and filtering it by attributed_user_id would hide exactly the
 * charges nobody has claimed yet -- scoping those figures to one person's own transactions would
 * gut the feature: an anomaly alert is only useful when it names the charge somebody did not
 * recognise.
 *
 * v1.31.0 a ruling (item M-8, .superpowers/sdd/2026-09-02-review-for-opus/whole-branch-review.md): what changes is
 * WHO is told, not what they are told. participants() above filters the recipient list to
 * `role === 'admin'`, so a household's children -- and any other non-admin member -- receive
 * neither event any more, personally or otherwise. The two rejected alternatives: scoping the
 * figures per recipient (rejected above, as it guts the feature) and dropping the two events
 * outright (rejected because a duplicate or unusually large charge on a household card is a
 * genuine early warning worth keeping). MUST-9.36's "household fact" reasoning is therefore
 * narrowed in AUDIENCE, not overturned: it survives intact for the people who can act on it.
 *
 * Both events are householdEligible (events.ts), so an admin may additionally route either to
 * the family channel exactly as before this ruling -- that is a distinct, admin-opted-into
 * decision (setHouseholdEventPref) from the personal-delivery audience this ruling narrows, and
 * nothing here disables it. See enqueue()'s familyChannelOnly docblock and
 * tests/ops/enqueue-family-channel.test.ts for why no such flag is needed at this call site:
 * with recipients already admin-only, and an admin never self-scoped for this purpose (above),
 * there is no self-scoped personal delivery left for familyChannelOnly to withhold.
 */
export function evaluateAnomalies(input: { now: Date; tz: string }): number {
  // v1.32.0 (ruling R23): the family channel is added to the roster as a recipient in its own
  // right, per event, when it is subscribed and nobody in the household is. It then travels
  // through the fingerprint, the history gate and the fire loop below as any other participant
  // does -- there is no second copy of when-to-fire anywhere, only one more row in `people`.
  const householdPass = {
    unusual: familyChannelNeedsOwnPass('unusual_transaction'),
    duplicate: familyChannelNeedsOwnPass('duplicate_charge'),
  };
  const people = participants();
  if (householdPass.unusual || householdPass.duplicate) {
    people.push({ userId: null, unusual: householdPass.unusual, duplicate: householdPass.duplicate });
  }
  if (people.length === 0) {
    lastAnomalyKey = null;
    return 0;
  }

  const today = todayIso(input.now, input.tz);
  // Wider than the 14-day unusual window so a duplicate pair straddling the boundary keeps its
  // earlier half. A superset is strictly safer for the fingerprint.
  const sliceStart = addDaysIso(today, -(DUPLICATE_LOOKBACK_DAYS + DUPLICATE_WINDOW_DAYS));

  const key = fingerprint(sliceStart, people);
  if (key === lastAnomalyKey) return 0;

  if (!hasEnoughHouseholdHistory(earliestTransactionDate(), today)) {
    lastAnomalyKey = key;
    return 0;
  }

  const slice = readSlice(sliceStart);
  const categoryNames = new Map(listCategories({ includeArchived: true }).map((category) => [category.id, category.name]));
  const unusual = findUnusual(slice, today);
  const duplicates = findDuplicates({ rows: slice, today }).slice(0, DUPLICATE_MAX_PER_EVALUATION);

  let fired = 0;
  for (const person of people) {
    if (person.unusual) {
      for (const finding of unusual) {
        const { subject, body } = renderEvent({
          event: 'unusual_transaction',
          merchant: finding.row.merchant,
          accountName: finding.row.accountName,
          dateIso: finding.row.date,
          amountCents: finding.row.amountCents,
          baselineCents: finding.baselineCents,
          baselineKind: finding.baselineKind,
          categoryName: finding.row.categoryId === null ? null : (categoryNames.get(finding.row.categoryId) ?? null),
        });
        const result = enqueue({
          userId: person.userId,
          eventId: 'unusual_transaction',
          dedupKey: unusualTransactionKey(finding.row.id),
          subject,
          body,
          at: input.now,
        });
        if (enqueuedAnything(result)) fired += 1;
      }
    }
    if (person.duplicate) {
      for (const pair of duplicates) {
        const { subject, body } = renderEvent({
          event: 'duplicate_charge',
          merchant: pair.merchant,
          amountCents: pair.amountCents,
          earlierDateIso: pair.earlierDateIso,
          laterDateIso: pair.laterDateIso,
        });
        const result = enqueue({
          userId: person.userId,
          eventId: 'duplicate_charge',
          dedupKey: duplicateChargeKey(pair.lowerId, pair.higherId),
          subject,
          body,
          at: input.now,
        });
        if (enqueuedAnything(result)) fired += 1;
      }
    }
  }

  // MUST-10.6: recorded only after every participant has been processed without throwing.
  // Recording it first would let one participant's transient error burn the fingerprint for
  // the whole household.
  lastAnomalyKey = key;
  return fired;
}

/**
 * MUST-9.18: the user's daily slot. A price increase is not urgent enough to warrant a
 * per-tick scan, and 35 days of lookback means a container that was off for a week loses
 * nothing, so this needs no fingerprint (MUST-10.8).
 *
 * v1.32.0 (ruling R23): also called once from the household's own daily slot with `userId: null`,
 * when the family channel is subscribed to subscription_creep and nobody in the household is.
 */
export function evaluateSubscriptionCreep(input: { userId: number | null; now: Date; tz: string }): number {
  // v1.32.0 (R23): null is THE HOUSEHOLD'S own pass, run from the household's own daily slot in
  // evaluate/index.ts. Every figure this event names is already household-wide -- the merchant
  // grouping below has no attribution filter -- so the room's message is the same render a
  // member's pass would have produced, and there is nothing here to re-scope for it.
  const recipient = input.userId;
  if (recipient === null) {
    if (!familyChannelNeedsOwnPass('subscription_creep')) return 0;
  } else if (!CHANNELS.some((channel) => isEventEnabled(recipient, 'subscription_creep', channel))) {
    return 0;
  }
  // v1.58.1: the merchant reads below are household-wide, so a self-scoped recipient's personal
  // pass is skipped, as unusual_transaction and duplicate_charge already are for non-admins.
  if (recipient !== null) {
    const viewer = viewerFor(recipient);
    if (viewer === null || isSelfScoped(viewer)) return 0;
  }

  const today = todayIso(input.now, input.tz);
  const recentStart = addDaysIso(today, -CREEP_LOOKBACK_DAYS);
  const yearStart = addDaysIso(today, -CREEP_BASELINE_DAYS);

  // Only merchants with a charge inside the lookback can possibly fire, so the year-long read
  // below is bounded by that list rather than by the whole table.
  const recentMerchants = getDb()
    .selectDistinct({ merchant: transactions.normalizedMerchant })
    .from(transactions)
    .where(and(gte(transactions.date, recentStart), ...SPEND_ROW_WHERE, lt(transactions.amountCents, 0)))
    .all()
    .map((row) => row.merchant);
  if (recentMerchants.length === 0) return 0;

  const rows = getDb()
    .select({
      id: transactions.id,
      date: transactions.date,
      merchant: transactions.normalizedMerchant,
      categoryId: transactions.categoryId,
      amountCents: COUNTED_AMOUNT,
    })
    .from(transactions)
    .where(
      and(
        gte(transactions.date, yearStart),
        ...SPEND_ROW_WHERE,
        lt(transactions.amountCents, 0),
        inArray(transactions.normalizedMerchant, recentMerchants),
      ),
    )
    .orderBy(asc(transactions.normalizedMerchant), asc(transactions.date), asc(transactions.id))
    .all();

  const byMerchant = new Map<string, SpendRow[]>();
  for (const row of rows) {
    const group = byMerchant.get(row.merchant) ?? [];
    group.push(row);
    byMerchant.set(row.merchant, group);
  }

  const findings: { merchant: string; verdict: NonNullable<ReturnType<typeof creepVerdict>> }[] = [];
  for (const [merchant, charges] of byMerchant) {
    const verdict = creepVerdict({ charges, today });
    if (verdict === null) continue;
    findings.push({ merchant, verdict });
  }
  findings.sort((a, b) => (a.verdict.dateIso === b.verdict.dateIso
    ? a.verdict.transactionId - b.verdict.transactionId
    : a.verdict.dateIso < b.verdict.dateIso ? -1 : 1));

  let fired = 0;
  for (const finding of findings.slice(0, CREEP_MAX_PER_EVALUATION)) {
    const { subject, body } = renderEvent({
      event: 'subscription_creep',
      merchant: finding.merchant,
      dateIso: finding.verdict.dateIso,
      newAmountCents: finding.verdict.newAmountCents,
      baselineCents: finding.verdict.baselineCents,
      priorCount: finding.verdict.priorCount,
    });
    const result = enqueue({
      userId: recipient,
      eventId: 'subscription_creep',
      dedupKey: subscriptionCreepKey(finding.verdict.transactionId),
      subject,
      body,
      at: input.now,
    });
    if (enqueuedAnything(result)) fired += 1;
  }
  return fired;
}
