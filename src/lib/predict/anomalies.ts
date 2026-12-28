import { daysBetweenIso } from '@/lib/dates';
import {
  CREEP_LOOKBACK_DAYS,
  CREEP_MIN_ABS_CENTS,
  CREEP_MIN_CHARGES,
  CREEP_MIN_PCT,
  CREEP_MONTHLY_GAP_MAX_DAYS,
  CREEP_MONTHLY_GAP_MIN_DAYS,
  CREEP_YEARLY_GAP_MAX_DAYS,
  CREEP_YEARLY_GAP_MIN_DAYS,
  DUPLICATE_LOOKBACK_DAYS,
  DUPLICATE_MIN_ABS_CENTS,
  DUPLICATE_WINDOW_DAYS,
  RECURRING_IMPORT_LAG_DAYS,
  RECURRING_MIN_CHARGES,
  RECURRING_STALE_GRACE_DAYS,
  STEADY_MAX_PRICES,
  STEADY_MIN_CHARGES,
  STEADY_RECENT_CHARGES,
  STEADY_TOLERANCE_CENTS,
  STEADY_TOLERANCE_PCT,
  UNUSUAL_MIN_ABS_CENTS,
  UNUSUAL_MIN_HOUSEHOLD_HISTORY_DAYS,
  UNUSUAL_MIN_SAMPLES,
  UNUSUAL_MULTIPLE,
} from '@/lib/predict/constants';
import { medianCents } from '@/lib/predict/stats';

/**
 * The three anomaly detectors, PURE (MUST-2.1). They decide over rows a caller has already
 * read; the queries live in src/lib/notify/evaluate/anomalies.ts.
 */

/** One non-transfer spend row, as the evaluator reads it. amountCents is signed. */
export interface SpendRow {
  id: number;
  date: string;
  merchant: string;
  categoryId: number | null;
  amountCents: number;
  /** Has split parts: its category_id is stale, so it joins no per-category baseline. */
  isSplit?: boolean;
}

/** MUST-9.10 condition 1: a first import has no baseline to be unusual against. */
export function hasEnoughHouseholdHistory(firstDateIso: string | null, today: string): boolean {
  if (firstDateIso === null) return false;
  return daysBetweenIso(firstDateIso, today) >= UNUSUAL_MIN_HOUSEHOLD_HISTORY_DAYS;
}

export interface UnusualVerdict {
  baselineCents: number;
  baselineKind: 'merchant' | 'category';
}

/**
 * MUST-9.10 conditions 2 to 5. Both samples arrive with the tested row already excluded
 * (MUST-9.11): including it pulls the median toward the outlier and makes a large charge
 * partly responsible for deciding it is not large.
 *
 * A zero baseline is refused because every charge is three times zero.
 */
export function unusualVerdict(input: {
  amountCents: number;
  merchantSample: number[];
  categorySample: number[];
}): UnusualVerdict | null {
  if (input.amountCents >= 0) return null;
  const spend = Math.abs(input.amountCents);
  if (spend < UNUSUAL_MIN_ABS_CENTS) return null;

  const kind: 'merchant' | 'category' | null =
    input.merchantSample.length >= UNUSUAL_MIN_SAMPLES
      ? 'merchant'
      : input.categorySample.length >= UNUSUAL_MIN_SAMPLES
        ? 'category'
        : null;
  if (kind === null) return null;

  const baselineCents = medianCents(kind === 'merchant' ? input.merchantSample : input.categorySample);
  if (baselineCents === null || baselineCents <= 0) return null;
  if (spend < UNUSUAL_MULTIPLE * baselineCents) return null;
  return { baselineCents, baselineKind: kind };
}

export interface CreepVerdict {
  transactionId: number;
  dateIso: string;
  newAmountCents: number;
  baselineCents: number;
  priorCount: number;
}

/** The two cadences this app recognises. Weekly and quarterly are out of scope (MUST-9.15). */
export type RecurringCadence = 'monthly' | 'yearly';

/**
 * MUST-9.15's two bands, now returning WHICH one matched rather than a bare yes.
 *
 * F-05 (v1.31.0) needs the name of the band to say "monthly" or "yearly" on a card and to pick
 * the staleness allowance below; creepVerdict needs only the yes/no it always had, and
 * isRecurringGap() is kept as its one-line caller so that reading stays byte-identical. One
 * definition of "what a monthly gap is", two callers -- the alternative (a second pair of
 * comparisons inside the new detector) is how the Reports/Budgets spend disagreement started.
 */
function recurringBand(medianGapDays: number): RecurringCadence | null {
  if (medianGapDays >= CREEP_MONTHLY_GAP_MIN_DAYS && medianGapDays <= CREEP_MONTHLY_GAP_MAX_DAYS) return 'monthly';
  if (medianGapDays >= CREEP_YEARLY_GAP_MIN_DAYS && medianGapDays <= CREEP_YEARLY_GAP_MAX_DAYS) return 'yearly';
  return null;
}

/** MUST-9.15: monthly and yearly are the two bands. Weekly and quarterly are out of scope. */
function isRecurringGap(medianGapDays: number): boolean {
  return recurringBand(medianGapDays) !== null;
}

/** The band's own upper edge, which is what "how late may the newest charge be" is measured from. */
function bandMaxDays(cadence: RecurringCadence): number {
  return cadence === 'monthly' ? CREEP_MONTHLY_GAP_MAX_DAYS : CREEP_YEARLY_GAP_MAX_DAYS;
}

/**
 * MUST-9.15 and MUST-9.16, over one merchant's non-transfer spend rows from the last
 * CREEP_BASELINE_DAYS, ascending by date. Returns the newest charge when its price went up.
 *
 * MUST-9.17: the next month's charge at the new price does not fire again, because by then
 * the median of the preceding charges has moved and the percentage condition fails.
 */
export function creepVerdict(input: { charges: SpendRow[]; today: string }): CreepVerdict | null {
  const charges = [...input.charges].sort((a, b) => (a.date === b.date ? a.id - b.id : a.date < b.date ? -1 : 1));
  if (charges.length < CREEP_MIN_CHARGES) return null;

  const gaps: number[] = [];
  for (let index = 1; index < charges.length; index += 1) {
    gaps.push(daysBetweenIso(charges[index - 1].date, charges[index].date));
  }
  const medianGap = medianCents(gaps);
  if (medianGap === null || !isRecurringGap(medianGap)) return null;

  const latest = charges[charges.length - 1];
  if (daysBetweenIso(latest.date, input.today) > CREEP_LOOKBACK_DAYS) return null;

  const preceding = charges.slice(0, -1).map((charge) => Math.abs(charge.amountCents));
  const baselineCents = medianCents(preceding);
  if (baselineCents === null || baselineCents <= 0) return null;

  const newAmountCents = Math.abs(latest.amountCents);
  if (newAmountCents <= baselineCents) return null;

  const rise = newAmountCents - baselineCents;
  // Both thresholds, so neither a large cheap subscription nor a tiny expensive one slips
  // through on a technicality.
  if (rise * 100 < baselineCents * CREEP_MIN_PCT) return null;
  if (rise < CREEP_MIN_ABS_CENTS) return null;

  return { transactionId: latest.id, dateIso: latest.date, newAmountCents, baselineCents, priorCount: preceding.length };
}

/**
 * The charges a verdict reads: money out, dated today or earlier, oldest first. One definition for
 * recurringVerdict, formingRhythm and the Insights read model's marked rows (src/lib/recurring.ts),
 * so a row and a verdict never count different charges.
 */
export function chargesAsOf<T extends SpendRow>(charges: readonly T[], today: string): T[] {
  return charges
    .filter((charge) => charge.amountCents < 0 && charge.date <= today)
    .sort((a, b) => (a.date === b.date ? a.id - b.id : a.date < b.date ? -1 : 1));
}

/** Spec 2026-10-06 §2.3. A band, and the median gap it was read from. */
export interface RecurringRhythm {
  cadence: RecurringCadence;
  /** Median days between charges. Next expected is the last charge plus this. */
  medianGapDays: number;
}

/** Days between consecutive charges; `charges` is oldest first (chargesAsOf). */
function gapsOf(charges: SpendRow[]): number[] {
  const gaps: number[] = [];
  for (let index = 1; index < charges.length; index += 1) {
    gaps.push(daysBetweenIso(charges[index - 1].date, charges[index].date));
  }
  return gaps;
}

/**
 * Spec 2026-10-06 §2.3. The one reading of "these charges sit in a band": two charges or more
 * (chargesAsOf: money out, not in the future), the median gap in a band, and EVERY gap in that same
 * band. No freshness check, which is the point: a Known merchant's next expected date is measured
 * from this rhythm, and that date matters most once the charges have stopped. recurringVerdict and
 * formingRhythm put their own charge counts and freshness on top.
 *
 * Every gap must itself sit in the band the median chose -- not just the median (2026-09-02
 * review, I-1). At three charges there are exactly two gaps, and medianCents() of two values is
 * their mean, not an observed interval: gaps of 1 and 59 days average to 30 and, without this
 * check, would read as a confident "Monthly" though neither gap is a month. Requiring the band on
 * every gap is what stops a mean from posing as a rhythm, at any count.
 */
export function recurringRhythm(input: { charges: SpendRow[]; today: string }): RecurringRhythm | null {
  const charges = chargesAsOf(input.charges, input.today);
  if (charges.length < 2) return null;
  const gaps = gapsOf(charges);
  const medianGapDays = medianCents(gaps);
  if (medianGapDays === null) return null;
  const cadence = recurringBand(medianGapDays);
  if (cadence === null || !gaps.every((gap) => recurringBand(gap) === cadence)) return null;
  return { cadence, medianGapDays };
}

/** Spec 2026-10-06 §2.3. A rhythm, and how many charges the run it was read from holds. */
export interface TrailingRhythm extends RecurringRhythm {
  /** The run's gaps plus one. */
  chargeCount: number;
}

/**
 * Spec 2026-10-06 §2.3. The rhythm a merchant charges on NOW: the newest gap names the band, and the
 * run extends back over every earlier gap in that same band, stopping at the first one outside it. Read
 * for Known rows -- a merchant the household marked, or a covered rhythm gone quiet -- where one skipped
 * month or a billing-day change years ago must not hide a late charge today. No freshness check.
 * recurringRhythm stays the strict whole-window reading that recurringVerdict (Looks) and formingRhythm
 * (Forming) put their counts and freshness on.
 */
export function trailingRhythm(input: { charges: SpendRow[]; today: string }): TrailingRhythm | null {
  const charges = chargesAsOf(input.charges, input.today);
  if (charges.length < 2) return null;
  const gaps = gapsOf(charges);
  const cadence = recurringBand(gaps[gaps.length - 1]);
  if (cadence === null) return null;
  let start = gaps.length - 1;
  while (start > 0 && recurringBand(gaps[start - 1]) === cadence) start -= 1;
  const run = gaps.slice(start);
  const medianGapDays = medianCents(run);
  if (medianGapDays === null) return null;
  return { cadence, medianGapDays, chargeCount: run.length + 1 };
}

/** Are two amounts the same price, give or take the steady tolerance? Signs are ignored. */
export function samePrice(aCents: number, bCents: number): boolean {
  const a = Math.abs(aCents);
  const b = Math.abs(bCents);
  const gap = Math.abs(a - b);
  return gap <= STEADY_TOLERANCE_CENTS || gap * 100 <= b * STEADY_TOLERANCE_PCT;
}

/**
 * Does this merchant charge the same amount every month? Read from the newest STEADY_RECENT_CHARGES of
 * the run it is charging on now: STEADY_MIN_CHARGES in a row must each be the same price as the middle
 * one, and the whole stretch may hold STEADY_MAX_PRICES prices. Not the newest three, so a price rise
 * does not turn a counted charge back into a question; and not any three ever, so three alike baskets
 * long ago do not make a bill of a shop.
 */
export function steadyMonthly(input: { charges: SpendRow[]; today: string }): boolean {
  const rhythm = trailingRhythm(input);
  if (rhythm === null || rhythm.cadence !== 'monthly') return false;
  const recent = chargesAsOf(input.charges, input.today)
    .slice(-Math.min(rhythm.chargeCount, STEADY_RECENT_CHARGES))
    .map((charge) => Math.abs(charge.amountCents));

  const prices: number[] = [];
  for (const cents of recent) {
    if (!prices.some((price) => samePrice(cents, price))) prices.push(cents);
  }
  if (prices.length > STEADY_MAX_PRICES) return false;

  for (let start = 0; start + STEADY_MIN_CHARGES <= recent.length; start += 1) {
    const three = recent.slice(start, start + STEADY_MIN_CHARGES);
    const middle = medianCents(three) as number;
    if (three.every((cents) => samePrice(cents, middle))) return true;
  }
  return false;
}

/**
 * Is a charge last seen on `lastDate` still running? Judged by how far the bank's news on its
 * account reaches (`readThrough`), so a late import never ends a subscription, up to
 * RECURRING_IMPORT_LAG_DAYS of silence.
 */
export function stillCharging(input: {
  lastDate: string;
  cadence: RecurringCadence;
  today: string;
  readThrough: string;
}): boolean {
  const allowed = bandMaxDays(input.cadence) + RECURRING_STALE_GRACE_DAYS;
  return (
    daysBetweenIso(input.lastDate, input.readThrough) <= allowed &&
    daysBetweenIso(input.lastDate, input.today) <= allowed + RECURRING_IMPORT_LAG_DAYS
  );
}

/**
 * F-05 (2026-09-02 review, v1.31.0). What creepVerdict already knew, asked as a different
 * question: not "did this merchant's price go up" but "is this merchant charging on a cadence at
 * all, and is it still charging". PURE, beside creepVerdict, because it decides over the same
 * rows from the same 25-35 / 350-380 day bands -- putting it anywhere else would have meant a
 * second, drifting definition of a monthly charge.
 *
 * WHAT THIS RETURNS IS A CADENCE, NOT A SUBSCRIPTION. Nothing here can distinguish a streaming
 * service from a once-a-month grocery shop or a utility bill that varies: they produce the same
 * dates. The verdict deliberately carries no `isSubscription`, no confidence score and no
 * category guess, so no caller can render a claim this function did not make -- the household
 * decides what a row is, by recording it (F-05's "Track"). This is the same rule three v1.30.0
 * fixes rest on: state what was measured, never what it implies.
 *
 * `charges` is ONE merchant's spend rows over a window at least RECURRING_LOOKBACK_DAYS wide,
 * in any order. Amounts are signed as the ledger stores them; the verdict reports magnitudes.
 */
export interface RecurringVerdict {
  cadence: RecurringCadence;
  /** How many charges the cadence was read from -- the card prints it, so a 3-charge row and a
   *  30-charge row are not presented as equally established. */
  chargeCount: number;
  medianGapDays: number;
  /** The newest charge: what "Track" prefills from, and what the card's amount/date columns say. */
  latestId: number;
  latestDateIso: string;
  /** Magnitude, not the ledger's negative. */
  latestAmountCents: number;
  /** Median magnitude across every charge -- the honest answer to "what does this usually cost",
   *  and how a variable bill shows itself when it sits well away from the latest amount. */
  typicalCents: number;
}

export function recurringVerdict(input: { charges: SpendRow[]; today: string }): RecurringVerdict | null {
  // A refund or a reversal on the same merchant is not one of its charges, and a future-dated
  // row (a post-dated entry, a bad import) is not evidence of anything yet -- the same L-8
  // reasoning findDuplicates() applies below.
  const charges = chargesAsOf(input.charges, input.today);
  if (charges.length < RECURRING_MIN_CHARGES) return null;
  // The band, every gap inside it (recurringRhythm carries the I-1 reasoning).
  const rhythm = recurringRhythm({ charges, today: input.today });
  if (rhythm === null) return null;

  /**
   * STILL charging, not "once charged". This is the condition the wide window (see
   * RECURRING_LOOKBACK_DAYS) makes load-bearing: a subscription cancelled two years ago has a
   * textbook monthly median gap inside that window, and listing it as a current commitment
   * would be the exact overclaim F-05 is written to avoid. One band-width plus a small grace,
   * so a renewal read a fortnight after its anniversary still counts and one read a year late
   * does not.
   */
  const latest = charges[charges.length - 1];
  if (daysBetweenIso(latest.date, input.today) > bandMaxDays(rhythm.cadence) + RECURRING_STALE_GRACE_DAYS) return null;

  const typicalCents = medianCents(charges.map((charge) => Math.abs(charge.amountCents)));
  if (typicalCents === null) return null;

  return {
    cadence: rhythm.cadence,
    chargeCount: charges.length,
    medianGapDays: rhythm.medianGapDays,
    latestId: latest.id,
    latestDateIso: latest.date,
    latestAmountCents: Math.abs(latest.amountCents),
    typicalCents,
  };
}

/**
 * Spec 2026-10-05 §2.3, forming rhythms. One charge short of what recurringVerdict needs: exactly
 * RECURRING_MIN_CHARGES - 1 charges, every gap in one band, the newest inside that band's
 * allowance. Returns the band. Spec 2026-10-06 §2.2: the Forming tier's membership test.
 */
export function formingRhythm(input: { charges: SpendRow[]; today: string }): RecurringCadence | null {
  const charges = chargesAsOf(input.charges, input.today);
  if (charges.length !== RECURRING_MIN_CHARGES - 1) return null;
  const rhythm = recurringRhythm({ charges, today: input.today });
  if (rhythm === null) return null;
  const latest = charges[charges.length - 1];
  if (daysBetweenIso(latest.date, input.today) > bandMaxDays(rhythm.cadence) + RECURRING_STALE_GRACE_DAYS) return null;
  return rhythm.cadence;
}

export interface DuplicatePair {
  lowerId: number;
  higherId: number;
  merchant: string;
  amountCents: number;
  earlierDateIso: string;
  laterDateIso: string;
}

/**
 * MUST-9.20 to MUST-9.23. `rows` covers the last DUPLICATE_LOOKBACK_DAYS + DUPLICATE_WINDOW_DAYS
 * days, so a pair whose later half sits on the lookback boundary still has its earlier half.
 *
 * MUST-9.21: everything reaching here already survived transactions_dedup_uq and the
 * SimpleFIN external_id index, so it is either a genuine second charge or a bank reporting
 * one charge twice. The message says exactly that.
 */
export function findDuplicates(input: { rows: SpendRow[]; today: string }): DuplicatePair[] {
  const groups = new Map<string, SpendRow[]>();
  for (const row of input.rows) {
    if (row.amountCents >= 0) continue;
    if (Math.abs(row.amountCents) < DUPLICATE_MIN_ABS_CENTS) continue;
    const key = `${row.merchant}\u0000${row.amountCents}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  const pairs: DuplicatePair[] = [];
  for (const group of groups.values()) {
    const ordered = group.slice().sort((a, b) => (a.date === b.date ? a.id - b.id : a.date < b.date ? -1 : 1));
    for (let index = 1; index < ordered.length; index += 1) {
      const later = ordered[index];
      // L-8: aligned with the unusual detector (src/lib/notify/evaluate/anomalies.ts), which
      // also rejects a future-dated row (a post-dated entry or a bad import) rather than
      // treating it as "within the last N days". Sorted ascending, so once `later` clears this
      // check every earlier row in the same group does too.
      if (later.date > input.today) continue;
      if (daysBetweenIso(later.date, input.today) > DUPLICATE_LOOKBACK_DAYS) continue;
      // MUST-9.23: the single NEAREST earlier match, never all of them. Three identical
      // charges on three consecutive days produce two events, not three.
      const earlier = ordered[index - 1];
      if (daysBetweenIso(earlier.date, later.date) > DUPLICATE_WINDOW_DAYS) continue;
      pairs.push({
        lowerId: Math.min(earlier.id, later.id),
        higherId: Math.max(earlier.id, later.id),
        merchant: later.merchant,
        amountCents: later.amountCents,
        earlierDateIso: earlier.date,
        laterDateIso: later.date,
      });
    }
  }
  return pairs.sort((a, b) => (a.laterDateIso === b.laterDateIso ? a.higherId - b.higherId : a.laterDateIso < b.laterDateIso ? -1 : 1));
}
