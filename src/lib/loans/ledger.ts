/**
 * The loan ledger engine: what a loan has cost, period by period, from facts alone.
 *
 * PURE, and guarded as such (MUST-13.1' G2, extended to this file in v1.48.0). No database, no
 * clock, no direction value. The caller supplies today's date and movements already signed in the
 * loan's frame, and applies loanSignedDelta on the way in -- this file must never learn which way
 * a loan points, because that knowledge has exactly one home (ruling P4).
 *
 * WHY A CYCLE AND NOT A CALENDAR MONTH. v1.47.0 charged interest on the 1st of each calendar month
 * because the anchor gave no other day to use. A loan agreement says otherwise: interest is charged
 * monthly from the date of the loan, and a statement is dated on the lender's own cycle day. So a
 * period here runs posting day to posting day (C1), and a household comparing this to a statement
 * is comparing the same span of days rather than one that happens to overlap.
 *
 * WHY DAILY BALANCES. A payment made on the 15th genuinely halves what the second half of the
 * month costs; charging a whole month on the opening balance overstates it, and the owner asked
 * directly what happens when 5k lands mid-month. Every basis except the two that are defined
 * otherwise therefore charges on the average daily balance (A2).
 */
import { addDaysIso, daysBetweenIso } from '@/lib/dates';
import { chargeCents, ratePpb, type InterestBasis, type Movement } from '@/lib/loans/interest';

/**
 * A date range the engine cannot walk: a start point a century before today, or a posting day that
 * never resolves. Typed so a caller can degrade (a loan page showing no ledger) instead of taking
 * the request down -- one corrupt date used to 500 the dashboard, reports and net worth alike.
 */
export class LedgerRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerRangeError';
  }
}

/** Parts per billion, matching interest.ts. Derived rates are integers in this unit. */
const PPB = 1_000_000_000;

/** C1. The day of the month a loan posts: its own, or the day it was borrowed. */
export function postingDayFor(purchaseDate: string, postingDay: number | null): number {
  return postingDay ?? Number(purchaseDate.slice(8, 10));
}

function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

/**
 * The posting day in a given month, clamped to the month's own end.
 *
 * A loan borrowed on the 31st has no 31st in February. Clamping to the 28th there and returning to
 * the 31st in March is what a lender does, and it is why the clamp lives here rather than in a
 * caller: every date this file produces has to agree about it.
 */
function clampedDate(year: number, month1: number, day: number): string {
  const clamped = Math.min(day, daysInMonth(year, month1));
  return `${year}-${String(month1).padStart(2, '0')}-${String(clamped).padStart(2, '0')}`;
}

/** The posting date in a 'YYYY-MM' month, clamped to the month's end. Pure: no clock, no database. */
export function postingDateInMonth(month: string, day: number): string {
  return clampedDate(Number(month.slice(0, 4)), Number(month.slice(5, 7)), day);
}

/**
 * The first posting date STRICTLY after `afterIso`.
 *
 * Strictly, because a date that is itself a posting date opens the next period rather than closing
 * one -- otherwise a loan anchored on its own posting day would produce a zero-length period.
 *
 * Month arithmetic, not "add 31 days": two clamped months in a row (Jan 30 -> Feb 28 -> Mar 30)
 * must stay two periods, and a day-count walk would collapse them.
 */
export function nextPostingDate(afterIso: string, postingDay: number): string {
  let year = Number(afterIso.slice(0, 4));
  let month = Number(afterIso.slice(5, 7));
  for (let guard = 0; guard < 24; guard++) {
    const candidate = clampedDate(year, month, postingDay);
    if (candidate > afterIso) return candidate;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  // Unreachable: two months of candidates always clear any date inside one month.
  throw new LedgerRangeError('nextPostingDate found no date after ' + afterIso);
}

/**
 * The last posting date STRICTLY before `beforeIso`. The mirror of nextPostingDate, and the way a
 * period learns the length of the CYCLE it belongs to: a period that starts mid-cycle is a fragment
 * of the cycle ending on its own posting date, not a short cycle of its own (C2, A2).
 */
export function previousPostingDate(beforeIso: string, postingDay: number): string {
  let year = Number(beforeIso.slice(0, 4));
  let month = Number(beforeIso.slice(5, 7));
  for (let guard = 0; guard < 24; guard++) {
    const candidate = clampedDate(year, month, postingDay);
    if (candidate < beforeIso) return candidate;
    month -= 1;
    if (month < 1) {
      month = 12;
      year -= 1;
    }
  }
  // Unreachable, for the same reason nextPostingDate's guard is.
  throw new LedgerRangeError('previousPostingDate found no date before ' + beforeIso);
}

export interface PeriodBoundary {
  start: string;
  /** Exclusive: the posting date, and the next period's start. */
  end: string;
  /** C3. Its end has arrived, so it is written down and left alone. */
  closed: boolean;
}

/**
 * Every period from the start point to the one containing today, in order.
 *
 * Always ends with exactly one OPEN period -- the one interest is still accruing in. Callers rely
 * on that: it is where "accrued so far" comes from, and it is the only period a late payment can
 * still change without a correction.
 */
export function periodBoundaries(startIso: string, postingDay: number, todayIso: string): PeriodBoundary[] {
  const out: PeriodBoundary[] = [];
  let start = startIso;
  for (let guard = 0; guard < 1200; guard++) {
    const end = nextPostingDate(start, postingDay);
    const closed = end <= todayIso;
    out.push({ start, end, closed });
    if (!closed) return out;
    start = end;
  }
  // A hundred years of periods means a corrupt start date, not a long loan.
  throw new LedgerRangeError('periodBoundaries did not reach today from ' + startIso);
}

/**
 * A1. One balance per day in [startIso, endIsoExclusive): what was owed at the END of that day.
 *
 * A movement counts from the day it lands, which is the convention a bank uses for a payment and
 * the one the owner would check against: money paid on the 15th is not owed on the 15th.
 *
 * Clamped at zero. An overpayment leaves nothing owing rather than a negative balance that would
 * quietly earn interest the other way.
 */
export function dailyBalances(
  startIso: string,
  endIsoExclusive: string,
  openingCents: number,
  movements: Movement[],
): number[] {
  const byDate = new Map<string, number>();
  for (const movement of movements) {
    if (movement.date < startIso || movement.date >= endIsoExclusive) continue;
    byDate.set(movement.date, (byDate.get(movement.date) ?? 0) + movement.amountCents);
  }
  const days = daysBetweenIso(startIso, endIsoExclusive);
  const out: number[] = [];
  let balance = openingCents;
  for (let i = 0; i < days; i++) {
    balance = Math.max(0, balance + (byDate.get(addDaysIso(startIso, i)) ?? 0));
    out.push(balance);
  }
  return out;
}

/** R1. A rate and how it is charged, in force from a date. */
export interface RateInForce {
  effectiveFrom: string;
  rateBps: number;
  basis: InterestBasis;
}

/**
 * R1. The rate that applied on a given day: the newest row effective on or before it.
 *
 * Null before the first row, and a day with a null rate costs nothing. That is deliberate -- a loan
 * whose history starts in August has no opinion about July, and inventing one would make up interest
 * for a time nobody described.
 */
export function rateOn(date: string, history: readonly RateInForce[]): RateInForce | null {
  let found: RateInForce | null = null;
  for (const row of history) {
    if (row.effectiveFrom > date) continue;
    if (found === null || row.effectiveFrom >= found.effectiveFrom) found = row;
  }
  return found;
}

/** One rate for a whole period, or the history, read day by day. */
type Rates = RateInForce | null | readonly RateInForce[];

/** What some days at one rate cost, before rounding. `sum` is their balances added up. */
function chargeAt(rate: RateInForce | null, sum: number, days: number, cycleDays: number, principalCents: number | null): number {
  if (rate === null || rate.basis === 'none' || rate.rateBps <= 0 || days === 0) return 0;
  const ppb = ratePpb(rate.rateBps, rate.basis);
  /*
    A DAILY rate on each day's balance, summed and rounded once -- NOT compounded within the
    period. Unpaid interest still compounds, but at the posting date, when it joins the balance the
    next period is charged on. Compounding inside the period as well would charge interest on
    interest the lender has not yet posted, and would break the v1.47.0 pin ($20,000 at 8% costs
    $131.51 over thirty days) that a household has already checked against a statement.

    No pro-rating: the day count is already inside `sum`, which is what makes this basis right for a
    balance that moves every day.
  */
  if (rate.basis === 'apr_daily') return (sum * ppb) / PPB;
  /*
    The monthly bases charge one periodic rate per CYCLE, so a fragment of a cycle is pro-rated by
    the cycle's own length -- not by the fragment's. Twelve days of a thirty-one day cycle cost
    12/31 of a month; dividing by twelve would charge a full month for twelve days, which is what a
    mid-statement anchor would otherwise do to the period it lands in.
  */
  const base = rate.basis === 'simple_on_principal' ? (principalCents ?? 0) : sum / days;
  return (base * ppb * days) / (PPB * cycleDays);
}

/**
 * What had built up by the end of each day, before rounding. Each day is charged at the rate in force
 * THAT day: a rate that starts on the 18th counts from the 18th. Until 2.1.1 a period took the rate
 * of its first day for all of it, so a rate typed in after a loan was opened charged nothing until
 * the next posting date.
 */
function accruedThrough(balances: number[], start: string, cycleDays: number, principalCents: number | null, rates: Rates): number[] {
  const end = addDaysIso(start, balances.length);
  const history: readonly RateInForce[] | null = Array.isArray(rates) ? rates : null;
  // Asked once for the whole period, and day by day only where a rate starts inside it.
  const changes = history !== null && history.some((row) => row.effectiveFrom > start && row.effectiveFrom < end);
  let rate = history === null ? (rates as RateInForce | null) : rateOn(start, history);
  let before = 0;
  let sum = 0;
  let days = 0;
  return balances.map((balance, index) => {
    const now = changes ? rateOn(addDaysIso(start, index), history!) : rate;
    if (now !== rate) {
      before += chargeAt(rate, sum, days, cycleDays, principalCents);
      rate = now;
      sum = 0;
      days = 0;
    }
    sum += balance;
    days += 1;
    return before + chargeAt(rate, sum, days, cycleDays, principalCents);
  });
}

const toCents = (raw: number) => Math.floor(raw + 0.5);

export interface PeriodCharge {
  interestCents: number;
  /** What the charge was worked out on. Shown to a person so the sum can be checked by hand. */
  averageDailyBalanceCents: number;
  /** Days actually charged: the whole period once closed, or the days gone so far while open. */
  daysCounted: number;
  daysInPeriod: number;
}

/**
 * A2/A4/A5. What one period costs.
 *
 *   monthly bases   periodic rate x average daily balance x (daysCounted / daysInPeriod)
 *   apr_daily       the daily walk, compounding daily, summed
 *   simple_on_principal   the periodic rate on the ORIGINAL amount, balance ignored
 *
 * ROUNDED ONCE, at the end (A6). Rounding each day and summing would drift by a cent or two a
 * month against a lender that rounds once, and those cents are exactly what a household notices
 * when it checks a statement.
 *
 * `upTo` is what makes "accrued so far" the same function as "what this period cost": it counts
 * only the days already gone. Today is excluded because today is not over.
 */
export function periodCharge(input: {
  start: string;
  /** Exclusive: the posting date. */
  end: string;
  /** Stop counting days here (exclusive). Omitted, or beyond the end, means the whole period. */
  upTo?: string;
  /**
   * The nominal length of the CYCLE this period is a fragment of, when it is one (C2). A full
   * period leaves it out and is charged a full periodic rate.
   */
  cycleDays?: number;
  openingCents: number;
  /** The original amount. Required by simple_on_principal, ignored by every other basis. */
  principalCents: number | null;
  movements: Movement[];
  rate: Rates;
}): PeriodCharge {
  const daysInPeriod = daysBetweenIso(input.start, input.end);
  const countUntil = input.upTo === undefined || input.upTo > input.end ? input.end : input.upTo;
  const daysCounted = Math.max(0, Math.min(daysInPeriod, daysBetweenIso(input.start, countUntil)));
  const balances = dailyBalances(input.start, input.end, input.openingCents, input.movements).slice(0, daysCounted);
  const sum = balances.reduce((total, balance) => total + balance, 0);
  const averageDailyBalanceCents = daysCounted === 0 ? input.openingCents : Math.floor(sum / daysCounted + 0.5);
  const raw = accruedThrough(balances, input.start, input.cycleDays ?? daysInPeriod, input.principalCents, input.rate);
  return { interestCents: toCents(raw.at(-1) ?? 0), averageDailyBalanceCents, daysCounted, daysInPeriod };
}

/**
 * One row of loan_postings, in the engine's own shape. The database mirror of this is written by
 * postDueInterest; nothing here knows the table exists.
 */
export interface StoredPosting {
  kind: 'posting' | 'adjustment';
  /**
   * For a posting, the period's own start. For an ADJUSTMENT, the start of the period it corrects
   * -- not the day it was found. The anchor wall selects rows by this, so a statement supersedes a
   * correction along with the posting it corrected.
   */
  periodStart: string;
  periodEnd: string;
  openingCents: number;
  /** Signed. A posting is never negative; an adjustment usually is. */
  interestCents: number;
  /** APPLIED cents: what the payments actually took off, after the cap at what was owed. */
  paymentsCents: number;
  advancesCents: number;
  closingCents: number;
  rateBps: number | null;
  basis: InterestBasis | null;
  averageDailyBalanceCents: number | null;
  note: string | null;
}

export interface LedgerInput {
  /** The newest figure a person confirmed: an anchor's date. Nothing before it is estimated. */
  startDate: string;
  startBalanceCents: number;
  /** The original amount. Required by simple_on_principal, ignored by every other basis. */
  principalCents: number | null;
  postingDay: number;
  rateHistory: RateInForce[];
  /** Signed in the loan's frame, and already past the anchor wall. Negative repays. */
  movements: Movement[];
  /** What is already written down. */
  stored: StoredPosting[];
  today: string;
}

export type LedgerRowKind = 'opening' | 'advance' | 'payment' | 'interest' | 'adjustment' | 'accrued';

export interface LedgerRow {
  kind: LedgerRowKind;
  date: string;
  description: string;
  paymentCents: number | null;
  interestCents: number | null;
  principalCents: number | null;
  balanceCents: number;
  /**
   * On an interest row: enough to check the charge by hand (U8). On a payment row: what had built
   * up by the day the money moved, which is NOT additive with the Interest column and therefore
   * does not live in it.
   */
  detail?: {
    rateBps?: number;
    basis?: InterestBasis;
    averageDailyBalanceCents?: number;
    daysCounted?: number;
    cycleDays?: number;
    paidToInterestCents?: number;
    accruedToDayCents?: number;
    /** The day this rate began, when that was inside the period: the days before had another, or none. */
    rateFrom?: string;
  };
}

/** One day of the ledger. Its interest is a share of the period's, so the days add up to the cent. */
export interface LedgerDay {
  date: string;
  paymentCents: number | null;
  advanceCents: number | null;
  /** Interest that joined the balance this day, corrections included. */
  addedCents: number | null;
  /** What this day cost. Null today, which is not over. */
  interestCents: number | null;
  /** Built up and not added to the balance yet, at the end of the day. */
  unpostedCents: number;
  /** At the end of the day, without the unposted interest. */
  balanceCents: number;
}

/** How far back the days go: a year of closed periods, and the one that is open. */
const CYCLES_OF_DAYS = 12;

export interface Ledger {
  rows: LedgerRow[];
  /** Oldest first, and empty unless the caller asked for them: only the loan page shows them. */
  days: LedgerDay[];
  /** When the interest building up now is added to the balance. */
  nextPostingDate: string;
  /** Closed periods with nothing written down for them yet, oldest first (P2). */
  duePostings: StoredPosting[];
  /** The one correction the stored rows need to match the facts, or null (K2). */
  dueAdjustment: StoredPosting | null;
  /**
   * THE RE-CUT (2026-09-20). The start of the earliest closed period whose STORED row no longer
   * describes what moved in it -- a payment dated inside it, recorded after it closed -- or null.
   *
   * Everything from this date onwards is an estimate the app made and can make again. The writer
   * deletes those rows and posts the periods fresh (postDueInterest), so a payment entered months
   * late lands the same ledger as the same payment entered on the day.
   *
   * It can never name a period a person confirmed: ledgerFacts only loads postings dated on or
   * after the newest statement, so a row behind that wall is not in `stored` and cannot mismatch.
   */
  recutFromPeriodStart: string | null;
  /** Everything posted, plus movements: the figure the database keeps (P5). */
  postedBalanceCents: number;
  /** This cycle so far, never stored (C3). */
  accruedCents: number;
  owingCents: number;
  /** What will be added on nextPostingDate if nothing else moves: the days gone, and the days left. */
  expectedPostingCents: number;
  /** What the whole of this cycle costs at the balance as it stands. */
  interestThisPeriodCents: number;
  interestPaidToDateCents: number;
  principalPaidToDateCents: number;
  /**
   * Every interest figure written down since the start point, corrections included. What the
   * summary means by "interest since your statement" -- distinct from what was PAID, which is
   * interestPaidToDateCents.
   */
  interestPostedSinceStartCents: number;
  yearAtThisBalanceCents: number;
}

/**
 * One period, walked. The ONE BALANCE RULE lives here and nowhere else.
 *
 * v1.48.0 clamped at zero in three places -- once per period in the truth walk, once at the end of
 * the stored replay, and once per movement in the row walk -- and the three disagreed. The
 * difference was then written down as an "interest" adjustment, so a loan could report $0.00 on its
 * card, $2.03 on its ledger, and announce itself paid off, all at once.
 *
 * The rule: a repayment applies at most what is owed at that moment (MUST-11.14, the same cap
 * `loan_payments.applied_cents` has always carried in the database), an advance adds in full, and
 * interest joins at the period end. Truth and stored-replay differ ONLY in where the interest
 * figure comes from, so they cannot disagree about anything else -- and recomputeBalance walks the
 * same events in the same order with the same cap.
 */
interface WalkPeriod {
  start: string;
  end: string;
  cycleDays: number;
  openingCents: number;
  inside: Movement[];
  /** What the payments actually took off, after the cap. Stored as `payments_cents`. */
  appliedCents: number;
  advancesCents: number;
  interestCents: number;
  closingCents: number;
  charge: PeriodCharge;
  rate: RateInForce | null;
  /** Interest accrued through the END of each day of the period. Indexed by day offset. */
  accruedByDay: number[];
}

type OpenPeriod = Omit<WalkPeriod, 'interestCents' | 'closingCents'>;

function inWindow(movements: Movement[], from: string, toExclusive: string): Movement[] {
  return movements.filter((movement) => movement.date >= from && movement.date < toExclusive);
}

function byDate(movements: Movement[]): Movement[] {
  return [...movements].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * Interest accrued through the end of each day, computed ONCE per period.
 *
 * v1.48.0 called periodCharge once per movement to print the accrued-to-date figure beside a
 * payment row, which measured at 38-74% of the engine's whole cost on a busy line of credit. The
 * prefix is the same arithmetic done once, through the function periodCharge itself uses, so the two
 * agree by construction.
 */
function accrualPrefix(
  period: { start: string; end: string; cycleDays: number; openingCents: number; inside: Movement[] },
  principalCents: number | null,
  rates: Rates,
): number[] {
  const balances = dailyBalances(period.start, period.end, period.openingCents, period.inside);
  return accruedThrough(balances, period.start, period.cycleDays, principalCents, rates).map(toCents);
}

/** What the accrual prefix says had built up by the START of a given day. */
function accruedBefore(period: { start: string; accruedByDay: number[] }, date: string): number {
  const offset = daysBetweenIso(period.start, date);
  if (offset <= 0) return 0;
  return period.accruedByDay[offset - 1] ?? 0;
}

/**
 * Walk every period from the start point to today, applying the one balance rule.
 *
 * `interestFor` decides where a closed period's interest figure comes from: the computed charge (the
 * truth) or the row that was written down (the replay). `adjustmentsAt` folds stored corrections in
 * at their own dates, so the replay ends where the corrections say it should.
 */
function walkPeriods(
  input: LedgerInput,
  interestFor: (period: OpenPeriod, index: number) => number,
  adjustmentsByEnd: Map<string, number>,
): { closed: WalkPeriod[]; open: OpenPeriod } {
  const closed: WalkPeriod[] = [];
  let balance = input.startBalanceCents;
  let index = 0;
  for (const boundary of periodBoundaries(input.startDate, input.postingDay, input.today)) {
    const cycleDays = daysBetweenIso(previousPostingDate(boundary.end, input.postingDay), boundary.end);
    const inside = byDate(inWindow(input.movements, boundary.start, boundary.end));
    // The newest rate of the period, for saying which one it was charged at. The charge reads them all.
    const rate = rateOn(boundary.closed ? addDaysIso(boundary.end, -1) : input.today, input.rateHistory);
    const charge = periodCharge({
      start: boundary.start,
      end: boundary.end,
      cycleDays,
      openingCents: balance,
      principalCents: input.principalCents,
      movements: inside,
      rate: input.rateHistory,
    });

    // The cap, applied movement by movement in date order.
    let running = balance;
    let appliedCents = 0;
    let advancesCents = 0;
    for (const movement of inside) {
      if (movement.amountCents < 0) {
        const paid = Math.min(-movement.amountCents, running);
        running -= paid;
        appliedCents += paid;
      } else {
        running += movement.amountCents;
        advancesCents += movement.amountCents;
      }
    }

    const partial: OpenPeriod = {
      start: boundary.start,
      end: boundary.end,
      cycleDays,
      openingCents: balance,
      inside,
      appliedCents,
      advancesCents,
      charge,
      rate,
      accruedByDay: accrualPrefix({ start: boundary.start, end: boundary.end, cycleDays, openingCents: balance, inside }, input.principalCents, input.rateHistory),
    };
    if (!boundary.closed) return { closed, open: partial };

    const interestCents = interestFor(partial, index);
    index += 1;
    // A correction recorded on or before this period's end lands here, so the replay ends where
    // the written-down rows say it does.
    const correction = adjustmentsByEnd.get(boundary.end) ?? 0;
    const closingCents = Math.max(0, running + interestCents + correction);
    closed.push({ ...partial, interestCents, closingCents });
    balance = closingCents;
  }
  // Unreachable: periodBoundaries always ends on an open period.
  throw new LedgerRangeError('walkPeriods found no open period');
}

/**
 * The last year, a line for each day on which anything was owed or happened. Walked off the truth, so
 * what a correction settled later is on the days it was for: that is what makes them add up.
 */
function daysOf(walked: { closed: WalkPeriod[]; open: OpenPeriod }, today: string): LedgerDay[] {
  const out: LedgerDay[] = [];
  const from = Math.max(0, walked.closed.length - CYCLES_OF_DAYS);
  let added = walked.closed[from - 1]?.interestCents ?? null;
  for (const period of [...walked.closed.slice(from), walked.open]) {
    let balance = period.openingCents;
    const until = period === walked.open ? addDaysIso(today, 1) : period.end;
    for (let index = 0; index < daysBetweenIso(period.start, until); index += 1) {
      const date = addDaysIso(period.start, index);
      let paid = 0;
      let advanced = 0;
      for (const movement of period.inside) {
        if (movement.date !== date) continue;
        const applied = movement.amountCents < 0 ? Math.min(-movement.amountCents, balance) : 0;
        paid += applied;
        advanced += Math.max(0, movement.amountCents);
        balance += movement.amountCents < 0 ? -applied : movement.amountCents;
      }
      const before = period.accruedByDay[index - 1] ?? 0;
      const through = date === today ? before : (period.accruedByDay[index] ?? before);
      const day: LedgerDay = {
        date,
        paymentCents: paid === 0 ? null : paid,
        advanceCents: advanced === 0 ? null : advanced,
        addedCents: index === 0 ? added || null : null,
        interestCents: date === today ? null : through - before,
        unpostedCents: through,
        balanceCents: balance,
      };
      const quiet = day.paymentCents === null && day.advanceCents === null && day.addedCents === null;
      // Before the first money and after the last, a loan has no days to show.
      if (!quiet || balance > 0 || through > 0) out.push(day);
    }
    if (period !== walked.open) added = (period as WalkPeriod).interestCents;
  }
  return out;
}

function money(cents: number): string {
  return (Math.abs(cents) / 100).toFixed(2);
}

/** A closed period as a row for loan_postings. */
function asStored(period: WalkPeriod): StoredPosting {
  return {
    kind: 'posting',
    periodStart: period.start,
    periodEnd: period.end,
    openingCents: period.openingCents,
    interestCents: period.interestCents,
    // APPLIED cents, not the face value of the payments: what actually came off the balance.
    paymentsCents: period.appliedCents,
    advancesCents: period.advancesCents,
    closingCents: period.closingCents,
    rateBps: period.rate?.rateBps ?? null,
    basis: period.rate?.basis ?? null,
    averageDailyBalanceCents: period.charge.averageDailyBalanceCents,
    note: null,
  };
}

/**
 * The whole ledger: what to write down, what it costs, and the rows a person reads.
 *
 * Called on every page load and before every posting, so it must be cheap and must agree with
 * itself: building a ledger, storing what it says is due, and building it again has to leave
 * nothing due. That property is what lets the same function serve the screen and the scheduler.
 *
 * `days` is asked for by the loan page alone: Home and Reports build a ledger for every loan and show
 * none of them.
 */
export function buildLedger(input: LedgerInput, options: { days?: boolean } = {}): Ledger {
  const storedPostings = input.stored.filter((row) => row.kind === 'posting');
  const storedByEnd = new Map(storedPostings.map((row) => [row.periodEnd, row]));
  const storedAdjustments = input.stored.filter((row) => row.kind === 'adjustment');

  /*
    An adjustment settles a gap measured at the start of the period that was open when it was found, so
    it takes effect there for good: at the end of the last period that had closed by then. It used to
    move on to the next period as soon as that one closed, which was then worked out on the balance
    from before the correction and corrected all over again.
  */
  const truth = walkPeriods(input, (period) => period.charge.interestCents, new Map());
  const landingFor = (adjustment: StoredPosting): string | undefined =>
    (truth.closed.findLast((period) => period.end <= adjustment.periodEnd) ?? truth.closed[0])?.end;
  const adjustmentsByEnd = new Map<string, number>();
  for (const adjustment of storedAdjustments) {
    const landing = landingFor(adjustment);
    if (landing === undefined) continue;
    adjustmentsByEnd.set(landing, (adjustmentsByEnd.get(landing) ?? 0) + adjustment.interestCents);
  }
  const duePostings = truth.closed.filter((period) => !storedByEnd.has(period.end)).map(asStored);
  const dueByEnd = new Map(duePostings.map((row) => [row.periodEnd, row]));

  /*
    K1/K2. The truth says what the balance was when the open period began; the replay says what the
    written-down rows add up to. A gap means something was recorded after its period had already
    closed -- a payment imported late, a rate corrected, a link undone -- and a gap is settled with
    one dated correction rather than by rewriting the periods, because a lender does not restate a
    statement it has already sent and neither should this.

    With nothing stored yet there is nothing to correct: the due postings ARE the truth.
  */
  const replayWithDue = walkPeriods(
    input,
    (period) => (storedByEnd.get(period.end) ?? dueByEnd.get(period.end))?.interestCents ?? period.charge.interestCents,
    adjustmentsByEnd,
  );
  const gap = truth.open.openingCents - replayWithDue.open.openingCents;

  /*
    The earliest closed period whose stored row disagrees with the facts about what MOVED in it.
    The interest figure is deliberately not compared: a stored charge is what was actually charged,
    and a period whose movements agree but whose interest differs is a rate correction, which stays
    on the adjustment path below -- a rate change applies from its own date and does not make the
    history wrong, so there is nothing to re-cut.
  */
  const mismatch = truth.closed.find((period) => {
    const stored = storedByEnd.get(period.end);
    if (stored === undefined) return false;
    return stored.paymentsCents !== period.appliedCents || stored.advancesCents !== period.advancesCents;
  });
  const recutFromPeriodStart = mismatch === undefined ? null : mismatch.start;

  /*
    K1/K2 still stands for everything a re-cut does not cover, and for the moment BEFORE the writer
    runs: the rows on screen must add up even while a correction is only pending. So the adjustment
    is still computed here. postDueInterest re-cuts first and rebuilds, and the rebuilt ledger has
    no mismatch left, so nothing is written twice.
  */
  let dueAdjustment: StoredPosting | null = null;
  if (gap !== 0 && storedPostings.length > 0) {
    const newest = storedPostings.reduce((best, row) => (row.periodEnd > best.periodEnd ? row : best));
    const belongsTo = mismatch?.start ?? newest.periodStart;
    // With every stored movement right, it is not a late payment that is being settled.
    const late = mismatch === undefined ? [] : input.movements.filter((movement) => movement.date <= newest.periodEnd);
    const described = late
      .map(
        (movement) =>
          (movement.amountCents < 0 ? 'Payment' : 'Advance') +
          ' of ' +
          money(movement.amountCents) +
          ' dated ' +
          movement.date,
      )
      .join('; ');
    dueAdjustment = {
      kind: 'adjustment',
      periodStart: belongsTo,
      periodEnd: input.today,
      openingCents: replayWithDue.open.openingCents,
      interestCents: gap,
      paymentsCents: 0,
      advancesCents: 0,
      closingCents: replayWithDue.open.openingCents + gap,
      rateBps: null,
      basis: null,
      averageDailyBalanceCents: null,
      note:
        (described === '' ? 'A change' : described) +
        ' recorded after the ' +
        newest.periodEnd +
        ' posting. Interest ' +
        (gap < 0 ? '−' : '+') +
        money(gap) +
        '.',
    };
  }

  /*
    Rows. Walked off the REPLAY, because a ledger shows what was posted, not a recomputation of it
    -- and with the due postings folded in, because those are about to be written and a household
    looking at the page before the sweep runs should see them.
  */
  const shown = replayWithDue;
  const openMovements = byDate(inWindow(input.movements, shown.open.start, addDaysIso(input.today, 1)));

  const rows: LedgerRow[] = [
    {
      kind: 'opening',
      date: input.startDate,
      description: 'Opening balance',
      paymentCents: null,
      interestCents: null,
      principalCents: null,
      balanceCents: input.startBalanceCents,
    },
  ];

  let interestPaidToDateCents = 0;
  let principalPaidToDateCents = 0;
  let interestPostedSinceStartCents = 0;
  let unpaidInterest = 0;
  let running = input.startBalanceCents;

  const movementRow = (movement: Movement, period: { start: string; accruedByDay: number[] }): LedgerRow => {
    const applied = movement.amountCents < 0 ? Math.min(-movement.amountCents, running) : 0;
    running = movement.amountCents < 0 ? running - applied : running + movement.amountCents;
    return movement.amountCents < 0
      ? {
          kind: 'payment',
          date: movement.date,
          description: 'Payment',
          paymentCents: applied,
          /*
            NULL, deliberately. v1.48.0 put the accrued-to-day figure here, which is a SUBSET of the
            posting row's figure for the same period -- so summing the Interest column over-counted,
            and the CSV exported it under the same heading with no way to tell. The figure is still
            available, in `detail`, where it cannot be added up by mistake.
          */
          interestCents: null,
          principalCents: null,
          balanceCents: running,
          detail: { accruedToDayCents: accruedBefore(period, movement.date) },
        }
      : {
          kind: 'advance',
          date: movement.date,
          description: 'Advance',
          paymentCents: null,
          interestCents: null,
          principalCents: movement.amountCents,
          balanceCents: running,
        };
  };

  for (const period of shown.closed) {
    for (const movement of period.inside) rows.push(movementRow(movement, period));

    // I1: a payment covers the interest OUTSTANDING, which includes anything an earlier period left
    // unpaid -- not just this period's own charge. Capping per period reported arrears as principal.
    const due = unpaidInterest + period.interestCents;
    const paidToInterestCents = Math.min(period.appliedCents, due);
    unpaidInterest = due - paidToInterestCents;
    interestPaidToDateCents += paidToInterestCents;
    principalPaidToDateCents += period.appliedCents - paidToInterestCents;
    interestPostedSinceStartCents += period.interestCents;

    running = Math.max(0, running + period.interestCents);
    rows.push({
      kind: 'interest',
      date: period.end,
      description:
        period.appliedCents > 0
          ? 'Interest posted. Of ' +
            money(period.appliedCents) +
            ' paid this period, ' +
            money(paidToInterestCents) +
            ' covered interest.'
          : 'Interest posted',
      paymentCents: null,
      interestCents: period.interestCents,
      principalCents: null,
      balanceCents: running,
      detail:
        period.rate === null
          ? { paidToInterestCents }
          : {
              rateBps: period.rate.rateBps,
              basis: period.rate.basis,
              averageDailyBalanceCents: period.charge.averageDailyBalanceCents,
              daysCounted: daysBetweenIso(period.start, period.end),
              cycleDays: period.cycleDays,
              paidToInterestCents,
              ...(period.rate.effectiveFrom > period.start ? { rateFrom: period.rate.effectiveFrom } : {}),
            },
    });

    const correction = adjustmentsByEnd.get(period.end);
    if (correction !== undefined) {
      for (const adjustment of storedAdjustments.filter((row) => landingFor(row) === period.end)) {
        running = Math.max(0, running + adjustment.interestCents);
        interestPostedSinceStartCents += adjustment.interestCents;
        rows.push({
          kind: 'adjustment',
          date: adjustment.periodEnd,
          description: adjustment.note ?? 'Adjustment',
          paymentCents: null,
          interestCents: adjustment.interestCents,
          principalCents: null,
          balanceCents: running,
        });
      }
    }
  }

  for (const movement of openMovements) rows.push(movementRow(movement, shown.open));

  const postedBalanceCents = running;
  const accrued = periodCharge({
    start: shown.open.start,
    end: shown.open.end,
    upTo: input.today,
    cycleDays: shown.open.cycleDays,
    openingCents: shown.open.openingCents,
    principalCents: input.principalCents,
    movements: openMovements,
    rate: input.rateHistory,
  });

  // The open period's payments split the same way, against what is outstanding including arrears.
  const openDue = unpaidInterest + accrued.interestCents;
  const openToInterest = Math.min(shown.open.appliedCents, openDue);
  interestPaidToDateCents += openToInterest;
  principalPaidToDateCents += shown.open.appliedCents - openToInterest;

  const owingCents = postedBalanceCents + accrued.interestCents;
  rows.push({
    kind: 'accrued',
    date: input.today,
    description: 'Accrued so far (' + accrued.daysCounted + ' of ' + accrued.daysInPeriod + ' days)',
    paymentCents: null,
    interestCents: accrued.interestCents,
    principalCents: null,
    balanceCents: owingCents,
  });

  const thisPeriod = periodCharge({
    start: shown.open.start,
    end: shown.open.end,
    cycleDays: shown.open.cycleDays,
    openingCents: postedBalanceCents,
    principalCents: input.principalCents,
    movements: [],
    rate: shown.open.rate,
  });

  /*
    "A year at this balance" is twelve charges at the rate in force, or three hundred and sixty-five
    for a daily one -- not a compounded projection. It answers "what is this costing me", which is
    what a household asks, and a compounded figure would silently assume nothing is ever repaid.
  */
  const openRate = shown.open.rate;
  const yearBase = openRate?.basis === 'simple_on_principal' ? input.principalCents ?? 0 : postedBalanceCents;
  const yearAtThisBalanceCents =
    openRate === null || openRate.basis === 'none'
      ? 0
      : Math.floor(
          (yearBase * ratePpb(openRate.rateBps, openRate.basis) * (openRate.basis === 'apr_daily' ? 365 : 12)) / PPB +
            0.5,
        );

  return {
    rows,
    days: options.days === true ? daysOf(truth, input.today) : [],
    nextPostingDate: shown.open.end,
    duePostings,
    dueAdjustment,
    postedBalanceCents,
    accruedCents: accrued.interestCents,
    owingCents,
    expectedPostingCents: shown.open.charge.interestCents,
    interestThisPeriodCents: thisPeriod.interestCents,
    interestPaidToDateCents,
    principalPaidToDateCents,
    interestPostedSinceStartCents,
    recutFromPeriodStart,
    yearAtThisBalanceCents,
  };
}

export { PPB, chargeCents, ratePpb };
export type { InterestBasis, Movement };
