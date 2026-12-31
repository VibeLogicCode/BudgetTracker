/**
 * What the database knows about a loan, handed to the ledger engine, and the engine's answer written
 * back. v2.3.0.
 *
 * There is ONE WALK (src/lib/loans/ledger.ts). `current_balance_cents`, `applied_cents` and the rows of
 * `loan_postings` are a record of what it said, and refreshLoan below is the only machine that writes
 * them. Until 2.3.0 a second walk in the database worked the balance out again from the stored rows,
 * and only some of the ways a payment can arrive brought the interest up to date: a loan could owe one
 * amount on its page, another in the list, and keep a wrong month for ever.
 */
import { and, asc, desc, eq, gt, gte, isNull, lt } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { loanAnchors, loanPayments, loanPostings, loanRateHistory, transactions, warrantyItems } from '@/db/schema';
import { addDaysIso } from '@/lib/dates';
import {
  buildHistory,
  buildLedger,
  LedgerRangeError,
  postingDayFor,
  stretchOf,
  type BalanceCheck,
  type HistoryInput,
  type HistoryMovement,
  type LedgerInput,
  type RateInForce,
  type StoredPosting,
} from '@/lib/loans/ledger';
import { loanSignedDelta, type LoanDirection } from '@/lib/warranty/constants';

export type LoanTx = ReturnType<typeof getDb>;

export interface LoanFacts extends Omit<HistoryInput, 'today'> {
  direction: LoanDirection;
  startedOn: string;
  /** The figure the database holds. Null when no balance is followed. */
  storedCents: number | null;
  /** False when the rate, or how it is charged, is not known: nothing is worked out, and nothing is assumed (D2, A7). */
  interest: boolean;
}

/** Everything the engine needs about one loan, read in one place so no two readers can differ. */
export function loanFacts(tx: LoanTx, itemId: number): LoanFacts | null {
  const item = tx
    .select({
      startedOn: warrantyItems.purchaseDate,
      principalCents: warrantyItems.principalCents,
      postingDay: warrantyItems.postingDay,
      direction: warrantyItems.loanDirection,
      rateBps: warrantyItems.interestRateBps,
      basis: warrantyItems.interestRateBasis,
      storedCents: warrantyItems.currentBalanceCents,
    })
    .from(warrantyItems)
    .where(eq(warrantyItems.id, itemId))
    .get();
  if (item === undefined) return null;

  // One balance for a day: the last one given. The ones a person took back are skipped (review A3).
  const checks = new Map<string, BalanceCheck>();
  for (const row of tx
    .select({
      id: loanAnchors.id,
      date: loanAnchors.asOfDate,
      balanceCents: loanAnchors.balanceCents,
      leavesOutInterest: loanAnchors.leavesOutInterest,
    })
    .from(loanAnchors)
    .where(and(eq(loanAnchors.itemId, itemId), isNull(loanAnchors.retractedAt)))
    .orderBy(asc(loanAnchors.asOfDate), asc(loanAnchors.id))
    .all()) {
    checks.set(row.date, row);
  }

  /*
    In the loan's OWN frame, dated by the TRANSACTION (the v1.25.0 rule) and whole: what a payment
    really took off is the engine's to say. The size is the payment's own, because part of a
    transaction can be on a loan; only the sign is the transaction's.
  */
  const movements = tx
    .select({ id: transactions.id, date: transactions.date, cents: loanPayments.amountCents, wholeCents: transactions.amountCents, after: loanPayments.afterBalance })
    .from(loanPayments)
    .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
    .where(eq(loanPayments.itemId, itemId))
    .orderBy(asc(transactions.date), asc(loanPayments.id))
    .all()
    .map(
      (row): HistoryMovement => ({ id: row.id, date: row.date, after: row.after, amountCents: loanSignedDelta(item.direction, Math.sign(row.wholeCents) * row.cents) }),
    );

  const interest = item.basis !== null && item.rateBps !== null;
  const rateHistory: RateInForce[] = item.basis === null ? [] : ratesOf(tx, itemId);
  const ordered = [...checks.values()];
  /*
    THE ITEM'S OWN COLUMNS ARE THE FALLBACK, and this is load-bearing. A day before the first rate
    charges nothing, so a loan with a rate and an empty history would silently stop earning interest:
    a database restored from an older backup, or a rate set outside the form.
  */
  if (interest && rateHistory.length === 0) rateHistory.push({ effectiveFrom: ordered[0]?.date ?? item.startedOn, rateBps: item.rateBps!, basis: item.basis! });

  return {
    direction: item.direction,
    startedOn: item.startedOn,
    storedCents: item.storedCents,
    interest: rateHistory.length > 0,
    checks: ordered,
    principalCents: item.principalCents,
    postingDay: postingDayFor(item.startedOn, item.postingDay),
    rateHistory,
    movements,
  };
}

export function ratesOf(tx: LoanTx, itemId: number): RateInForce[] {
  return tx
    .select({ effectiveFrom: loanRateHistory.effectiveFrom, rateBps: loanRateHistory.rateBps, basis: loanRateHistory.basis })
    .from(loanRateHistory)
    .where(eq(loanRateHistory.itemId, itemId))
    .orderBy(asc(loanRateHistory.effectiveFrom), asc(loanRateHistory.id))
    .all();
}

/**
 * As loanFacts, for a loan whose balance is followed, and null for any other. One with a figure and no
 * balance row behind it (only a database older than those rows has any) counts from what the figure
 * would be without its payments, the day before the first of them. `followedCents` is that figure when
 * payments have just left the loan.
 */
export function followedFacts(tx: LoanTx, itemId: number, followedCents?: number): LoanFacts | null {
  const facts = loanFacts(tx, itemId);
  if (facts === null || facts.checks.length > 0) return facts;
  if (facts.storedCents === null) return null;
  const stored = new Map(
    tx.select({ txnId: loanPayments.txnId, cents: loanPayments.appliedCents }).from(loanPayments).where(eq(loanPayments.itemId, itemId)).all().map((row) => [row.txnId, row.cents]),
  );
  const moved = facts.movements.reduce((total, move) => total + Math.sign(move.amountCents) * (stored.get(move.id!) ?? 0), 0);
  const first = [facts.startedOn, ...facts.movements.map((move) => move.date)].sort()[0]!;
  const balanceCents = Math.max(0, (followedCents ?? facts.storedCents) - moved);
  return { ...facts, interest: false, rateHistory: [], checks: [{ date: addDaysIso(first, -1), balanceCents, leavesOutInterest: false }] };
}

/** The loan as it was known on a day, or null when no balance reaches back that far. */
export function factsOn(facts: LoanFacts, day: string): HistoryInput | null {
  const checks = facts.checks.filter((check) => check.date <= day);
  return checks.length === 0 ? null : { ...facts, checks, today: day };
}

/** As factsOn, for a screen or a write that needs an answer: a first balance dated ahead counts from its own day. */
export function factsNow(facts: LoanFacts, today: string): HistoryInput | null {
  return factsOn(facts, today) ?? (facts.checks.length === 0 ? null : factsOn(facts, facts.checks[0]!.date));
}

/** From the newest balance on or before `day`: what the loan owes, and the interest rows it should have. */
export function ledgerFacts(tx: LoanTx, itemId: number, day: string): LedgerInput | null {
  const facts = loanFacts(tx, itemId);
  if (facts === null || !facts.interest) return null;
  const input = factsOn(facts, day);
  return input === null ? null : { ...stretchOf(input, input.checks.length - 1), stored: storedSince(tx, itemId, input.checks.at(-1)!.date) };
}

/**
 * BY PERIOD START, not period end. A balance supersedes every period that BEGAN before it, the
 * corrections of older versions included: their periodStart names the month they corrected (review A1).
 */
function storedSince(tx: LoanTx, itemId: number, date: string): StoredPosting[] {
  return tx
    .select({
      kind: loanPostings.kind,
      periodStart: loanPostings.periodStart,
      periodEnd: loanPostings.periodEnd,
      openingCents: loanPostings.openingCents,
      interestCents: loanPostings.interestCents,
      paymentsCents: loanPostings.paymentsCents,
      advancesCents: loanPostings.advancesCents,
      closingCents: loanPostings.closingCents,
      rateBps: loanPostings.rateBps,
      basis: loanPostings.basis,
      averageDailyBalanceCents: loanPostings.averageDailyBalanceCents,
      note: loanPostings.note,
    })
    .from(loanPostings)
    .where(and(eq(loanPostings.itemId, itemId), gte(loanPostings.periodStart, date)))
    .orderBy(asc(loanPostings.periodEnd), asc(loanPostings.id))
    .all();
}

/**
 * Makes the stored months the ones the engine says, and answers with the ones that are news: months
 * that ended after everything already written down. A month that is only redone is not.
 */
function recordMonths(tx: LoanTx, itemId: number, input: HistoryInput, opts: { stamp: string; actorUserId: number | null }): StoredPosting[] {
  const start = input.checks.at(-1)!.date;
  const newest = tx
    .select({ day: loanPostings.periodEnd })
    .from(loanPostings)
    .where(and(eq(loanPostings.itemId, itemId), eq(loanPostings.kind, 'posting')))
    .orderBy(desc(loanPostings.periodEnd))
    .limit(1)
    .get()?.day;
  // The month a balance falls inside starts again from it, under the same last day.
  tx.delete(loanPostings)
    .where(and(eq(loanPostings.itemId, itemId), lt(loanPostings.periodStart, start), gt(loanPostings.periodEnd, start)))
    .run();

  const stretch = stretchOf(input, input.checks.length - 1);
  let ledger = buildLedger({ ...stretch, stored: storedSince(tx, itemId, start) });
  if (ledger.recutFromPeriodStart !== null) {
    // Bounded twice: nothing before the month that changed, and never what is behind the newest balance.
    tx.delete(loanPostings)
      .where(and(eq(loanPostings.itemId, itemId), gte(loanPostings.periodStart, ledger.recutFromPeriodStart), gte(loanPostings.periodStart, start)))
      .run();
    ledger = buildLedger({ ...stretch, stored: storedSince(tx, itemId, start) });
  }
  for (const row of ledger.duePostings) {
    // Two callers on the same month (a payment landing as the nightly sweep runs) write it once.
    tx.insert(loanPostings).values({ ...row, itemId, createdAt: opts.stamp, createdByUserId: opts.actorUserId }).onConflictDoNothing().run();
  }
  return ledger.duePostings.filter((row) => newest === undefined || row.periodEnd > newest);
}

export interface RefreshedLoan {
  /** What is stored: without the interest that is still building up. */
  balanceCents: number;
  /** All of it, today. */
  owingCents: number;
  /** What each payment did, by transaction. */
  applied: Map<number, number>;
  /** The day of the newest balance: everything before it is inside it. */
  countedFrom: string;
  posted: StoredPosting[];
}

/**
 * Walks the loan and stores the answer: the balance, what each payment took off, and the months that
 * closed. Every write that touches a loan ends here, inside its own transaction.
 *
 * Null, and nothing written, for a loan whose balance nobody follows: a payment on it is recorded and
 * moves nothing (NEW-2). `followedCents` is for a loan with a figure and no balance row behind it, and
 * is what it would hold had the payments that just left never been there.
 */
export function refreshLoan(
  tx: LoanTx,
  itemId: number,
  today: string,
  opts: { stamp: string; actorUserId?: number | null; followedCents?: number },
): RefreshedLoan | null {
  const facts = followedFacts(tx, itemId, opts.followedCents);
  if (facts === null) return null;
  const input = factsNow(facts, today)!;
  const countedFrom = input.checks.at(-1)!.date;

  let done: RefreshedLoan;
  try {
    // The walk first: one that cannot be done leaves the stored months as they were.
    const history = buildHistory(input);
    const posted = facts.interest ? recordMonths(tx, itemId, input, { stamp: opts.stamp, actorUserId: opts.actorUserId ?? null }) : [];
    done = { balanceCents: history.postedBalanceCents, owingCents: history.owingCents, applied: history.applied, countedFrom, posted };
  } catch (error) {
    // One corrupt date must not stop a payment from being linked, or an import from finishing (review A4).
    if (!(error instanceof LedgerRangeError)) throw error;
    console.error('[loans] could not walk item ' + itemId, error);
    done = plainWalk(input);
  }

  const inside = new Set(input.movements.filter((move) => isInside(move, input.checks[0]!)).map((move) => move.id));
  // followedFacts reads a balance nobody typed back out of what the payments did, so one that has not come yet did nothing.
  const typed = facts.checks[0]!.id !== undefined;
  for (const move of input.movements) {
    // Not reached by the walk: it is in the first balance already, or months ahead.
    const cents = done.applied.get(move.id!) ?? (inside.has(move.id) || !typed ? 0 : Math.abs(move.amountCents));
    done.applied.set(move.id!, cents);
  }
  for (const row of tx.select({ id: loanPayments.id, txnId: loanPayments.txnId, cents: loanPayments.appliedCents }).from(loanPayments).where(eq(loanPayments.itemId, itemId)).all()) {
    const cents = done.applied.get(row.txnId) ?? 0;
    if (cents !== row.cents) tx.update(loanPayments).set({ appliedCents: cents }).where(eq(loanPayments.id, row.id)).run();
  }
  if (done.balanceCents !== facts.storedCents) {
    tx.update(warrantyItems).set({ currentBalanceCents: done.balanceCents }).where(eq(warrantyItems.id, itemId)).run();
  }
  return done;
}

/** Is a payment part of a balance already? One on the day itself is, unless a person said it came after. */
export function isInside(move: { date: string; after: boolean }, check: { date: string }): boolean {
  return move.date < check.date || (move.date === check.date && !move.after);
}

/** The newest balance and the payments after it, with no months and no interest. */
function plainWalk(input: HistoryInput): RefreshedLoan {
  const check = input.checks.at(-1)!;
  const applied = new Map<number, number>();
  let balance = check.balanceCents;
  for (const move of input.movements) {
    if (isInside(move, check) || move.date > input.today) continue;
    const cents = move.amountCents < 0 ? Math.min(-move.amountCents, balance) : move.amountCents;
    balance += Math.sign(move.amountCents) * cents;
    applied.set(move.id!, cents);
  }
  return { balanceCents: balance, owingCents: balance, applied, countedFrom: check.date, posted: [] };
}

/** Everything owed today, interest so far included. Null when no balance is followed. */
export function owingOn(tx: LoanTx, itemId: number, today: string): number | null {
  const facts = followedFacts(tx, itemId);
  if (facts === null) return null;
  try {
    return buildHistory(factsNow(facts, today)!).owingCents;
  } catch (error) {
    if (!(error instanceof LedgerRangeError)) throw error;
    return facts.storedCents;
  }
}
