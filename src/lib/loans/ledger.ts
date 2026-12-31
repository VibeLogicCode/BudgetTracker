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

/** What some days at one rate cost, before rounding. `sum` is their balances added up, `owed` how many had one. */
function chargeAt(rate: RateInForce | null, sum: number, days: number, owed: number, cycleDays: number, principalCents: number | null): number {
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
  // On the original amount whatever is left of it, until nothing is: a loan paid back costs nothing.
  if (rate.basis === 'simple_on_principal') return ((principalCents ?? 0) * ppb * owed) / (PPB * cycleDays);
  /*
    The monthly bases charge one periodic rate per CYCLE, so a fragment of a cycle is pro-rated by
    the cycle's own length -- not by the fragment's. Twelve days of a thirty-one day cycle cost
    12/31 of a month; dividing by twelve would charge a full month for twelve days, which is what a
    mid-statement anchor would otherwise do to the period it lands in.
  */
  return (sum * ppb) / (PPB * cycleDays);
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
  let owed = 0;
  return balances.map((balance, index) => {
    const now = changes ? rateOn(addDaysIso(start, index), history!) : rate;
    if (now !== rate) {
      before += chargeAt(rate, sum, days, owed, cycleDays, principalCents);
      rate = now;
      sum = 0;
      days = 0;
      owed = 0;
    }
    sum += balance;
    days += 1;
    if (balance > 0) owed += 1;
    return before + chargeAt(rate, sum, days, owed, cycleDays, principalCents);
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
 *   simple_on_principal   the periodic rate on the ORIGINAL amount, for the days anything is owed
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
  /** `adjustment` is only read: until 2.3.0 a gap was settled with a correction, and now the months are redone. */
  kind: 'posting' | 'adjustment';
  periodStart: string;
  periodEnd: string;
  openingCents: number;
  /** Signed. A posting is never negative. */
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

/** A movement that says which transaction it is, so what it did can be told apart from the others. */
export interface LedgerMovement extends Movement {
  id?: number;
}

export interface LedgerInput {
  /** The newest figure a person confirmed: an anchor's date. Nothing before it is estimated. */
  startDate: string;
  startBalanceCents: number;
  /** Interest that had built up by the start date and is not in the starting balance: it is added with the rest. */
  carriedCents?: number;
  /** How much of the starting balance is interest nobody has paid yet. */
  unpaidInterestCents?: number;
  /** The original amount. Required by simple_on_principal, ignored by every other basis. */
  principalCents: number | null;
  postingDay: number;
  rateHistory: RateInForce[];
  /** Signed in the loan's frame, whole, and already past the anchor wall. Negative repays. */
  movements: LedgerMovement[];
  /** What is already written down. */
  stored: StoredPosting[];
  today: string;
}

export type LedgerRowKind = 'opening' | 'advance' | 'payment' | 'interest' | 'checked' | 'accrued';

export interface LedgerRow {
  kind: LedgerRowKind;
  date: string;
  /** The transaction behind a payment or an advance. */
  id?: number;
  description: string;
  paymentCents: number | null;
  interestCents: number | null;
  principalCents: number | null;
  /** On a checked balance: how far it moved what the app had. Zero when the app was right. */
  changeCents?: number;
  balanceCents: number;
  /**
   * On an interest row: enough to check the charge by hand (U8). On a payment row: how much of it
   * covered interest, and what had built up by the day the money moved. Neither is additive with the
   * Interest column, so neither lives in it.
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
    /** What had built up before a balance was checked, and is part of this charge. */
    carriedCents?: number;
    /** What of the period's interest a final payment had already covered, and is not in this row. */
    settledCents?: number;
  };
}

/** One day of the ledger. Its interest is a share of the period's, so the days add up to the cent. */
export interface LedgerDay {
  date: string;
  paymentCents: number | null;
  advanceCents: number | null;
  /** Interest that joined the balance this day. */
  addedCents: number | null;
  /** What a checked balance changed this day. */
  checkedCents: number | null;
  /** What this day cost. Null today, which is not over. */
  interestCents: number | null;
  /** Built up and not added to the balance yet, at the end of the day. */
  unpostedCents: number;
  /** At the end of the day, without the unposted interest. */
  balanceCents: number;
}

/** One posting period, or what there is of the open one. */
export interface LedgerMonth {
  from: string;
  /** The day its interest was added, or today. */
  to: string;
  open: boolean;
  paidCents: number;
  advancedCents: number;
  interestCents: number;
  /** What checked balances changed. */
  checkedCents: number;
  balanceCents: number;
}

/** How far back the days go: a year of closed periods, and the one that is open. */
const CYCLES_OF_DAYS = 12;

export interface Ledger {
  rows: LedgerRow[];
  /** Oldest first, and empty unless the caller asked for them: only the loan page shows them. */
  days: LedgerDay[];
  /** Oldest first. The last one is open. */
  months: LedgerMonth[];
  /** What each movement with an id did to the loan: a payment's size, capped at what was owed that day. */
  applied: Map<number, number>;
  /** When the interest building up now is added to the balance. */
  nextPostingDate: string;
  /** Closed periods with nothing written down for them yet, oldest first (P2). */
  duePostings: StoredPosting[];
  /**
   * THE RE-CUT (2026-09-20). The start of the earliest closed period whose STORED row no longer says
   * what happened in it -- a payment recorded after it closed, a rate that began earlier, another day
   * for adding interest -- or null.
   *
   * Everything from this date onwards is an estimate the app made and can make again. The writer
   * deletes those rows and posts the periods fresh (postDueInterest), so a payment entered months
   * late lands the same ledger as the same payment entered on the day. Until 2.3.0 only a payment did
   * that, and anything else left a correction beside a line nobody could check by hand.
   *
   * It can never name a period a person confirmed: ledgerFacts only loads postings dated on or
   * after the newest statement, so a row behind that wall is not in `stored` and cannot mismatch.
   */
  recutFromPeriodStart: string | null;
  /** Everything posted, plus movements: the figure the database keeps (P5). */
  postedBalanceCents: number;
  /** This cycle so far, never stored (C3), less what a final payment covered of it. */
  accruedCents: number;
  owingCents: number;
  /** What will be added on nextPostingDate if nothing else moves: the days gone, and the days left. */
  expectedPostingCents: number;
  /** What the whole of this cycle costs at the balance as it stands. */
  interestThisPeriodCents: number;
  interestPaidToDateCents: number;
  principalPaidToDateCents: number;
  /**
   * Every interest figure added since the start point. What the summary means by "interest since your
   * statement" -- distinct from what was PAID, which is interestPaidToDateCents.
   */
  interestPostedSinceStartCents: number;
  yearAtThisBalanceCents: number;
}

/** What one movement did, in the order it happened. */
interface Move {
  movement: LedgerMovement;
  /** Unsigned: what a payment took off, or all of an advance. */
  appliedCents: number;
  /** This period's interest that joined the balance early, because the payment cleared the loan. */
  earlyCents: number;
  /** On the loan after it, without what is still building up. */
  balanceCents: number;
}

/**
 * One period, walked. The ONE BALANCE RULE lives here and nowhere else.
 *
 * v1.48.0 clamped at zero in three places -- once per period in the truth walk, once at the end of
 * the stored replay, and once per movement in the row walk -- and the three disagreed. Until 2.3.0 a
 * second walk replayed what was stored and a third capped the payments again in the database. There
 * is one walk now, and `loan_payments.applied_cents` is written from it.
 *
 * The rule: a repayment takes at most what is owed at that moment, the interest so far this period
 * included (MUST-11.14, and 2.3.0: without the interest, paying exactly what the page says is owed
 * left the loan open). It comes off the balance first and only the rest covers interest that is not
 * on the balance yet, which joins it that day, as in a lender's payout figure. An advance adds in
 * full, and interest joins at the period end.
 */
interface WalkPeriod {
  start: string;
  end: string;
  cycleDays: number;
  openingCents: number;
  moves: Move[];
  /** What the payments actually took off, after the cap. Stored as `payments_cents`. */
  appliedCents: number;
  advancesCents: number;
  /** Interest of this period that a payment already covered. */
  settledCents: number;
  /** On the loan after the last movement, before the period's own interest joins it. */
  balanceCents: number;
  charge: PeriodCharge;
  carriedCents: number;
  rate: RateInForce | null;
  /** Interest accrued through the END of each day of the period. Indexed by day offset. */
  accruedByDay: number[];
}

type ClosedPeriod = WalkPeriod & { interestCents: number; closingCents: number };

/** A day's money in before its money out, however they were linked: a payment cannot repay what comes after it. */
function byDate(movements: LedgerMovement[]): LedgerMovement[] {
  return [...movements].sort((a, b) => (a.date === b.date ? Math.sign(b.amountCents) - Math.sign(a.amountCents) : a.date < b.date ? -1 : 1));
}

/** What the accrual prefix says had built up by the START of a given day. */
function accruedBefore(period: { start: string; accruedByDay: number[]; carriedCents: number }, date: string): number {
  const offset = daysBetweenIso(period.start, date);
  if (offset <= 0) return period.carriedCents;
  return period.accruedByDay[offset - 1] ?? period.carriedCents;
}

/** Walk every period from the start point to today, applying the one balance rule. */
function walkPeriods(input: LedgerInput): { closed: ClosedPeriod[]; open: WalkPeriod } {
  const closed: ClosedPeriod[] = [];
  let balance = input.startBalanceCents;
  for (const boundary of periodBoundaries(input.startDate, input.postingDay, input.today)) {
    const carriedCents = closed.length === 0 ? (input.carriedCents ?? 0) : 0;
    const cycleDays = daysBetweenIso(previousPostingDate(boundary.end, input.postingDay), boundary.end);
    const inside = byDate(input.movements.filter((movement) => movement.date >= boundary.start && movement.date < boundary.end));
    // The newest rate of the period, for saying which one it was charged at. The charge reads them all.
    const rate = rateOn(boundary.closed ? addDaysIso(boundary.end, -1) : input.today, input.rateHistory);
    const span = { start: boundary.start, end: boundary.end, cycleDays, openingCents: balance, principalCents: input.principalCents, movements: inside, rate: input.rateHistory };
    const charge = periodCharge(span);
    charge.interestCents += carriedCents;
    /*
      Interest accrued through the end of each day, computed ONCE per period. v1.48.0 called
      periodCharge once per movement to print the figure beside a payment, which measured at 38-74%
      of the engine's whole cost on a busy line of credit.
    */
    const accruedByDay = accruedThrough(dailyBalances(boundary.start, boundary.end, balance, inside), boundary.start, cycleDays, input.principalCents, input.rateHistory).map(
      (raw) => toCents(raw) + carriedCents,
    );

    const moves: Move[] = [];
    let running = balance;
    let settledCents = 0;
    let appliedCents = 0;
    let advancesCents = 0;
    for (const movement of inside) {
      let earlyCents = 0;
      let applied = movement.amountCents;
      if (movement.amountCents < 0) {
        const soFar = accruedBefore({ start: boundary.start, accruedByDay, carriedCents }, movement.date) - settledCents;
        applied = Math.min(-movement.amountCents, running + Math.max(0, soFar));
        earlyCents = Math.max(0, applied - running);
        settledCents += earlyCents;
        running += earlyCents - applied;
        appliedCents += applied;
      } else {
        running += applied;
        advancesCents += applied;
      }
      moves.push({ movement, appliedCents: applied, earlyCents, balanceCents: running });
    }

    const period: WalkPeriod = {
      start: boundary.start,
      end: boundary.end,
      cycleDays,
      openingCents: balance,
      moves,
      appliedCents,
      advancesCents,
      settledCents,
      balanceCents: running,
      charge,
      carriedCents,
      rate,
      accruedByDay,
    };
    if (!boundary.closed) return { closed, open: period };
    balance = running + Math.max(0, charge.interestCents - settledCents);
    closed.push({ ...period, interestCents: charge.interestCents, closingCents: balance });
  }
  // Unreachable: periodBoundaries always ends on an open period.
  throw new LedgerRangeError('walkPeriods found no open period');
}

const orNull = (cents: number) => (cents === 0 ? null : cents);

/** A line for each day on which anything was owed or happened. Each closed period's interest is spread over its own days. */
function daysOf(walked: { closed: ClosedPeriod[]; open: WalkPeriod }, today: string, all: boolean): LedgerDay[] {
  const out: LedgerDay[] = [];
  const from = all ? 0 : Math.max(0, walked.closed.length - CYCLES_OF_DAYS);
  const joined = (period: ClosedPeriod | undefined) => (period === undefined ? 0 : period.interestCents - period.settledCents);
  let added = joined(walked.closed[from - 1]);
  for (const period of [...walked.closed.slice(from), walked.open]) {
    let balance = period.openingCents;
    let settled = 0;
    const until = period === walked.open ? addDaysIso(today, 1) : period.end;
    for (let index = 0; index < daysBetweenIso(period.start, until); index += 1) {
      const date = addDaysIso(period.start, index);
      let paid = 0;
      let advanced = 0;
      let early = 0;
      for (const move of period.moves) {
        if (move.movement.date !== date) continue;
        if (move.movement.amountCents < 0) paid += move.appliedCents;
        else advanced += move.appliedCents;
        early += move.earlyCents;
        balance = move.balanceCents;
      }
      settled += early;
      const before = period.accruedByDay[index - 1] ?? period.carriedCents;
      const through = date === today ? before : (period.accruedByDay[index] ?? before);
      const day: LedgerDay = {
        date,
        paymentCents: orNull(paid),
        advanceCents: orNull(advanced),
        addedCents: orNull((index === 0 ? added : 0) + early),
        checkedCents: null,
        interestCents: date === today ? null : through - before,
        unpostedCents: Math.max(0, through - settled),
        balanceCents: balance,
      };
      const quiet = day.paymentCents === null && day.advanceCents === null && day.addedCents === null;
      // Before the first money and after the last, a loan has no days to show.
      if (!quiet || balance > 0 || day.unpostedCents > 0) out.push(day);
    }
    if (period !== walked.open) added = joined(period as ClosedPeriod);
  }
  return out;
}

/** A closed period as a row for loan_postings. */
function asStored(period: ClosedPeriod): StoredPosting {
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

/** The first stored row the facts no longer agree with, as the start of the period to redo from. */
function firstStale(stored: StoredPosting[], closed: ClosedPeriod[]): string | null {
  const truth = new Map(closed.map((period) => [period.end, period]));
  let from: string | null = null;
  for (const row of stored) {
    const period = truth.get(row.periodEnd);
    const agrees =
      row.kind === 'posting' &&
      period !== undefined &&
      row.periodStart === period.start &&
      row.interestCents === period.interestCents &&
      row.paymentsCents === period.appliedCents &&
      row.advancesCents === period.advancesCents;
    if (!agrees && (from === null || row.periodStart < from)) from = row.periodStart;
  }
  return from;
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
export function buildLedger(input: LedgerInput, options: { days?: boolean | 'all' } = {}): Ledger {
  const walked = walkPeriods(input);
  const { closed, open } = walked;
  const storedEnds = new Set(input.stored.filter((row) => row.kind === 'posting').map((row) => row.periodEnd));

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
  const applied = new Map<number, number>();
  const months: LedgerMonth[] = [];
  let interestPaidToDateCents = 0;
  let principalPaidToDateCents = 0;
  let interestPostedSinceStartCents = 0;
  let unpaidInterest = input.unpaidInterestCents ?? 0;

  const interestRow = (date: string, cents: number, balanceCents: number, detail: LedgerRow['detail']): void => {
    unpaidInterest += cents;
    interestPostedSinceStartCents += cents;
    rows.push({ kind: 'interest', date, description: 'Interest posted', paymentCents: null, interestCents: cents, principalCents: null, balanceCents, detail });
  };
  const working = (period: WalkPeriod, daysCounted: number): NonNullable<LedgerRow['detail']> =>
    period.rate === null
      ? {}
      : {
          rateBps: period.rate.rateBps,
          basis: period.rate.basis,
          daysCounted,
          cycleDays: period.cycleDays,
          ...(period.rate.effectiveFrom > period.start ? { rateFrom: period.rate.effectiveFrom } : {}),
          ...(period.carriedCents === 0 ? {} : { carriedCents: period.carriedCents }),
        };

  /*
    A payment covers the interest that was on the loan when it was made, arrears included, and the
    rest comes off the loan. Interest still building up is not on the loan yet: until 2.2.1 it was
    taken out of payments made before it existed, a little more every day.
  */
  const moveRow = (move: Move, period: WalkPeriod): void => {
    const { movement } = move;
    if (movement.id !== undefined) applied.set(movement.id, move.appliedCents);
    const id = movement.id === undefined ? {} : { id: movement.id };
    if (movement.amountCents >= 0) {
      rows.push({ kind: 'advance', date: movement.date, ...id, description: 'Advance', paymentCents: null, interestCents: null, principalCents: move.appliedCents, balanceCents: move.balanceCents });
      return;
    }
    if (move.earlyCents > 0) interestRow(movement.date, move.earlyCents, move.balanceCents + move.appliedCents, working(period, daysBetweenIso(period.start, movement.date)));
    const toInterest = Math.min(move.appliedCents, Math.max(0, unpaidInterest));
    unpaidInterest -= toInterest;
    interestPaidToDateCents += toInterest;
    principalPaidToDateCents += move.appliedCents - toInterest;
    rows.push({
      kind: 'payment',
      date: movement.date,
      ...id,
      description: 'Payment',
      paymentCents: move.appliedCents,
      /*
        NULL, deliberately. v1.48.0 put the accrued-to-day figure here, which is a SUBSET of the
        posting row's figure for the same period -- so summing the Interest column over-counted,
        and the CSV exported it under the same heading with no way to tell. The figure is still
        available, in `detail`, where it cannot be added up by mistake.
      */
      interestCents: null,
      principalCents: null,
      balanceCents: move.balanceCents,
      detail: { accruedToDayCents: accruedBefore(period, movement.date), paidToInterestCents: toInterest },
    });
  };

  for (const period of closed) {
    for (const move of period.moves) moveRow(move, period);
    const rest = period.interestCents - period.settledCents;
    // Nothing to add: interest-free, or paid off before the period ended.
    if (rest !== 0) {
      interestRow(period.end, rest, period.closingCents, {
        ...working(period, daysBetweenIso(period.start, period.end)),
        ...(period.rate === null ? {} : { averageDailyBalanceCents: period.charge.averageDailyBalanceCents }),
        ...(period.settledCents === 0 ? {} : { settledCents: period.settledCents }),
      });
    }
    months.push({
      from: period.start,
      to: period.end,
      open: false,
      paidCents: period.appliedCents,
      advancedCents: period.advancesCents,
      interestCents: period.interestCents,
      checkedCents: 0,
      balanceCents: period.closingCents,
    });
  }

  // A transaction can carry a day that has not come yet. It is in what the month is expected to cost, not in today.
  const gone = open.moves.filter((move) => move.movement.date <= input.today);
  for (const move of open.moves) {
    if (gone.includes(move)) moveRow(move, open);
    else if (move.movement.id !== undefined) applied.set(move.movement.id, move.appliedCents);
  }
  const postedBalanceCents = gone.at(-1)?.balanceCents ?? open.openingCents;
  const settled = gone.reduce((total, move) => total + move.earlyCents, 0);
  const daysGone = daysBetweenIso(open.start, input.today);
  const accruedCents = Math.max(0, accruedBefore(open, input.today) - settled);
  const owingCents = postedBalanceCents + accruedCents;
  if (accruedCents !== 0) {
    rows.push({
      kind: 'accrued',
      date: input.today,
      description: 'Accrued so far (' + daysGone + ' of ' + daysBetweenIso(open.start, open.end) + ' days)',
      paymentCents: null,
      interestCents: accruedCents,
      principalCents: null,
      balanceCents: owingCents,
      detail: working(open, daysGone),
    });
  }
  const total = (moves: Move[], repaid: boolean) =>
    moves.reduce((sum, move) => (move.movement.amountCents < 0 === repaid ? sum + move.appliedCents : sum), 0);
  months.push({
    from: open.start,
    to: input.today,
    open: true,
    paidCents: total(gone, true),
    advancedCents: total(gone, false),
    interestCents: accruedCents + settled,
    checkedCents: 0,
    balanceCents: owingCents,
  });

  const thisPeriod = periodCharge({
    start: open.start,
    end: open.end,
    cycleDays: open.cycleDays,
    openingCents: postedBalanceCents,
    principalCents: input.principalCents,
    movements: [],
    rate: open.rate,
  });

  /*
    "A year at this balance" is twelve charges at the rate in force, or three hundred and sixty-five
    for a daily one -- not a compounded projection. It answers "what is this costing me", which is
    what a household asks, and a compounded figure would silently assume nothing is ever repaid.
  */
  const yearBase = open.rate?.basis === 'simple_on_principal' && postedBalanceCents > 0 ? (input.principalCents ?? 0) : postedBalanceCents;
  const yearAtThisBalanceCents =
    open.rate === null || open.rate.basis === 'none'
      ? 0
      : Math.floor((yearBase * ratePpb(open.rate.rateBps, open.rate.basis) * (open.rate.basis === 'apr_daily' ? 365 : 12)) / PPB + 0.5);

  return {
    rows,
    days: options.days === undefined || options.days === false ? [] : daysOf(walked, input.today, options.days === 'all'),
    months,
    applied,
    nextPostingDate: open.end,
    duePostings: closed.filter((period) => !storedEnds.has(period.end)).map(asStored),
    recutFromPeriodStart: firstStale(input.stored, closed),
    postedBalanceCents,
    accruedCents,
    owingCents,
    expectedPostingCents: Math.max(0, open.charge.interestCents - open.settledCents),
    interestThisPeriodCents: thisPeriod.interestCents,
    interestPaidToDateCents,
    principalPaidToDateCents,
    interestPostedSinceStartCents,
    yearAtThisBalanceCents,
  };
}

/** A figure a person gave for one day. It is the truth for that day, whatever the app had worked out. */
export interface BalanceCheck {
  id?: number;
  date: string;
  balanceCents: number;
  /** What a bank shows leaves out the interest so far this month, which then goes on building up. */
  leavesOutInterest: boolean;
}

/** `after`: it came after the balance given for the same day, so it is not in that balance. */
export type HistoryMovement = LedgerMovement & { after: boolean };

export interface HistoryInput {
  /** Oldest first, one for a day, at least one, none after today. */
  checks: BalanceCheck[];
  principalCents: number | null;
  postingDay: number;
  rateHistory: RateInForce[];
  movements: HistoryMovement[];
  today: string;
}

/** The stretch from one balance to the next, or to today: what buildLedger walks. */
export function stretchOf(input: HistoryInput, index: number): LedgerInput {
  const check = input.checks[index]!;
  const next = input.checks[index + 1];
  const since = (movement: HistoryMovement) => movement.date > check.date || (movement.date === check.date && movement.after);
  const until = (movement: HistoryMovement) => next === undefined || movement.date < next.date || (movement.date === next.date && !movement.after);
  return {
    startDate: check.date,
    startBalanceCents: check.balanceCents,
    // Worked out again each time, never stored: a payment found late changes it like any other interest.
    carriedCents: check.leavesOutInterest && index > 0 ? buildLedger(stretchOf(input, index - 1)).accruedCents : 0,
    principalCents: input.principalCents,
    postingDay: input.postingDay,
    rateHistory: input.rateHistory,
    movements: input.movements.filter((movement) => since(movement) && until(movement)),
    stored: [],
    today: next === undefined ? input.today : next.date,
  };
}

export interface LoanHistory extends Ledger {
  /** From before the first balance, so already inside it. Oldest first. */
  earlier: HistoryMovement[];
}

/**
 * v2.3.0. A loan from its first balance to today, with every later balance as one line in it.
 *
 * What is owed is still counted from the newest balance alone. This is the reading of it: until now
 * the screen showed the newest stretch only, so a household that checked its balance lost sight of
 * every payment before it and of the interest it had paid.
 */
export function buildHistory(input: HistoryInput, options: { days?: boolean } = {}): LoanHistory {
  const rows: LedgerRow[] = [];
  const days: LedgerDay[] = [];
  const months: LedgerMonth[] = [];
  const applied = new Map<number, number>();
  let unpaidInterestCents = 0;
  let interestPaid = 0;
  let principalPaid = 0;
  let interestPosted = 0;
  /** What the last check changed, and the interest it took onto the balance with it. */
  let checkedCents = 0;
  let joinedCents = 0;

  for (let index = 0; ; index += 1) {
    const check = input.checks[index]!;
    const stretch = { ...stretchOf(input, index), unpaidInterestCents };
    const ledger = buildLedger(stretch, { days: options.days === true ? 'all' : false });
    interestPaid += ledger.interestPaidToDateCents;
    principalPaid += ledger.principalPaidToDateCents;
    interestPosted += ledger.interestPostedSinceStartCents;
    unpaidInterestCents += ledger.interestPostedSinceStartCents - ledger.interestPaidToDateCents;
    for (const [id, cents] of ledger.applied) applied.set(id, cents);

    if (index === 0) rows.push(ledger.rows[0]!);
    else rows.push({ kind: 'checked', date: check.date, ...(check.id === undefined ? {} : { id: check.id }), description: 'Balance checked', paymentCents: null, interestCents: null, principalCents: null, changeCents: checkedCents, balanceCents: check.balanceCents });
    joinMonths(months, ledger.months, checkedCents, stretch.carriedCents ?? 0);
    joinDays(days, ledger.days, checkedCents, joinedCents);

    const next = input.checks[index + 1];
    if (next === undefined) {
      rows.push(...ledger.rows.slice(1));
      const from = addDaysIso(input.today, -366);
      return {
        ...ledger,
        rows,
        days: days.filter((day) => day.date >= from),
        months,
        applied,
        interestPaidToDateCents: interestPaid,
        principalPaidToDateCents: principalPaid,
        interestPostedSinceStartCents: interestPosted,
        earlier: byDate(input.movements).filter((movement): movement is HistoryMovement => {
          const first = input.checks[0]!;
          return movement.date < first.date || (movement.date === first.date && !(movement as HistoryMovement).after);
        }) as HistoryMovement[],
      };
    }

    let had = ledger.owingCents;
    const accrued = ledger.rows.at(-1)?.kind === 'accrued' ? ledger.rows.at(-1)! : null;
    rows.push(...ledger.rows.slice(1, accrued === null ? undefined : -1));
    joinedCents = next.leavesOutInterest ? 0 : ledger.accruedCents;
    if (next.leavesOutInterest) had = ledger.postedBalanceCents;
    else if (accrued !== null) {
      // The figure given holds the interest up to that day, so it is on the balance from there.
      rows.push({ ...accrued, kind: 'interest', description: 'Interest posted' });
      interestPosted += joinedCents;
      unpaidInterestCents += joinedCents;
    }
    checkedCents = next.balanceCents - had;
    unpaidInterestCents = Math.min(unpaidInterestCents, next.balanceCents);
  }
}

/** A balance checked inside a month divides the walk, not the month a person reads. */
function joinMonths(months: LedgerMonth[], more: LedgerMonth[], checkedCents: number, carriedCents: number): void {
  const last = months.pop();
  const [first, ...rest] = more;
  if (last === undefined) months.push(...more);
  else {
    months.push(
      {
        ...first!,
        from: last.from,
        paidCents: last.paidCents + first!.paidCents,
        advancedCents: last.advancedCents + first!.advancedCents,
        // Interest that ran on past the check is in the second stretch too.
        interestCents: last.interestCents + first!.interestCents - carriedCents,
        checkedCents: last.checkedCents + checkedCents,
      },
      ...rest,
    );
  }
}

/** The day of a check is the last of one stretch and the first of the next. */
function joinDays(days: LedgerDay[], more: LedgerDay[], checkedCents: number, joinedCents: number): void {
  const [first, ...rest] = more;
  if (first === undefined) return;
  const last = days.at(-1)?.date === first.date ? days.pop() : undefined;
  const sum = (...cents: (number | null | undefined)[]) => orNull(cents.reduce<number>((total, one) => total + (one ?? 0), 0));
  days.push(
    {
      ...first,
      paymentCents: sum(last?.paymentCents, first.paymentCents),
      advanceCents: sum(last?.advanceCents, first.advanceCents),
      addedCents: sum(last?.addedCents, first.addedCents, joinedCents),
      checkedCents: orNull(checkedCents),
    },
    ...rest,
  );
}

export { PPB, chargeCents, ratePpb };
export type { InterestBasis, Movement };
