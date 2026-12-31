import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, sql, type SQL } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { accounts, billInstallments, loanAnchors,
  loanPostings,
  loanRateHistory, loanMatcherRules, loanPayments, transactions, transactionSplits, users, warrantyItemTypes, warrantyItems } from '@/db/schema';
import { canActOnOwner, ownerScope, NOT_YOURS_ERROR, type Viewer } from '@/lib/auth/viewer';
import { withinRecordedAmountBand } from '@/lib/categorize/amount-bounds';
import { nowIso } from '@/lib/clock';
// v1.31.0 R-03 / ruling R24: which display_description writer outranks which, defined once.
import { displaySourceMayWrite } from '@/lib/display-source';
import { addDaysIso, addMonths, addMonthsClamped, dayLabel, daysBetweenIso, monthEnd, monthOf, monthRange, monthStart, todayIso } from '@/lib/dates';
import { loanBalanceChecks } from '@/lib/loan-balance-checks';
import type { RateVerdict } from '@/lib/notify/ratelimit';
import { meanCents } from '@/lib/predict/stats';
import { releaseLoanParts, soleOwnerClause } from '@/lib/splits';
import { displayNameOf, getTransaction, OTHER_ACCOUNT_LABEL } from '@/lib/transactions';
import {
  countsInPartError,
  isLoanRepayment,
  lenderKeepsFigures,
  loanSignedDelta,
  loanSavedWords,
  loanTransactionName,
  LOAN_ALREADY_LINKED_ERROR,
  LOAN_LENT_FIRST_ENTRY_ERROR,
  LOAN_TYPE_UNAVAILABLE_ERROR,
  type BillingCycle,
  type LoanDirection,
} from '@/lib/warranty/constants';
import { type InterestBasis } from '@/lib/loans/interest';
import {
  factsNow,
  factsOn,
  followedFacts,
  isInside,
  ledgerFacts,
  loanFacts,
  owingOn,
  ratesOf,
  refreshLoan,
  type LoanTx,
  type RefreshedLoan,
} from '@/lib/loans/store';
import { raiseInterestPosted, type PostedLoan } from '@/lib/notify/evaluate/loans';
import { raiseLoanPaidOff } from '@/lib/notify/raise';
import {
  buildHistory,
  buildLedger,
  LedgerRangeError,
  periodCharge,
  postingDateInMonth,
  postingDayFor,
  type Ledger,
  type LoanHistory,
  type RateInForce,
  type StoredPosting,
} from '@/lib/loans/ledger';
import { createWarrantyItem, getWarrantyItem, type WarrantyInput } from '@/lib/warranty/items';
import { createItemType, listItemTypes, ItemTypeError, type ItemType } from '@/lib/warranty/types';

/**
 * Loan money-tracking (spec 2026-08-17 §13).
 *
 * v1.47.0: interest is computed now, but not here. MUST-13.1' puts every interest calculation in
 * src/lib/loans/interest.ts, a pure module this file feeds; what remains true is that nothing in
 * this file multiplies, accrues,
 * projects or amortises with it. Task 14 is expected to lock that in with its own grep-style
 * invariant test, the same way tests/lib/loans/invariants.test.ts (added by Task 10's round-3
 * fix) locks in transactions.amount_cents' immutability.
 *
 * MUST-13.2: loan payments STAY in their spending category and in every budget. Nothing here
 * writes is_transfer, category_id or attributed_user_id -- a car payment is money that left the
 * household this month, and hiding it from the budget would make the budget wrong.
 *
 * v1.21.0 (item 13) narrows the second half of that sentence, the same way reports.ts's
 * NOT_PRINCIPAL_MOVEMENT and engine.ts's REVIEW_WHERE each carry their own narrow, argued
 * carve-out of a broad rule (see tests/ops/loan-invariants.test.ts's MUST-13.2 section): this
 * file now ALSO writes transactions.display_description / display_source, in
 * applyLoanDescription / revertLoanDescription below, so a loan-linked row reads as what it is.
 * That is a presentational label, never one of the three spend-relevant columns named above, and
 * it changes no budget total and no report total -- MUST-13.2's actual protection (a car payment
 * counts as spend) is untouched. Nowhere else in this file reads or writes any other column on
 * `transactions` besides `amount_cents` (read-only, for sign recovery) and `date` (read-only, for
 * chronological replay -- see recomputeBalance).
 */
export const MAX_RULES_PER_LOAN = 5;
export const LOAN_BACKFILL_DAYS = 365;
export const LOAN_BACKFILL_MAX = 500;

/**
 * Ruling R2's window, in one place. A payment further than this from every unpaid installment is
 * not evidence about which one it paid, so the earliest-unpaid fallback (the v1.12.0 behaviour)
 * takes over rather than the code guessing.
 */
export const INSTALLMENT_MATCH_WINDOW_DAYS = 45;

/** F6 fix-round: the repo's chunking convention (src/lib/import/commit.ts, categorize/engine.ts)
 * applied to the id lists this file receives from callers, which are never capped in advance. */
const ID_CHUNK = 400;

function chunkIds(ids: number[]): number[][] {
  const out: number[][] = [];
  for (let offset = 0; offset < ids.length; offset += ID_CHUNK) out.push(ids.slice(offset, offset + ID_CHUNK));
  return out;
}

/**
 * MUST-14.12 / MUST-14.13: the third in-memory bucket in the codebase (notify's, update's,
 * this one). They stay separate because their windows, scopes and reset semantics differ and
 * a shared abstraction over three call sites would be one abstraction and three special
 * cases. If a fourth appears, extract then.
 *
 * This is the ONE loan action that carries a limit: ordinary loan CRUD and assign/unassign
 * carry none, consistent with every existing warranty and transaction action. The backfill
 * is the only expensive one. It scans up to a year of transactions.
 */
export const BACKFILL_WINDOW_MS = 10 * 60_000;
export const BACKFILL_MAX_GLOBAL = 5;

let backfillClock: () => number = () => Date.now();
const backfillStamps: number[] = [];

export function setLoanRateLimitClockForTests(next: (() => number) | null): void {
  backfillClock = next ?? (() => Date.now());
}

export function resetLoanRateLimitsForTests(): void {
  backfillStamps.length = 0;
}

export function checkLoanBackfill(now: number = backfillClock()): RateVerdict {
  while (backfillStamps.length > 0 && (backfillStamps[0] as number) <= now - BACKFILL_WINDOW_MS) backfillStamps.shift();
  if (backfillStamps.length >= BACKFILL_MAX_GLOBAL) {
    const oldest = backfillStamps[0] ?? now;
    const waitMs = Math.max(0, oldest + BACKFILL_WINDOW_MS - now);
    return { allowed: false, retryAfterMinutes: Math.max(1, Math.ceil(waitMs / 60_000)) };
  }
  backfillStamps.push(now);
  return { allowed: true, retryAfterMinutes: 0 };
}

// ---------------------------------------------------------------- matcher rules

export interface LoanRule {
  id: number;
  itemId: number;
  merchantContains: string;
  accountId: number | null;
  enabled: boolean;
}

export function listLoanRules(itemId: number): LoanRule[] {
  return getDb()
    .select({
      id: loanMatcherRules.id,
      itemId: loanMatcherRules.itemId,
      merchantContains: loanMatcherRules.merchantContains,
      accountId: loanMatcherRules.accountId,
      enabled: loanMatcherRules.enabled,
    })
    .from(loanMatcherRules)
    .where(eq(loanMatcherRules.itemId, itemId))
    .orderBy(asc(loanMatcherRules.id))
    .all();
}

/**
 * MUST-11.11: merchant_contains is stored UPPERCASED, because it is compared against
 * transactions.normalized_merchant and normalizeMerchant() uppercases. No lower() wrapper on
 * either side. (This is the same normalizer-casing trap the notify build hit in its R1
 * review finding; it is called out here so it is not hit twice.)
 *
 * MUST-11.12: MAX_RULES_PER_LOAN is enforced here as well as in the action, so a caller that
 * does not route through the action cannot exceed it either.
 */
export function saveLoanRule(input: {
  itemId: number;
  merchantContains: string;
  accountId: number | null;
  enabled: boolean;
  at?: Date;
}): number {
  const at = nowIso(input.at ?? new Date());
  const merchant = input.merchantContains.trim().toUpperCase();
  if (merchant.length < 3) throw new Error('Use at least three characters, or this will match almost everything.');
  if (listLoanRules(input.itemId).length >= MAX_RULES_PER_LOAN) throw new Error('Five rules per loan is the limit.');
  const row = getDb()
    .insert(loanMatcherRules)
    .values({
      itemId: input.itemId,
      merchantContains: merchant,
      accountId: input.accountId,
      enabled: input.enabled,
      createdAt: at,
      updatedAt: at,
    })
    .returning({ id: loanMatcherRules.id })
    .get();
  return row.id;
}

/**
 * R27c (docs/PENDING-FIXES.md): how many transactions a proposed rule would actually reach, in
 * THIS household's own data, before it is saved.
 *
 * WHY A COUNT AND NOT A WORD LIST. The obvious version of R27c is a blocklist -- INTERAC,
 * E-TRANSFER, WITHDRAWAL, DRAFT -- and it is wrong in both directions. "E-TRANSFER" is a disaster
 * for a household that moves money that way every week and completely fine for one that has sent
 * two in its life; meanwhile the genuinely dangerous text for some other household is a word
 * nobody thought to list. The only honest reading of "too broad" is how much it actually catches
 * here, which is a number this app can compute exactly.
 *
 * It answers the question the matcher will really ask: same substring test, same optional account
 * scope, same outgoing-only rule, and the same R27a amount band -- otherwise the count would
 * promise matches `applyPaymentMatchers` would then refuse, which is a worse kind of wrong than
 * saying nothing.
 *
 * NEVER REFUSES. This is a sentence the form shows, not a gate. The household may have a good
 * reason, the rule is reversible, and the three-character floor in saveLoanRule already stops the
 * genuinely absurd case. R27's own ruling is the argument for restraint here: the descriptions on
 * a repayment ARE generic, and the app has no standing to say the household is wrong about their
 * own bank.
 */
/**
 * R27b (docs/PENDING-FIXES.md): "rule-linked loan payments could land in the review queue rather
 * than applying silently, so a wrong link costs a click instead of going unnoticed."
 *
 * The R27 ruling is why this is the item that mattered of the three it spawned. A loan can be
 * repaid by e-transfer, cash or bank draft; the matcher is a substring test over generic text; and
 * a wrong match does not merely mislabel a row, it MOVES A LOAN BALANCE. Until now the only way to
 * catch one was to happen to notice it on the row menu.
 *
 * NO MIGRATION. `loan_payments.source` has recorded 'rule' against 'manual' since the table was
 * created -- what was missing was anywhere to SEE the rule-made ones. A manual link is a person
 * naming this row and needs no second opinion, which is the same asymmetry the R27 ruling drew
 * when it decided only a manual assign earns a rename.
 *
 * A WINDOW, not the whole history: a link from eight months ago that the household has lived with
 * is not news, and a list that only grows is one nobody reads. `days` is the caller's choice.
 */
export interface RuleLinkedPayment {
  txnId: number;
  itemId: number;
  itemName: string;
  amountCents: number;
  appliedCents: number;
  date: string;
  description: string;
  linkedAt: string;
}

export function ruleLinkedPayments(days: number, now: Date = new Date()): RuleLinkedPayment[] {
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  return getDb()
    .select({
      txnId: loanPayments.txnId,
      itemId: loanPayments.itemId,
      itemName: warrantyItems.name,
      amountCents: loanPayments.amountCents,
      appliedCents: loanPayments.appliedCents,
      date: transactions.date,
      description: transactions.rawDescription,
      linkedAt: loanPayments.createdAt,
    })
    .from(loanPayments)
    .innerJoin(warrantyItems, eq(warrantyItems.id, loanPayments.itemId))
    .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
    .where(and(eq(loanPayments.source, 'rule'), gte(loanPayments.createdAt, since)))
    .orderBy(desc(loanPayments.id))
    .all();
}

/**
 * v1.58.1: the item owner's own id when that owner is self-scoped (what ownerScope returns for the
 * same user), otherwise null. A rule on such an item only considers transactions attributed to that
 * owner; null keeps the household-wide match.
 */
const itemOwnerScopeSql = sql<number | null>`case when ${users.visibility} = 'self' and ${users.role} <> 'admin' then ${users.id} else null end`;

/** A LIKE pattern matching `text` as a literal substring, with a backslash as the escape character. */
function likeContains(text: string): string {
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/**
 * True when the transaction is `ownerId`'s alone: attributed to them, with no split part set to
 * anyone else. A self-scoped rule owner's rule links only such a transaction.
 */
function soleOwnedBy(tx: ReturnType<typeof getDb>, txnId: number, ownerId: number): boolean {
  const row = tx
    .select({ id: transactions.id })
    .from(transactions)
    .where(and(eq(transactions.id, txnId), soleOwnerClause(ownerId)))
    .get();
  return row !== undefined;
}

export function loanRuleReach(input: { itemId: number; merchantContains: string; accountId: number | null }): number {
  const needle = input.merchantContains.trim().toUpperCase();
  if (needle.length === 0) return 0;
  const db = getDb();
  const item = db
    .select({ billingAmountCents: warrantyItems.billingAmountCents, ownerScopeId: itemOwnerScopeSql })
    .from(warrantyItems)
    .innerJoin(users, eq(users.id, warrantyItems.ownerUserId))
    .where(eq(warrantyItems.id, input.itemId))
    .get();
  const ownerScopeId = item?.ownerScopeId ?? null;

  const rows = db
    .select({ amountCents: transactions.amountCents })
    .from(transactions)
    .where(
      and(
        // Outgoing only: a repayment rule never matches money arriving, so counting deposits
        // would inflate the warning with rows that could not link (applyPaymentMatchers' own
        // `amountCents >= 0` skip).
        lt(transactions.amountCents, 0),
        // Escaped, so % and _ in a pattern count as the characters the matcher's substring test sees.
        sql`${transactions.normalizedMerchant} like ${likeContains(needle)} escape '\\'`,
        ...(input.accountId === null ? [] : [eq(transactions.accountId, input.accountId)]),
        ...(ownerScopeId === null ? [] : [soleOwnerClause(ownerScopeId)]),
      ),
    )
    .all();

  const billing = item?.billingAmountCents ?? null;
  if (billing === null || billing <= 0) return rows.length;
  return rows.filter((row) => withinRecordedAmountBand(row.amountCents, billing)).length;
}

export function deleteLoanRule(id: number): boolean {
  return getDb().delete(loanMatcherRules).where(eq(loanMatcherRules.id, id)).run().changes > 0;
}

// ---------------------------------------------------------------- links

export interface LoanLink {
  id: number;
  txnId: number;
  itemId: number;
  itemName: string;
  amountCents: number;
  appliedCents: number;
  source: 'rule' | 'manual';
  /** It came after the balance given for the same day. */
  afterBalance: boolean;
}

/**
 * One query, served by loan_payments_txn_idx. Every link, whoever's loan it is: an internal read for
 * the write paths (an assign's over-link warning, an unassign's amount, the bulk undo, the engine).
 * A page shows visibleLoanLinksForTransactions instead.
 */
export function loanLinksForTransactions(txnIds: number[]): Map<number, LoanLink[]> {
  const out = new Map<number, LoanLink[]>();
  if (txnIds.length === 0) return out;
  const db = getDb();
  for (const chunk of chunkIds(txnIds)) {
    const rows = db
      .select({
        id: loanPayments.id,
        txnId: loanPayments.txnId,
        itemId: loanPayments.itemId,
        itemName: warrantyItems.name,
        amountCents: loanPayments.amountCents,
        appliedCents: loanPayments.appliedCents,
        source: loanPayments.source,
        afterBalance: loanPayments.afterBalance,
      })
      .from(loanPayments)
      .innerJoin(warrantyItems, eq(warrantyItems.id, loanPayments.itemId))
      .where(inArray(loanPayments.txnId, chunk))
      .orderBy(asc(loanPayments.id))
      .all();
    for (const row of rows) {
      const list = out.get(row.txnId) ?? [];
      list.push(row);
      out.set(row.txnId, list);
    }
  }
  return out;
}

/**
 * v1.64.1. The links a viewer may see on these transactions: only those whose loan resolves for them
 * through getWarrantyItem (every loan for a household viewer, their own for a self viewer). A
 * household loan rule can link a self viewer's own payment to someone else's loan; that link's
 * loan name, amounts and Unassign control are not theirs to see. A transaction left with no visible
 * link is absent from the map.
 */
export function visibleLoanLinksForTransactions(txnIds: number[], viewer: Viewer): Map<number, LoanLink[]> {
  const all = loanLinksForTransactions(txnIds);
  if (ownerScope(viewer) === null) return all;
  const resolves = new Map<number, boolean>();
  const visible = (itemId: number): boolean => {
    let seen = resolves.get(itemId);
    if (seen === undefined) {
      seen = getWarrantyItem(itemId, viewer) !== null;
      resolves.set(itemId, seen);
    }
    return seen;
  };
  const out = new Map<number, LoanLink[]>();
  for (const [txnId, links] of all) {
    const kept = links.filter((link) => visible(link.itemId));
    if (kept.length > 0) out.set(txnId, kept);
  }
  return out;
}

interface ActiveRule {
  ruleId: number;
  itemId: number;
  merchantContains: string;
  accountId: number | null;
  /** NULL for a bill, and for a loan whose balance was never anchored. */
  balanceCents: number | null;
  kind: 'loan' | 'bill';
  /** v1.14.0 (spec BU). 'owed' for every bill row -- a bill has no direction of its own, and
   *  loanFieldsAllowedForKind gates the other value to loan-kind items only (ruling P3). */
  direction: LoanDirection;
  /** R27a: what the item is recorded as billing, or null when nobody has said. See
   *  amountPlausibleFor below for why a null means "no amount check" rather than "no match". */
  billingAmountCents: number | null;
  /** v1.58.1: the item owner's id when that owner is self-scoped, else null (household-wide). */
  ownerScopeId: number | null;
  /** The transaction the loan was made from. */
  startedBy: number | null;
}

/**
 * Every ENABLED rule whose item is a loan-kind OR bill-kind item, in ONE query. This is the
 * dormancy bail: a household with neither pays one indexed read per import and nothing else
 * (AC5).
 *
 * v1.12.0: the balance requirement is a LOAN dormancy condition, not a general one. A bill has
 * no balance to move, so requiring a non-null one would make every bill rule permanently inert
 * -- the rule would save, report success, and never fire.
 */
/**
 * R27a (docs/PENDING-FIXES.md), the item the R27 ruling exposed: "a loan rule should be able to
 * carry an expected amount, matched within a tolerance. A $400 monthly repayment then stops
 * matching a $60 dinner split."
 *
 * Until now this matcher was a bare substring test on the merchant plus an optional account, with
 * NO AMOUNT CHECK AT ALL. So a rule broad enough to catch "he repays me by e-transfer" was broad
 * enough to catch every other e-transfer — and a wrong match here does not merely mislabel a row,
 * it MOVES A LOAN BALANCE. That was the real cost the R27 ruling identified; the rename it started
 * out about was never the defect.
 *
 * READS THE ITEM'S OWN RECORDED AMOUNT, so there is no migration and no new field to fill in —
 * exactly what R27a proposed. An item nobody has told what it bills has nothing to compare
 * against, and matches exactly as it did before.
 *
 * THE BAND IS DELIBERATELY LOOSE, and that is the whole design decision here. This is a behaviour
 * change landing on households already relying on these rules, so a tight window would silently
 * stop matching payments that are legitimately variable — a repayment rounded up, a bill that rose
 * at renewal, an extra month paid at once. Half to double the recorded amount kills the
 * $60-against-$400 case R27a actually names and leaves ordinary drift alone. If this ever proves
 * too loose for somebody, the follow-up is a per-rule tolerance column, which is R27a's own open
 * storage question and needs a migration this does not.
 *
 * Compared through `withinRecordedAmountBand` (src/lib/categorize/amount-bounds.ts, which reads
 * `amountWithinBounds`) rather than a `>=`
 * pair written here: that is the ONE amount predicate, and tests/ops/amount-bounds.test.ts refuses
 * a second copy of it anywhere under src/.
 */
function amountPlausibleFor(rule: ActiveRule, amountCents: number): boolean {
  if (rule.billingAmountCents === null || rule.billingAmountCents <= 0) return true;
  return withinRecordedAmountBand(amountCents, rule.billingAmountCents);
}

function activeRules(tx: ReturnType<typeof getDb>): ActiveRule[] {
  return tx
    .select({
      ruleId: loanMatcherRules.id,
      itemId: loanMatcherRules.itemId,
      merchantContains: loanMatcherRules.merchantContains,
      accountId: loanMatcherRules.accountId,
      balanceCents: sql<number | null>`${warrantyItems.currentBalanceCents}`,
      kind: sql<'loan' | 'bill'>`${warrantyItemTypes.kind}`,
      direction: warrantyItems.loanDirection,
      // R27a: what this item is RECORDED as billing. Null on an item nobody has told, in which
      // case there is nothing to compare a payment against and the amount check does not apply.
      billingAmountCents: warrantyItems.billingAmountCents,
      ownerScopeId: itemOwnerScopeSql,
      startedBy: warrantyItems.transactionId,
    })
    .from(loanMatcherRules)
    .innerJoin(warrantyItems, eq(warrantyItems.id, loanMatcherRules.itemId))
    .innerJoin(users, eq(users.id, warrantyItems.ownerUserId))
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(
      and(
        eq(loanMatcherRules.enabled, true),
        inArray(warrantyItemTypes.kind, ['loan', 'bill']),
        sql`(${warrantyItemTypes.kind} = 'bill' OR ${warrantyItems.currentBalanceCents} is not null)`,
      ),
    )
    .orderBy(asc(loanMatcherRules.id))
    .all();
}

/**
 * MUST-11.15: the link row IS the guard. INSERT ... ON CONFLICT DO NOTHING, and no row written means
 * the payment was on this loan already. What it did to the balance is refreshLoan's to say
 * (src/lib/loans/store.ts), so it starts at nothing.
 */
function linkRow(
  tx: LoanTx,
  input: { txnId: number; itemId: number; amountCents: number; source: 'rule' | 'manual'; at: string; afterBalance?: boolean },
): boolean {
  return (
    tx
      .insert(loanPayments)
      .values({
        txnId: input.txnId,
        itemId: input.itemId,
        amountCents: Math.abs(input.amountCents),
        appliedCents: 0,
        source: input.source,
        createdAt: input.at,
        afterBalance: input.afterBalance ?? false,
      })
      .onConflictDoNothing()
      .run().changes > 0
  );
}

/**
 * Walks a loan again and stores what it says, with word of any month whose interest was added. Every
 * write in this file ends here, inside its own transaction, so no way a payment can arrive leaves the
 * interest behind (2.3.0: a saved name and an import used to, until two in the morning).
 */
function bringUpToDate(
  tx: LoanTx,
  itemId: number,
  at: Date,
  opts: { today?: string; actorUserId?: number | null; followedCents?: number; collect?: PostedLoan[] } = {},
): RefreshedLoan | null {
  const done = refreshLoan(tx, itemId, opts.today ?? todayIso(at), {
    stamp: nowIso(at),
    actorUserId: opts.actorUserId,
    followedCents: opts.followedCents,
  });
  const line = done === null ? null : postedLine(tx, itemId, done);
  if (line !== null) {
    if (opts.collect !== undefined) opts.collect.push(line);
    else announce([line], at);
  }
  return done;
}

/**
 * Takes payments off a loan and walks it once, when they are all gone. For a loan with a figure and no
 * balance row behind it, what they had moved is handed on, or nothing would know it.
 */
function takeOff(tx: LoanTx, itemId: number, txnIds: number[], at: Date): void {
  const direction = tx.select({ direction: warrantyItems.loanDirection }).from(warrantyItems).where(eq(warrantyItems.id, itemId)).get()?.direction;
  if (direction === undefined) return;
  let moved = 0;
  for (const chunk of chunkIds(txnIds)) {
    const which = and(eq(loanPayments.itemId, itemId), inArray(loanPayments.txnId, chunk));
    for (const row of tx
      .select({ appliedCents: loanPayments.appliedCents, txnAmountCents: transactions.amountCents })
      .from(loanPayments)
      .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
      .where(which)
      .all()) {
      moved += loanSignedDelta(direction, Math.sign(row.txnAmountCents) * row.appliedCents);
    }
    tx.delete(loanPayments).where(which).run();
  }
  for (const txnId of txnIds) moveOpening(tx, itemId, txnId, null);
  const stored = tx.select({ cents: warrantyItems.currentBalanceCents }).from(warrantyItems).where(eq(warrantyItems.id, itemId)).get()?.cents ?? null;
  bringUpToDate(tx, itemId, at, { followedCents: stored === null ? undefined : Math.max(0, stored - moved) });
}

/** One row of a loan's statement history, newest last. */
export interface LoanAnchor {
  /** Withdrawn by a person; kept in the history, ignored by every balance read (review A3). */
  retractedAt: string | null;
  id: number;
  asOfDate: string;
  balanceCents: number;
  source: 'migrated' | 'form' | 'first-entry' | 'reconcile';
  createdAt: string;
  createdByUserId: number | null;
  note: string | null;
  interestRateBps: number | null;
  interestRateBasis: InterestBasis | null;
  paymentsBetweenCents: number | null;
  estimatedInterestCents: number | null;
  appBalanceCents: number | null;
  differenceCents: number | null;
  statedInterestCents: number | null;
  prefilledFrom: 'pdf' | 'csv' | null;
  prefillBalanceCents: number | null;
  receiptId: number | null;
  leavesOutInterest: boolean;
}

/** Oldest first, the order every reader wants: a history reads forward. */
export function listLoanAnchors(itemId: number): LoanAnchor[] {
  return getDb()
    .select()
    .from(loanAnchors)
    .where(eq(loanAnchors.itemId, itemId))
    .orderBy(asc(loanAnchors.asOfDate), asc(loanAnchors.id))
    .all()
    .map((row) => ({
      id: row.id,
      retractedAt: row.retractedAt,
      asOfDate: row.asOfDate,
      balanceCents: row.balanceCents,
      source: row.source,
      createdAt: row.createdAt,
      createdByUserId: row.createdByUserId,
      note: row.note,
      interestRateBps: row.interestRateBps,
      interestRateBasis: row.interestRateBasis,
      paymentsBetweenCents: row.paymentsBetweenCents,
      estimatedInterestCents: row.estimatedInterestCents,
      appBalanceCents: row.appBalanceCents,
      differenceCents: row.differenceCents,
      statedInterestCents: row.statedInterestCents,
      prefilledFrom: row.prefilledFrom,
      prefillBalanceCents: row.prefillBalanceCents,
      receiptId: row.receiptId,
      leavesOutInterest: row.leavesOutInterest,
    }));
}

/**
 * RULING R2: THE ONE WRITER of a human balance.
 *
 * Every figure a person confirms about a loan goes through here: Check the balance, the first balance
 * of a new loan, and createLoanFromTransaction. What is owed counts from the newest one. Everything
 * before it stays in the history, and the difference it made is one line of its own (v2.3.0; until
 * then a balance hid every payment before it).
 *
 * WHAT IT DELIBERATELY DOES NOT DO: explain the difference. difference_cents is arithmetic on two
 * knowns and therefore a fact; how much of it was interest, fees, or a payment nobody linked is not
 * knowable here and is not guessed (ruling R4).
 *
 * balance_updated_at becomes the balance's own date, not the moment of typing: a statement dated the
 * 1st and entered on the 18th used to move the balance as though it were true on the 18th.
 */
export function setLoanAnchor(input: {
  itemId: number;
  /** The day the figure was true. */
  asOfDate: string;
  balanceCents: number;
  source: 'migrated' | 'form' | 'first-entry' | 'reconcile';
  actorUserId: number | null;
  /** What a bank shows: the interest so far this month is not in it, and goes on building up. */
  leavesOutInterest?: boolean;
  /** Puts the figure of a balance right, instead of giving a new one for the day. */
  isCorrection?: boolean;
  note?: string | null;
  rateBps?: number | null;
  basis?: InterestBasis | null;
  statedInterestCents?: number | null;
  prefilledFrom?: 'pdf' | 'csv' | null;
  prefillBalanceCents?: number | null;
  receiptId?: number | null;
  at?: Date;
}): { balanceCents: number; anchorId: number; differenceCents: number | null } {
  const at = input.at ?? new Date();

  return getDb().transaction((tx) => {
    const item = tx
      .select({ rateBps: warrantyItems.interestRateBps, basis: warrantyItems.interestRateBasis })
      .from(warrantyItems)
      .where(eq(warrantyItems.id, input.itemId))
      .get();
    if (!item) throw new Error('That loan no longer exists.');

    // One balance for a day: the one before it for the same day is taken back, not left to compete.
    takeBackDay(tx, input.itemId, input.asOfDate, nowIso(at));
    const { id: anchorId } = tx
      .insert(loanAnchors)
      .values({
        itemId: input.itemId,
        asOfDate: input.asOfDate,
        balanceCents: input.balanceCents,
        source: input.source,
        createdAt: nowIso(at),
        createdByUserId: input.actorUserId,
        note: input.note ?? null,
        // The rate IN FORCE FROM THIS DATE, so editing the rate later cannot rewrite history (ruling R7).
        interestRateBps: input.rateBps === undefined ? item.rateBps : input.rateBps,
        interestRateBasis: input.basis === undefined ? item.basis : input.basis,
        leavesOutInterest: input.leavesOutInterest ?? false,
        statedInterestCents: input.statedInterestCents ?? null,
        prefilledFrom: input.prefilledFrom ?? null,
        prefillBalanceCents: input.prefillBalanceCents ?? null,
        receiptId: input.receiptId ?? null,
      })
      .returning({ id: loanAnchors.id })
      .get();
    // A figure given now has everything of that day in it, a payment said to come after the last one too.
    // One that only puts a figure right says nothing new about them.
    if (input.isCorrection !== true) {
      const thatDay = tx.select({ id: transactions.id }).from(transactions).where(eq(transactions.date, input.asOfDate));
      tx.update(loanPayments)
        .set({ afterBalance: false })
        .where(and(eq(loanPayments.itemId, input.itemId), eq(loanPayments.afterBalance, true), inArray(loanPayments.txnId, thatDay)))
        .run();
    }

    const gap = checkedGap(tx, input.itemId, anchorId);
    if (gap !== null) tx.update(loanAnchors).set(gap).where(eq(loanAnchors.id, anchorId)).run();
    dateNewestBalance(tx, input.itemId);
    const done = bringUpToDate(tx, input.itemId, at, { actorUserId: input.actorUserId });
    return { balanceCents: done?.balanceCents ?? input.balanceCents, anchorId, differenceCents: gap?.differenceCents ?? null };
  });
}

function takeBackDay(tx: LoanTx, itemId: number, asOfDate: string, stamp: string): void {
  tx.update(loanAnchors)
    .set({ retractedAt: stamp })
    .where(and(eq(loanAnchors.itemId, itemId), eq(loanAnchors.asOfDate, asOfDate), isNull(loanAnchors.retractedAt)))
    .run();
}

/** balance_updated_at is the day of the balance that governs, whichever that is after a change. */
function dateNewestBalance(tx: LoanTx, itemId: number): void {
  const newest = tx
    .select({ day: loanAnchors.asOfDate })
    .from(loanAnchors)
    .where(and(eq(loanAnchors.itemId, itemId), isNull(loanAnchors.retractedAt)))
    .orderBy(desc(loanAnchors.asOfDate))
    .limit(1)
    .get();
  if (newest !== undefined) tx.update(warrantyItems).set({ balanceUpdatedAt: `${newest.day}T00:00:00.000Z` }).where(eq(warrantyItems.id, itemId)).run();
}

/** What the app had for the day of this balance, and how far the balance moved it. Null for the first one. */
function checkedGap(
  tx: LoanTx,
  itemId: number,
  anchorId: number,
): { appBalanceCents: number; differenceCents: number; paymentsBetweenCents: number } | null {
  const facts = loanFacts(tx, itemId);
  const check = facts?.checks.find((one) => one.id === anchorId);
  if (facts === null || check === undefined) return null;
  const rows = safely(itemId, () => buildHistory(factsOn(facts, check.date)!).rows) ?? [];
  const at = rows.findLastIndex((row) => row.kind === 'checked' && row.id === anchorId);
  if (at === -1) return null;
  const from = rows.findLastIndex((row, index) => index < at && (row.kind === 'checked' || row.kind === 'opening'));
  const between = rows.slice(from + 1, at).reduce((total, row) => total - (row.paymentCents ?? 0) + (row.kind === 'advance' ? row.principalCents! : 0), 0);
  const differenceCents = rows[at]!.changeCents!;
  return { appBalanceCents: check.balanceCents - differenceCents, differenceCents, paymentsBetweenCents: between };
}

/** A corrupt date on one loan must not take a page, or a report over every loan, down with it (review A4). */
function safely<T>(itemId: number, read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof LedgerRangeError)) throw error;
    console.error('[loans] could not walk item ' + itemId, error);
    return null;
  }
}

/**
 * A10. Point a statement row at the file it came from, after both exist.
 *
 * reconcileLoanAction used to store the PDF FIRST and pass its id into setLoanAnchor. If the anchor
 * then failed -- a date the bounds refuse, a constraint, anything -- the file stayed on disk with a
 * warranty_receipts row nothing referenced: an orphan the receipt sweep will not touch (it is a
 * real row) and no screen lists. Writing the statement first and attaching the file second means a
 * failure at either step leaves nothing dangling: no anchor, no file; or an anchor with no file,
 * which is exactly what a household who did not keep the statement has.
 */
export function attachStatementReceipt(anchorId: number, receiptId: number): void {
  getDb().update(loanAnchors).set({ receiptId }).where(eq(loanAnchors.id, anchorId)).run();
}

/**
 * R1. The rate history for a loan, oldest first.
 *
 * warranty_items still holds the CURRENT rate, so every reader written before v1.48.0 is untouched.
 * This is the other question: what did it charge in March, which a variable-rate mortgage makes a
 * real one.
 */
/**
 * S3. The CSV column mapping this loan's statements were last read with.
 *
 * Stored on the item rather than in a settings table because it belongs to the lender, and the
 * loan is the only place the app knows which lender a statement came from.
 */
/** S3. Remember the columns this lender's statements were read with. */
export function rememberStatementCsvColumns(itemId: number, columnsJson: string): void {
  getDb().update(warrantyItems).set({ statementCsvColumns: columnsJson }).where(eq(warrantyItems.id, itemId)).run();
}

export function statementCsvColumnsFor(itemId: number): string | null {
  return (
    getDb()
      .select({ columns: warrantyItems.statementCsvColumns })
      .from(warrantyItems)
      .where(eq(warrantyItems.id, itemId))
      .get()?.columns ?? null
  );
}

export const listRateHistory = (itemId: number): RateInForce[] => ratesOf(getDb(), itemId);

/**
 * R2. Record a rate from a date, and post whatever that makes due.
 *
 * Two writes in one transaction: the history row, which is what a closed period will be re-read
 * against, and the item's own columns, which every existing reader uses for "what does it charge
 * now". Keeping both is what lets this land without rewriting those readers.
 */
export function addRateChange(input: {
  itemId: number;
  effectiveFrom: string;
  rateBps: number;
  basis: InterestBasis;
  actorUserId: number | null;
  at?: Date;
}): void {
  const at = input.at ?? new Date();
  const stamp = nowIso(at);
  getDb().transaction((tx) => {
    tx.insert(loanRateHistory)
      .values({
        itemId: input.itemId,
        effectiveFrom: input.effectiveFrom,
        rateBps: input.rateBps,
        basis: input.basis,
        createdAt: stamp,
        createdByUserId: input.actorUserId,
      })
      .run();
    tx.update(warrantyItems)
      .set({ interestRateBps: input.rateBps, interestRateBasis: input.basis, updatedAt: stamp })
      .where(eq(warrantyItems.id, input.itemId))
      .run();
  });
  postDueInterest(input.itemId, todayIso(at), { actorUserId: input.actorUserId, at });
}

/**
 * Why a new rate cannot start on this day, or null when it can. The newest row by date is the one
 * that counts, so a rate filed before the one there is now would run up to it and quietly stop, and
 * one from a day ahead would be shown as the rate there is today.
 */
export function rateStartRefusal(itemId: number, effectiveFrom: string, today: string): string | null {
  if (effectiveFrom > today) return 'That day has not come yet. Change the rate when it does.';
  const now = listRateHistory(itemId).at(-1);
  if (now === undefined || effectiveFrom >= now.effectiveFrom) return null;
  return `The rate there is now started on ${dayLabel(now.effectiveFrom, '')}. Pick that day or a later one.`;
}

/**
 * Makes a loan's first rate count from `day`, and answers with the day it counted from until now, or
 * null when nothing moved. A first rate used to begin on the day it was typed in, so a loan could
 * show no interest for the weeks before. postDueInterest then settles any month that closed.
 */
export function countInterestFrom(input: { itemId: number; day: string; actorUserId: number | null; at?: Date }): string | null {
  const at = input.at ?? new Date();
  const history = listRateHistory(input.itemId);
  const first = history[0];
  // A rate typed twice on one day is two rows that move together, or an Undo could not find the way back.
  const next = history.find((rate) => rate.effectiveFrom !== first?.effectiveFrom);
  if (first === undefined || first.effectiveFrom === input.day || (next !== undefined && input.day >= next.effectiveFrom)) return null;
  getDb()
    .update(loanRateHistory)
    .set({ effectiveFrom: input.day })
    .where(and(eq(loanRateHistory.itemId, input.itemId), eq(loanRateHistory.effectiveFrom, first.effectiveFrom)))
    .run();
  postDueInterest(input.itemId, todayIso(at), { actorUserId: input.actorUserId, at });
  return first.effectiveFrom;
}

/**
 * v2.3.0. What a corrected start day does to the first balance. An earlier one does nothing: the balance
 * is still what was owed on its own day. A later one takes a balance from before it along, with the rate
 * that began on the old day, and throws where a payment or another balance is in the way. The caller
 * walks the loan again.
 */
export function moveLoanStart(input: { itemId: number; from: string; to: string }): void {
  const { itemId, from, to } = input;
  const db = getDb();
  const facts = loanFacts(db, itemId);
  if (facts === null || to <= from) return;
  const [first, second] = facts.checks;
  const moves = first !== undefined && first.date < to;
  const paid = facts.movements[0]?.date;
  // On the balance's own day a payment is inside it, so a balance that moves there would swallow one.
  if (paid !== undefined && (to > paid || (to === paid && moves))) {
    throw new Error(`There is a payment from ${dayLabel(paid, '')}, so the loan ${moves && from < paid ? 'has to start before that' : 'cannot start after that'}.`);
  }
  if (!moves) return;
  if (second !== undefined && to >= second.date) throw new Error(`There is a balance from ${dayLabel(second.date, '')}, so the loan has to start before that.`);
  db.update(loanAnchors).set({ asOfDate: to }).where(eq(loanAnchors.id, first.id!)).run();
  const next = listRateHistory(itemId).find((rate) => rate.effectiveFrom > from)?.effectiveFrom;
  if (next === undefined || to < next) {
    db.update(loanRateHistory).set({ effectiveFrom: to }).where(and(eq(loanRateHistory.itemId, itemId), eq(loanRateHistory.effectiveFrom, from))).run();
  }
  dateNewestBalance(db, itemId);
}

/** What a payment would do. */
export interface PaymentPreview {
  /** What it takes off the loan, or adds to it. */
  appliedCents: number;
  /** How much of a repayment covers interest. */
  interestCents: number;
  /** Everything owed today, with it in. */
  owingCents: number;
  /** The day of the newest balance, when it is part of that balance already and moves nothing. */
  insideBalanceOf: string | null;
  /** The day of the newest balance, when that is its own day: only a person knows which came first. */
  balanceOn: string | null;
}

/**
 * v2.3.0. What the page says before a payment is saved, from the same walk that saves it. `cents` is in
 * the loan's own frame, a repayment negative, and `without` is the payment this one is to replace. Null
 * when the loan has no balance.
 */
export function previewPayment(input: { itemId: number; date: string; cents: number; after: boolean; without?: number; today: string }): PaymentPreview | null {
  const facts = followedFacts(getDb(), input.itemId);
  if (facts === null) return null;
  const id = -1;
  const others = facts.movements.filter((move) => move.id !== input.without);
  const walk = factsNow({ ...facts, movements: [...others, { id, date: input.date, amountCents: input.cents, after: input.after }].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)) }, input.today)!;
  const history = safely(input.itemId, () => buildHistory(walk));
  if (history === null) return null;
  const newest = walk.checks.at(-1)!;
  return {
    appliedCents: history.applied.get(id) ?? 0,
    interestCents: history.rows.find((row) => row.id === id && row.kind === 'payment')?.detail?.paidToInterestCents ?? 0,
    owingCents: history.owingCents,
    insideBalanceOf: isInside({ date: input.date, after: input.after }, newest) ? newest.date : null,
    balanceOn: newest.date === input.date ? newest.date : null,
  };
}

/** What the app has for a day, to hold a balance against. */
export interface DayFigure {
  /** Everything owed, interest so far included. Null when no earlier balance reaches that day. */
  owingCents: number | null;
  /** How much of it is interest that is not on the balance yet. */
  accruedCents: number;
  /** A balance was typed in for that very day: another one takes its place, so it is not counted here. */
  hasBalance: boolean;
  /** A later balance, which goes on deciding what is owed now. */
  newerOn: string | null;
}

/** `isCorrection` leaves out the payments that came after the balance of that day: they still come after it. */
export function loanOnDay(itemId: number, day: string, isCorrection = false): DayFigure {
  const known = followedFacts(getDb(), itemId);
  const facts = known === null || !isCorrection ? known : { ...known, movements: known.movements.filter((move) => move.date !== day || !move.after) };
  const newest = facts?.checks.at(-1)?.date ?? '';
  const input = facts === null ? null : factsOn({ ...facts, checks: facts.checks.filter((check) => check.date !== day) }, day);
  const history = input === null ? null : safely(itemId, () => buildHistory(input));
  return {
    owingCents: history?.owingCents ?? null,
    accruedCents: history?.accruedCents ?? 0,
    hasBalance: facts?.checks.some((check) => check.date === day) ?? false,
    newerOn: newest > day ? newest : null,
  };
}

/** What a transaction that was just put on a loan did to it, in one line. */
export function whatItDid(input: { itemId: number; txnId: number; today: string }): string {
  const { itemId, txnId, today } = input;
  const db = getDb();
  const link = db
    .select({
      day: transactions.date,
      wholeCents: transactions.amountCents,
      amountCents: loanPayments.amountCents,
      appliedCents: loanPayments.appliedCents,
      after: loanPayments.afterBalance,
      direction: warrantyItems.loanDirection,
    })
    .from(loanPayments)
    .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
    .innerJoin(warrantyItems, eq(warrantyItems.id, loanPayments.itemId))
    .where(and(eq(loanPayments.itemId, itemId), eq(loanPayments.txnId, txnId)))
    .get();
  if (link === undefined) return 'Saved.';
  const facts = followedFacts(db, itemId);
  const newest = facts === null ? undefined : factsNow(facts, today)!.checks.at(-1)!.date;
  return loanSavedWords({
    direction: link.direction,
    isRepayment: isLoanRepayment(link.direction, link.wholeCents),
    amountCents: link.amountCents,
    appliedCents: link.appliedCents,
    owingCents: owingOn(db, itemId, today),
    insideBalanceOf: newest !== undefined && isInside({ date: link.day, after: link.after }, { date: newest }) ? dayLabel(newest, today) : null,
    day: dayLabel(link.day, today),
    isAhead: link.day > today,
  });
}

/** The payments on a loan that somebody typed in here: they go with it when it is deleted, if a person says so. */
export function typedPaymentsOn(itemId: number, viewer: Viewer): number[] {
  return itemLedger(itemId, viewer).rows.filter((row) => row.typed).map((row) => row.txnId);
}

/** Before a loan is deleted: gives the transactions named after it the bank's name back, and answers with which they were. */
export function releaseLoanNames(itemId: number, at: string): number[] {
  const db = getDb();
  const ids = db.select({ txnId: loanPayments.txnId }).from(loanPayments).where(eq(loanPayments.itemId, itemId)).all().map((row) => row.txnId);
  for (const txnId of ids) revertLoanDescription(db, txnId, at);
  return ids;
}

/**
 * The loan from its newest balance to a day, or null when there is no interest to work out, no balance
 * that old, or (v1.64.1) when the viewer cannot open the loan (getWarrantyItem).
 */
export function loanLedger(itemId: number, today: string, viewer: Viewer, options: { days?: boolean } = {}): Ledger | null {
  if (getWarrantyItem(itemId, viewer) === null) return null;
  const facts = ledgerFacts(getDb(), itemId, today);
  return facts === null ? null : safely(itemId, () => buildLedger(facts, options));
}

/**
 * v2.3.0. The whole of a loan, from its first balance to today: what its page and its spreadsheet
 * show, with or without interest. Null when no balance is followed, or the viewer cannot open it.
 * Its payments carry the transaction's id and never the bank's text.
 */
export function loanHistory(itemId: number, today: string, viewer: Viewer, options: { days?: boolean } = {}): LoanHistory | null {
  if (getWarrantyItem(itemId, viewer) === null) return null;
  const facts = followedFacts(getDb(), itemId);
  const input = facts === null ? null : factsNow(facts, today);
  return input === null ? null : safely(itemId, () => buildHistory(input, options));
}

/**
 * P2. Write down every period that has closed, for one loan. Safe to call at any time: the walk decides
 * what is missing, so a second call the same day writes nothing.
 */
export function postDueInterest(
  itemId: number,
  today: string,
  opts: { actorUserId?: number | null; at?: Date; collect?: PostedLoan[] } = {},
): { posted: StoredPosting[] } {
  const done = getDb().transaction((tx) => bringUpToDate(tx, itemId, opts.at ?? new Date(), { ...opts, today }));
  return { posted: done?.posted ?? [] };
}

/**
 * What one loan did in this call, as the single line N2 puts in the message: catching up three missed
 * months is one thing that happened, not three. Null when no interest was added.
 */
function postedLine(tx: LoanTx, itemId: number, done: RefreshedLoan): PostedLoan | null {
  const interestCents = done.posted.reduce((total, row) => total + row.interestCents, 0);
  if (interestCents === 0) return null;
  const item = tx.select({ name: warrantyItems.name, ownerUserId: warrantyItems.ownerUserId }).from(warrantyItems).where(eq(warrantyItems.id, itemId)).get()!;
  return { itemId, itemName: item.name, ownerUserId: item.ownerUserId, interestCents, balanceCents: done.balanceCents, periodEnd: done.posted.at(-1)!.periodEnd };
}

function announce(lines: PostedLoan[], at: Date): void {
  try {
    raiseInterestPosted({ posted: lines, at });
  } catch (error) {
    console.error('[loans] could not announce a posting', error);
  }
}

/**
 * P3. Every loan with a balance, in one sweep. The nightly job and the boot catch-up both call this, so
 * a machine that was switched off for a month posts the month it missed, a payment dated ahead counts
 * on its day, and what an older version stored wrong is put right without anybody touching the loan.
 */
export function postAllDueInterest(today: string, at: Date = new Date()): { items: number; posted: number; failed: number } {
  const ids = getDb().select({ id: warrantyItems.id }).from(warrantyItems).where(isNotNull(warrantyItems.currentBalanceCents)).all();
  let items = 0;
  let posted = 0;
  let failed = 0;
  // Collected, not sent one at a time: the sweep is one event, however many loans it touched.
  const lines: PostedLoan[] = [];
  for (const { id } of ids) {
    // PER ITEM: one loan that cannot be worked out must not stop the ones after it (review A4).
    try {
      const months = postDueInterest(id, today, { at, collect: lines }).posted.length;
      if (months > 0) items += 1;
      posted += months;
    } catch (error) {
      failed += 1;
      console.error('[loans] could not post due interest for item ' + id, error);
    }
  }
  if (lines.length > 0) announce(lines, at);
  return { items, posted, failed };
}

/**
 * A3. Takes a balance back. The row is kept and every read skips it, so the one before it governs
 * again. `only`: a loan's one balance stays, because there is nothing to count from without it (2.3.0:
 * taking it back left the loan at zero, "Paid off", with no way back).
 */
export function retractLoanAnchor(input: { anchorId: number; itemId: number; actorUserId: number | null; at?: Date }): 'done' | 'only' | 'gone' {
  const at = input.at ?? new Date();
  return getDb().transaction((tx) => {
    const live = tx
      .select({ id: loanAnchors.id })
      .from(loanAnchors)
      // v1.58.1: the balance must belong to the item the caller was cleared to act on.
      .where(and(eq(loanAnchors.itemId, input.itemId), isNull(loanAnchors.retractedAt)))
      .all();
    if (!live.some((row) => row.id === input.anchorId)) return 'gone';
    if (live.length === 1) return 'only';
    tx.update(loanAnchors).set({ retractedAt: nowIso(at) }).where(eq(loanAnchors.id, input.anchorId)).run();
    dateNewestBalance(tx, input.itemId);
    bringUpToDate(tx, input.itemId, at, { actorUserId: input.actorUserId });
    return 'done';
  });
}

/** Puts a balance back that was taken back, in place of any other for its day. False when it is not there to put back. */
export function restoreLoanAnchor(input: { anchorId: number; itemId: number; at?: Date }): boolean {
  const at = input.at ?? new Date();
  return getDb().transaction((tx) => {
    const row = tx
      .select({ day: loanAnchors.asOfDate })
      .from(loanAnchors)
      .where(and(eq(loanAnchors.id, input.anchorId), eq(loanAnchors.itemId, input.itemId), isNotNull(loanAnchors.retractedAt)))
      .get();
    if (row === undefined) return false;
    takeBackDay(tx, input.itemId, row.day, nowIso(at));
    tx.update(loanAnchors).set({ retractedAt: null }).where(eq(loanAnchors.id, input.anchorId)).run();
    dateNewestBalance(tx, input.itemId);
    bringUpToDate(tx, input.itemId, at);
    return true;
  });
}

/** Everything owed today, interest so far included, for telling a loan that was just cleared from one that already was. */
const owedNow = (itemId: number, at: Date): number | null => owingOn(getDb(), itemId, todayIso(at));

/**
 * N5. Announce a loan that has just reached zero. By everything owed, not by the balance alone: the
 * interest so far this month is owed too, and until 2.3.0 a loan was called paid off without it.
 */
function announceIfPaidOff(itemId: number, before: number | null, at: Date): void {
  try {
    if (before === null || before <= 0 || owedNow(itemId, at) !== 0) return;
    const item = getDb()
      .select({ name: warrantyItems.name, ownerUserId: warrantyItems.ownerUserId, direction: warrantyItems.loanDirection })
      .from(warrantyItems)
      .where(eq(warrantyItems.id, itemId))
      .get();
    if (item) raiseLoanPaidOff({ itemId, itemName: item.name, ownerUserId: item.ownerUserId, direction: item.direction, at });
  } catch (error) {
    console.error('[loans] could not announce a paid-off loan', error);
  }
}

interface Candidate {
  id: number;
  accountId: number;
  normalizedMerchant: string;
  amountCents: number;
  isTransfer: boolean;
  /** v1.12.1 (item BD / MON-7, ruling R2): the bill branch needs the transaction's OWN date. */
  date: string;
  /** v1.58.1: a self-scoped item owner's rule only matches rows attributed to that owner. */
  attributedUserId: number | null;
}

function candidates(tx: ReturnType<typeof getDb>, txnIds: number[]): Candidate[] {
  const out: Candidate[] = [];
  for (const chunk of chunkIds(txnIds)) {
    out.push(
      ...tx
        .select({
          id: transactions.id,
          accountId: transactions.accountId,
          normalizedMerchant: transactions.normalizedMerchant,
          amountCents: transactions.amountCents,
          isTransfer: transactions.isTransfer,
          date: transactions.date,
          attributedUserId: transactions.attributedUserId,
        })
        .from(transactions)
        .where(inArray(transactions.id, chunk))
        .orderBy(asc(transactions.id))
        .all(),
    );
  }
  // NEW-6 fix-round: each chunk is sorted internally, but the CALLER's id list is chunked by
  // position, not by value, so ids above ID_CHUNK were no longer globally ascending once
  // concatenated. Restoring it here keeps "first rule by id wins" (MUST-13.4) and
  // "first match by date" style guarantees stable regardless of list size.
  out.sort((a, b) => a.id - b.id);
  return out;
}

/**
 * How many payment links, of each kind, already name this transaction.
 *
 * v1.12.1 (item T / MON-2, ruling P4). The union behind alreadyLinked() below is the rule path's
 * exclusivity guard -- "a loan and a bill whose rules both match one merchant string cannot both
 * take the payment" (MUST-13.4, ruling B11). The MANUAL assign path never had it:
 * assignTransactionToLoan read transactions and warranty_items and nothing else, so a transaction
 * the matcher had already used to mark an installment paid could be hand-assigned to a loan and
 * decrement its balance by the same money -- $1,200 of payment recorded as $2,400 of debt
 * reduction, with the action returning a plain "Assigned." The DB cannot catch it either:
 * bill_installments_txn_uq and loan_payments_txn_item_uq are each unique within one table and
 * nothing spans the two.
 */
export function paymentLinksForTransaction(txnId: number): { loans: number; bills: number } {
  const db = getDb();
  const loans = db
    .select({ n: sql<number>`count(*)` })
    .from(loanPayments)
    .where(eq(loanPayments.txnId, txnId))
    .get();
  const bills = db
    .select({ n: sql<number>`count(*)` })
    .from(billInstallments)
    .where(eq(billInstallments.paidTxnId, txnId))
    .get();
  return { loans: Number(loans?.n ?? 0), bills: Number(bills?.n ?? 0) };
}

/**
 * MUST-13.4, across both kinds (ruling B11): the union of loan_payments.txn_id and
 * bill_installments.paid_txn_id over the same chunked id set. A loan and a bill whose rules
 * both match one merchant string cannot both take the payment, and that is only expressible if
 * both branches read ONE set.
 */
function alreadyLinked(tx: ReturnType<typeof getDb>, txnIds: number[]): Set<number> {
  const out = new Set<number>();
  for (const chunk of chunkIds(txnIds)) {
    for (const row of tx.select({ txnId: loanPayments.txnId }).from(loanPayments).where(inArray(loanPayments.txnId, chunk)).all()) {
      out.add(row.txnId);
    }
    for (const row of tx
      .select({ txnId: billInstallments.paidTxnId })
      .from(billInstallments)
      .where(inArray(billInstallments.paidTxnId, chunk))
      .all()) {
      if (row.txnId !== null) out.add(row.txnId);
    }
  }
  return out;
}

/**
 * The bill arm of the rule path (ruling C7, amended by v1.12.1 ruling R2). Marks ONE unpaid
 * installment on this item and records which transaction paid it.
 *
 * WHICH one changed in v1.12.1 (item BD / MON-7). It used to be, always, the earliest unpaid, and
 * that is defensible right up until somebody forgets to mark one: from then on every payment is
 * recorded against the previous period's installment and the whole schedule is permanently offset
 * by one, compounding silently -- the Coming-up card shows September still due after September was
 * paid, and the March row shows a payment that arrived three months late. So: the unpaid
 * installment whose due_date is NEAREST this transaction's own date wins, when that distance is
 * within INSTALLMENT_MATCH_WINDOW_DAYS; otherwise the earliest unpaid, exactly as before. Ties go
 * to the earlier due date, because the candidate list is ordered due_date ASC, id ASC and the
 * comparison below is strict -- so the choice is total and deterministic even for two parcels
 * falling due on one day.
 *
 * THE AMOUNT IS STILL NOT COMPARED, deliberately, and R2 restates it. A tax bill arrives with
 * penalties, discounts and rounding, and refusing to match on a few dollars' difference would leave
 * the household with an installment that is paid and a reminder that says it is not. The
 * transaction is recorded so the difference is VISIBLE on the detail page instead of being decided
 * here.
 *
 * SUPPRESSION (item BA / MON-3) is checked against the NEAREST row, not against a pre-filtered
 * candidate list -- and that distinction is the fix for MON-3's actual loop. An installment a
 * person has deliberately un-marked (`unlinked_at` set) is read here alongside every other unpaid
 * row so its distance can still be compared, but if IT turns out to be the nearest -- the row this
 * transaction's own date is evidence for -- the match is DECLINED entirely rather than substituted
 * with a worse guess. Falling back to some other, farther installment would repeat the very
 * "wrong period" failure item BD exists to prevent, just one suppression later: the person told us
 * this transaction does not pay the installment closest to it, and picking a different, less
 * plausible one instead is not a correction, it is a second wrong guess. (`unlinked_at` only
 * excludes a row from being MARKED here, in the UPDATE below -- it never excludes a row from being
 * READ, or the nearest-row comparison above would be blind to the one row that matters.) Only when
 * the WINDOW itself rules out every unpaid row (the plain earliest-unpaid fallback, unchanged from
 * v1.12.0) does suppression instead simply skip a suppressed row in favour of the next earliest
 * unsuppressed one -- there the code was never claiming this transaction's date as evidence for
 * any particular installment, suppressed or not.
 *
 * `AND paid_at IS NULL` in the UPDATE, plus bill_installments_txn_uq (ruling B12), are together the
 * idempotency guard -- the same pairing loan_payments uses. A re-run cannot double-mark, and one
 * transaction can never mark two installments.
 *
 * Neither current_balance_cents nor balance_updated_at is touched: a bill has no balance, and
 * MUST-11.8's human anchor stays a loan concept.
 */
function markMatchingUnpaid(
  tx: ReturnType<typeof getDb>,
  input: { txnId: number; itemId: number; txnDate: string; at: string },
): boolean {
  const unpaid = tx
    .select({ id: billInstallments.id, dueDate: billInstallments.dueDate, unlinkedAt: billInstallments.unlinkedAt })
    .from(billInstallments)
    .where(and(eq(billInstallments.itemId, input.itemId), isNull(billInstallments.paidAt)))
    .orderBy(asc(billInstallments.dueDate), asc(billInstallments.id))
    .all();
  // Nothing scheduled, or all paid: no link and no error. The transaction is a normal
  // transaction, the household sees it on /transactions, and nothing is fabricated.
  if (unpaid.length === 0) return false;

  let nearest = unpaid[0]!;
  let best = Math.abs(daysBetweenIso(nearest.dueDate, input.txnDate));
  for (const row of unpaid.slice(1)) {
    const distance = Math.abs(daysBetweenIso(row.dueDate, input.txnDate));
    // Strictly less than: a tie leaves the earlier due date in place.
    if (distance < best) {
      best = distance;
      nearest = row;
    }
  }

  let target: typeof nearest;
  if (best <= INSTALLMENT_MATCH_WINDOW_DAYS) {
    // The nearest row IS this transaction's date acting as evidence. A suppressed nearest row
    // means a person has already looked at exactly this pairing and said no; see the docblock.
    if (nearest.unlinkedAt !== null) return false;
    target = nearest;
  } else {
    // Nothing is close enough to BE evidence either way: the v1.12.0 fallback, minus any row a
    // person has deliberately suppressed.
    const fallback = unpaid.find((row) => row.unlinkedAt === null);
    if (fallback === undefined) return false;
    target = fallback;
  }

  const result = tx
    .update(billInstallments)
    .set({ paidAt: input.at, paidTxnId: input.txnId })
    .where(and(eq(billInstallments.id, target.id), isNull(billInstallments.paidAt)))
    .run();
  return result.changes > 0;
}

/**
 * Link a transaction the bank already sent to one of a bill's installments.
 *
 * WHY IT EXISTS (reported 2026-09-13): there was no way to assign a transaction to a
 * bill or a contract; Record payment from the bill menu created a payment, when the need was only
 * to assign an existing transaction as the payment, not to create a record by hand. A loan has had
 * assignTransactionToLoan on the row menu since v1.7.0; a bill had only the rule matcher (text,
 * automatic) and Record payment (which WRITES a transaction). Neither is "this line on my
 * statement is that bill's payment".
 *
 * It is the manual sibling of markMatchingUnpaid above, and differs from it in exactly the way
 * assignTransactionToLoan differs from the rule path (MUST-11.16): a person is naming this pairing,
 * so it is allowed to do what an automatic guess may not.
 *   - `installmentId` names the row outright; without it the nearest unpaid due date is chosen, the
 *     same rule (and the same tie-break: ties leave the earlier due date in place) the matcher uses.
 *   - A suppression (`unlinked_at`) stops the RULE path because it is a person's earlier "no" to
 *     exactly this pairing. A person naming the row now is a newer decision by the same authority,
 *     so it is honoured and the suppression is cleared rather than left to refuse the next match.
 *   - No date window. The matcher has one because it is guessing; this is not.
 *
 * Never invents an installment, and never writes a transaction: a bill with nothing unpaid is
 * refused with a reason, because the alternative is fabricating a schedule row nobody scheduled.
 */
export function assignTransactionToBill(input: {
  txnId: number;
  itemId: number;
  installmentId?: number;
  at?: Date;
}): { linked: boolean; installmentId?: number; reason?: string } {
  const stamp = nowIso(input.at ?? new Date());
  return getDb().transaction((tx) => {
    const txn = tx
      .select({ date: transactions.date })
      .from(transactions)
      .where(eq(transactions.id, input.txnId))
      .get();
    if (txn === undefined) return { linked: false, reason: 'That transaction no longer exists.' };

    // The same LEFT-join-then-normalise kindOfItem does (installments.ts): kind lives on the TYPE,
    // and an untyped item is a warranty, which is equally not a bill.
    const item = tx
      .select({ name: warrantyItems.name, kind: warrantyItemTypes.kind })
      .from(warrantyItems)
      .leftJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
      .where(eq(warrantyItems.id, input.itemId))
      .get();
    if (item === undefined) return { linked: false, reason: 'That item no longer exists.' };
    if (item.kind !== 'bill') {
      return { linked: false, reason: `${item.name} has no installments to pay. Only a bill does.` };
    }
    const partOf = loanOfAPart(tx, input.txnId);
    if (partOf !== null) return { linked: false, reason: countsInPartError(partOf) };

    if (input.installmentId !== undefined) {
      const named = tx
        .select({ id: billInstallments.id, paidAt: billInstallments.paidAt, paidTxnId: billInstallments.paidTxnId })
        .from(billInstallments)
        .where(and(eq(billInstallments.id, input.installmentId), eq(billInstallments.itemId, input.itemId)))
        .get();
      if (named === undefined) return { linked: false, reason: 'That installment is not on this bill.' };
      if (named.paidAt !== null && named.paidTxnId !== input.txnId) {
        return { linked: false, reason: 'That installment is already marked paid. Un-mark it first.' };
      }
      return writeLink(tx, named.id, input.txnId, stamp);
    }

    const unpaid = tx
      .select({ id: billInstallments.id, dueDate: billInstallments.dueDate })
      .from(billInstallments)
      .where(and(eq(billInstallments.itemId, input.itemId), isNull(billInstallments.paidAt)))
      .orderBy(asc(billInstallments.dueDate), asc(billInstallments.id))
      .all();
    if (unpaid.length === 0) {
      return { linked: false, reason: `${item.name} has no unpaid installments. Add one on its own page first.` };
    }

    let nearest = unpaid[0]!;
    let best = Math.abs(daysBetweenIso(nearest.dueDate, txn.date));
    for (const row of unpaid.slice(1)) {
      const distance = Math.abs(daysBetweenIso(row.dueDate, txn.date));
      // Strictly less than, so a tie leaves the earlier due date in place -- markMatchingUnpaid's
      // own rule, quoted here rather than re-decided.
      if (distance < best) {
        best = distance;
        nearest = row;
      }
    }
    return writeLink(tx, nearest.id, input.txnId, stamp);
  });
}

/** The one write both branches above end at: paid, by this transaction, suppression cleared. */
function writeLink(
  tx: ReturnType<typeof getDb>,
  installmentId: number,
  txnId: number,
  stamp: string,
): { linked: boolean; installmentId?: number; reason?: string } {
  const result = tx
    .update(billInstallments)
    // unlinkedAt is cleared deliberately: a person has just said this pairing IS right, which
    // supersedes whatever earlier unlink set it (item BA / MON-3's suppression is about stopping a
    // RULE from re-marking, not about overruling the household).
    .set({ paidAt: stamp, paidTxnId: txnId, unlinkedAt: null })
    .where(eq(billInstallments.id, installmentId))
    .run();
  if (result.changes === 0) return { linked: false, reason: 'That installment could not be updated.' };
  return { linked: true, installmentId };
}

/**
 * MUST-13.3: the rule matcher, in one db.transaction.
 *
 * MUST-13.4 (one link per transaction, from the rule path): step 3's "already has any link"
 * check and step 4's "first rule by id wins" together guarantee the rule path creates at most
 * one link per transaction, EVER. Without it, two loans whose rules both match one merchant
 * string would each take the full payment off their balance and the household would appear
 * to have paid twice.
 *
 * MUST-13.5: this function NEVER throws into its caller. A loan-matching failure may not
 * break an import, a SimpleFIN sync, a manual entry or a category confirmation.
 *
 * F5 fix-round: the optional `report` out-param is how a caller learns the catch below fired,
 * without widening this function's own return type (still a plain `number`, unchanged for
 * the many call sites and tests that only care about the count). Only import/flow.ts and
 * simplefin/sync.ts pass one, to surface `loanMatchFailed` alongside `engineFailed`. The
 * other three call sites (createManualTransaction, confirmCategory) have nowhere spec'd for
 * that signal to go and don't need it.
 *
 * v1.12.0: this function matches BILLS too, which is why it is no longer called
 * applyLoanMatchers (ruling B10 -- there is no alias; a name that lies is worse than a rename).
 * The bill branch is inside the SAME db.transaction, the SAME dormancy bail and the SAME
 * try/catch, so MUST-13.5 (never throws into an import, a sync, a manual entry or a category
 * confirmation) holds for it unchanged.
 */
export function applyPaymentMatchers(txnIds: number[], at: Date = new Date(), report?: { failed: boolean }): number {
  if (txnIds.length === 0) return 0;
  try {
    const stamp = nowIso(at);
    // The loans this batch wrote a payment on, and what each owed before it.
    const paidFrom = new Map<number, number | null>();
    const count = getDb().transaction((tx) => {
      const rules = activeRules(tx);
      if (rules.length === 0) return 0; // the loans-side dormancy bail
      const linked = alreadyLinked(tx, txnIds);

      let created = 0;
      for (const txn of candidates(tx, txnIds)) {
        if (txn.isTransfer) continue;
        // F1 ruling: rules auto-link PAYMENTS only. A positive transaction (a disbursement or
        // an adjustment) is manual-assign only (assignTransactionToLoan, below). A rule
        // silently deciding that an unrelated deposit is a loan disbursement would be a much
        // worse mistake than a household having to link one by hand.
        if (txn.amountCents >= 0) continue;
        if (linked.has(txn.id)) continue;

        const match = rules.find(
          (rule) =>
            txn.normalizedMerchant.includes(rule.merchantContains) &&
            (rule.accountId === null || rule.accountId === txn.accountId) &&
            amountPlausibleFor(rule, txn.amountCents) &&
            // A self-scoped owner's rule: the owner's row, with no split part set to anyone else.
            (rule.ownerScopeId === null ||
              (rule.ownerScopeId === txn.attributedUserId && soleOwnedBy(tx, txn.id, rule.ownerScopeId))),
        );
        if (match === undefined) continue;

        if (match.kind === 'bill') {
          if (!markMatchingUnpaid(tx, { txnId: txn.id, itemId: match.itemId, txnDate: txn.date, at: stamp })) continue;
          linked.add(txn.id);
          created += 1;
          continue;
        }

        if (!paidFrom.has(match.itemId)) paidFrom.set(match.itemId, owingOn(tx, match.itemId, todayIso(at)));
        if (!linkRow(tx, { txnId: txn.id, itemId: match.itemId, amountCents: txn.amountCents, source: 'rule', at: stamp })) continue;
        linked.add(txn.id);
        created += 1;
      }

      // Once per loan, after every row is in (review C10): the walk reads all of them anyway.
      for (const itemId of paidFrom.keys()) bringUpToDate(tx, itemId, at);
      return created;
    });
    settleLoans([...paidFrom].map(([itemId, cents]) => ({ itemId, paidFrom: cents })), at);
    return count;
  } catch (error) {
    console.error('[loans] matcher failed', error);
    if (report) report.failed = true;
    return 0;
  }
}

/** Money that went out since a day, on no loan and paying no bill, and not what the loan itself is for. Oldest first. */
function looseRows(
  tx: LoanTx,
  loan: { startedBy: number | null; direction: LoanDirection; ownerScopeId: number | null },
  since: string,
  match: SQL,
): { id: number; day: string; merchant: string; amountCents: number }[] {
  return tx
    .select({ id: transactions.id, day: transactions.date, merchant: transactions.normalizedMerchant, amountCents: transactions.amountCents })
    .from(transactions)
    .where(
      and(
        gte(transactions.date, since),
        eq(transactions.isTransfer, false),
        lt(transactions.amountCents, 0),
        match,
        loan.ownerScopeId === null ? undefined : soleOwnerClause(loan.ownerScopeId),
        sql`not exists (select 1 from ${loanPayments} lp where lp.txn_id = ${transactions.id})`,
        sql`not exists (select 1 from ${billInstallments} bi where bi.paid_txn_id = ${transactions.id})`,
      ),
    )
    .orderBy(asc(transactions.date), asc(transactions.id))
    .all()
    .filter((row) => !startedTheDebt(loan, row.id, row.amountCents));
}

/** The day of the newest balance somebody gave a loan. */
function newestBalanceDay(tx: LoanTx, itemId: number): string | null {
  return (
    tx
      .select({ day: sql<string | null>`max(${loanAnchors.asOfDate})` })
      .from(loanAnchors)
      .where(and(eq(loanAnchors.itemId, itemId), isNull(loanAnchors.retractedAt)))
      .get()?.day ?? null
  );
}

export interface LookedBack {
  linked: number;
  /** What the ones since the newest balance took off. */
  appliedCents: number;
  /** How many the newest balance has in it already. */
  inBalance: number;
  /** Every one it linked, for Undo. */
  txnIds: number[];
}

/**
 * MUST-13.9 / MUST-13.10: the opt-in historical pass. Scans transactions with
 * date >= addDaysIso(today, -LOAN_BACKFILL_DAYS) (served by transactions_date_idx), applies
 * the same matching and clamping rules, and stops after LOAN_BACKFILL_MAX links. One
 * transaction, and it reports both the count and the total applied so a mistake is visible
 * immediately rather than discovered a month later.
 *
 * v2.3.0: "the same rules" is true now. Until then this pass read neither the amount band nor the bills,
 * so it took a lender's fee for a payment, and counted one transaction on a bill and on the loan.
 */
export function backfillLoanRule(ruleId: number, opts: { days?: number; max?: number; at?: Date } = {}): LookedBack {
  const none: LookedBack = { linked: 0, appliedCents: 0, inBalance: 0, txnIds: [] };
  const at = opts.at ?? new Date();
  const since = addDaysIso(todayIso(at), -(opts.days ?? LOAN_BACKFILL_DAYS));
  const cap = opts.max ?? LOAN_BACKFILL_MAX;
  try {
    const stamp = nowIso(at);
    let paidFrom: MovedLoan | null = null;
    const result = getDb().transaction((tx) => {
      // v1.12.0: backfill stays loan-only (design doc, Component 5) -- a bill ruleId is simply
      // not found here, same "no link, no error" shape as every other dormant-rule case.
      const rule = activeRules(tx).find((candidate) => candidate.ruleId === ruleId && candidate.kind === 'loan');
      if (rule === undefined) return none;
      paidFrom = { itemId: rule.itemId, paidFrom: owingOn(tx, rule.itemId, todayIso(at)) };

      const contains = sql`instr(${transactions.normalizedMerchant}, ${rule.merchantContains}) > 0`;
      const rows = looseRows(tx, rule, since, rule.accountId === null ? contains : and(contains, eq(transactions.accountId, rule.accountId))!)
        .filter((row) => amountPlausibleFor(rule, row.amountCents))
        .slice(0, cap)
        .filter((row) => linkRow(tx, { txnId: row.id, itemId: rule.itemId, amountCents: row.amountCents, source: 'rule', at: stamp }));
      if (rows.length === 0) return none;

      // C10: what is reported is what the FINISHED backfill took off, in true date order.
      const applied = bringUpToDate(tx, rule.itemId, at)?.applied ?? new Map<number, number>();
      const balanceDay = newestBalanceDay(tx, rule.itemId);
      const later = rows.filter((row) => balanceDay === null || row.day > balanceDay);
      return {
        linked: rows.length,
        appliedCents: later.reduce((total, row) => total + (applied.get(row.id) ?? 0), 0),
        inBalance: rows.length - later.length,
        txnIds: rows.map((row) => row.id),
      };
    });
    if (paidFrom !== null && result.linked > 0) settleLoans([paidFrom], at);
    return result;
  } catch (error) {
    console.error('[loans] backfill failed', error);
    return none;
  }
}

/** Takes a name back with the payments it linked, all at once. A payment a person put on the loan stays. False when the name is gone. */
export function undoLoanRule(input: { ruleId: number; itemId: number; txnIds: readonly number[]; at?: Date }): boolean {
  const at = input.at ?? new Date();
  return getDb().transaction((tx) => {
    const gone = tx.delete(loanMatcherRules).where(and(eq(loanMatcherRules.id, input.ruleId), eq(loanMatcherRules.itemId, input.itemId))).run();
    if (gone.changes === 0) return false;
    const ids = chunkIds([...input.txnIds]).flatMap((chunk) =>
      tx
        .select({ txnId: loanPayments.txnId })
        .from(loanPayments)
        .where(and(eq(loanPayments.itemId, input.itemId), eq(loanPayments.source, 'rule'), inArray(loanPayments.txnId, chunk)))
        .all()
        .map((row) => row.txnId),
    );
    if (ids.length > 0) takeOff(tx, input.itemId, ids, at);
    return true;
  });
}

export interface UncountedPayments {
  /** The name they are under, as a saved name would have it. */
  merchantContains: string;
  count: number;
  amountCents: number;
}

/**
 * v2.3.0. Payments of a debt that sit in the accounts and are not on it: a loan set up with a regular
 * payment grew every month until somebody linked them, and nothing on its page said why.
 *
 * Exactly the regular payment, to one name, at least twice in the last year: one purchase of $50 is no sign
 * of a $50 payment. Only the ones since the newest balance are counted, being the ones it does not have.
 * Null once a name finds them.
 */
export function uncountedPayments(itemId: number, today: string): UncountedPayments | null {
  const db = getDb();
  const loan = db
    .select({
      direction: warrantyItems.loanDirection,
      paymentCents: warrantyItems.billingAmountCents,
      startedBy: warrantyItems.transactionId,
      ownerScopeId: itemOwnerScopeSql,
    })
    .from(warrantyItems)
    .innerJoin(users, eq(users.id, warrantyItems.ownerUserId))
    .where(eq(warrantyItems.id, itemId))
    .get();
  const balanceDay = newestBalanceDay(db, itemId);
  if (loan === undefined || balanceDay === null || !lenderKeepsFigures(loan.direction)) return null;
  const paymentCents = loan.paymentCents ?? 0;
  if (paymentCents <= 0 || listLoanRules(itemId).length > 0) return null;

  const byName = new Map<string, { seen: number; count: number }>();
  for (const row of looseRows(db, loan, addDaysIso(today, -LOAN_BACKFILL_DAYS), eq(transactions.amountCents, -paymentCents))) {
    const one = byName.get(row.merchant) ?? { seen: 0, count: 0 };
    byName.set(row.merchant, { seen: one.seen + 1, count: one.count + (row.day > balanceDay && row.day <= today ? 1 : 0) });
  }
  const best = [...byName]
    .filter(([merchant, { seen, count }]) => seen >= 2 && count > 0 && merchant.length >= 3)
    .sort(([, a], [, b]) => b.count - a.count || b.seen - a.seen)[0];
  return best === undefined ? null : { merchantContains: best[0], count: best[1].count, amountCents: paymentCents };
}

/** The purchase that started a debt is what the loan is for, not a payment on it. */
function startedTheDebt(loan: { startedBy: number | null; direction: LoanDirection }, txnId: number, amountCents: number): boolean {
  return loan.startedBy === txnId && isLoanRepayment(loan.direction, amountCents);
}

/**
 * Item 13 (v1.21.0): a transaction a person put on a loan is named for it, with a `display_source` of
 * its own ('loan'). Which writer of display_description outranks which is DISPLAY_SOURCE_PRECEDENCE
 * (src/lib/display-source.ts, ruling R24): this may write over a rename and over itself, never over a
 * name a person typed. The purchase that started a debt keeps the store's name (v2.3.0).
 *
 * Still a narrow, argued exception to MUST-13.2's transactions-table boundary: see the top of this file.
 */
function applyLoanDescription(tx: LoanTx, txnId: number, itemId: number, at: string): boolean {
  const row = tx
    .select({ displaySource: transactions.displaySource, amountCents: transactions.amountCents })
    .from(transactions)
    .where(eq(transactions.id, txnId))
    .get();
  const loan = tx
    .select({ name: warrantyItems.name, direction: warrantyItems.loanDirection, startedBy: warrantyItems.transactionId })
    .from(warrantyItems)
    .where(eq(warrantyItems.id, itemId))
    .get();
  if (row === undefined || loan === undefined || !displaySourceMayWrite('loan', row.displaySource)) return false;
  if (startedTheDebt(loan, txnId, row.amountCents)) return false;
  tx.update(transactions)
    .set({ displayDescription: loanTransactionName(loan.direction, loan.name, row.amountCents), displaySource: 'loan', updatedAt: at })
    .where(eq(transactions.id, txnId))
    .run();
  return true;
}

/**
 * Item 13 (v1.21.0): unlinking gives the name back, exactly as deleting a rename rule does. Only a row
 * THIS file named is touched. applyRenameRules for the row is the action's to call, so this file never
 * reaches into the categorization engine (MUST-13.2 boundary, top of this file).
 */
function revertLoanDescription(tx: LoanTx, txnId: number, at: string): void {
  const row = tx.select({ displaySource: transactions.displaySource }).from(transactions).where(eq(transactions.id, txnId)).get();
  if (row === undefined || row.displaySource !== 'loan') return;
  tx.update(transactions).set({ displayDescription: null, displaySource: null, updatedAt: at }).where(eq(transactions.id, txnId)).run();
}

/**
 * v1.31.0 finding B-1: this file's own name for a row that still has a link a person made, for the one
 * caller that can take it away, the clear branch of setTransactionDisplayName
 * (src/lib/categorize/engine.ts). The step below 'manual' is 'loan', not 'rename', so clearing a typed
 * name has to come back here first.
 *
 * ONLY A `source = 'manual'` LINK: the rule and backfill paths link without naming, so restoring from
 * one of theirs would invent a name the row never carried. v2.1.0: a transaction on a loan by a part of
 * it never carries a loan's name either.
 *
 * Returns whether a name was written, so a caller can say which source now owns the row.
 */
export function restoreLoanDescription(txnId: number, at?: Date): boolean {
  return getDb().transaction((tx) => {
    if (loanOfAPart(tx, txnId) !== null) return false;
    const link = tx
      .select({ itemId: loanPayments.itemId })
      .from(loanPayments)
      .where(and(eq(loanPayments.txnId, txnId), eq(loanPayments.source, 'manual')))
      .orderBy(desc(loanPayments.id))
      .limit(1)
      .get();
    return link !== undefined && applyLoanDescription(tx, txnId, link.itemId, nowIso(at));
  });
}

/**
 * REVIEW D2/D3/D4/D10. Can this viewer act on this pairing?
 *
 * The gate lives HERE and not in each action, because an action that forgets is exactly the defect the
 * review found three times. Both halves are checked: the transaction, whose amount is a private figure,
 * and the loan, whose balance is a more private one. Out of scope reads as absent, which is
 * getTransaction's own documented convention.
 *
 * Background machinery (the rule matcher, the import sweep, the scheduler) passes HOUSEHOLD_VIEWER,
 * which ownerScope resolves to no restriction: there is no person behind those calls.
 */
function visibleToViewer(txnId: number, itemId: number, viewer: Viewer): { txn: boolean; item: boolean } {
  return { txn: getTransaction(txnId, viewer) !== null, item: getWarrantyItem(itemId, viewer) !== null };
}

/** Its other loan belongs to somebody the viewer cannot see into, so it is not theirs to take the payment from. */
export const ON_ANOTHER_LOAN_ERROR = 'That transaction already pays a loan that is not yours to change.';

export interface AssignedToLoan {
  linked: boolean;
  /** What it did to the loan on the day it was made: less than its size when less was owed. */
  appliedCents: number;
  /** The day of the newest balance when the payment is part of it already, so that what is owed stays the same. */
  insideBalanceOf: string | null;
}

/**
 * MUST-13.11: puts a whole transaction on a loan, for a person. Either sign: money lent or borrowed is
 * as real as a payment, and (ruling P8) this is the only way in for money coming back on a loan the
 * household made, because the rules only ever match money going out.
 *
 * v2.3.0. A transaction on another loan MOVES here. Until then it was put on both, each took all of it
 * (MUST-11.16 meant a combined payment), and choosing the right loan after the wrong one counted the
 * money twice. Two loans share a transaction through its parts (src/lib/splits.ts), which add up.
 *
 * `afterBalance`: it came after the balance given for the same day. Unsaid, a payment on that day is in
 * the balance already.
 */
export function assignTransactionToLoan(input: { txnId: number; itemId: number; viewer: Viewer; at?: Date; afterBalance?: boolean }): AssignedToLoan {
  const visible = visibleToViewer(input.txnId, input.itemId, input.viewer);
  // The same two sentences the checks inside the transaction below already use.
  if (!visible.txn) throw new Error('That transaction no longer exists.');
  if (!visible.item) throw new Error('That loan no longer exists.');

  const at = input.at ?? new Date();
  const before = owedNow(input.itemId, at);
  const outcome = getDb().transaction((tx): AssignedToLoan => {
    const txn = tx.select({ amountCents: transactions.amountCents, date: transactions.date }).from(transactions).where(eq(transactions.id, input.txnId)).get();
    if (!txn) throw new Error('That transaction no longer exists.');
    // v1.12.1 (item T / MON-2, ruling P4). The rule path refuses the same thing: one payment, one purpose.
    if (paymentLinksForTransaction(input.txnId).bills > 0) {
      throw new Error('That transaction already pays a bill installment. Unmark that installment first.');
    }
    // v2.1.0. In full or by its parts, never both: the same money would be on the loan twice.
    const partOf = loanOfAPart(tx, input.txnId);
    if (partOf !== null) throw new Error(countsInPartError(partOf));
    if (txn.amountCents === 0) throw new Error('A zero-amount transaction cannot be a loan payment.');

    const loans = tx.select({ itemId: loanPayments.itemId }).from(loanPayments).where(eq(loanPayments.txnId, input.txnId)).all();
    if (loans.some((row) => row.itemId === input.itemId)) return { linked: false, appliedCents: 0, insideBalanceOf: null };
    for (const { itemId } of loans) {
      if (getWarrantyItem(itemId, input.viewer) === null) throw new Error(ON_ANOTHER_LOAN_ERROR);
      takeOff(tx, itemId, [input.txnId], at);
    }

    moveOpening(tx, input.itemId, input.txnId, txn.amountCents);
    linkRow(tx, { txnId: input.txnId, itemId: input.itemId, amountCents: txn.amountCents, source: 'manual', at: nowIso(at), afterBalance: input.afterBalance });
    const done = bringUpToDate(tx, input.itemId, at);
    // Item 13: the name says what the row IS, whether or not it moved the balance.
    applyLoanDescription(tx, input.txnId, input.itemId, nowIso(at));
    const counted = done !== null && isInside({ date: txn.date, after: input.afterBalance ?? false }, { date: done.countedFrom }) ? done.countedFrom : null;
    return { linked: true, appliedCents: done?.applied.get(input.txnId) ?? 0, insideBalanceOf: counted };
  });
  if (outcome.linked) announceIfPaidOff(input.itemId, before, at);
  return outcome;
}

/** Whether a payment came before or after the balance given for the same day. False when it is not on this loan. */
export function setAfterBalance(input: { itemId: number; txnId: number; after: boolean; viewer: Viewer; at?: Date }): boolean {
  const visible = visibleToViewer(input.txnId, input.itemId, input.viewer);
  if (!visible.txn || !visible.item) return false;
  const at = input.at ?? new Date();
  const before = owedNow(input.itemId, at);
  const found = getDb().transaction((tx) => {
    const changed = tx
      .update(loanPayments)
      .set({ afterBalance: input.after })
      .where(and(eq(loanPayments.itemId, input.itemId), eq(loanPayments.txnId, input.txnId)))
      .run().changes;
    if (changed > 0) bringUpToDate(tx, input.itemId, at);
    return changed > 0;
  });
  if (found) announceIfPaidOff(input.itemId, before, at);
  return found;
}

/**
 * What a loan started from a purchase opens at. Something bought on credit: its price, on its day, so
 * the purchase is inside the balance. Money lent or borrowed: nothing, with the money as its first line.
 */
function openingOf(direction: LoanDirection, amountCents: number): number {
  return isLoanRepayment(direction, amountCents) ? Math.abs(amountCents) : 0;
}

/**
 * The opening figure of a loan started from a purchase is not a balance anybody gave: the app worked it
 * out for that one purchase. With the purchase off the loan (`amountCents` null) and nothing else on it,
 * nothing is owed; with it back on, the figure is back. A second payment, any other balance or a month
 * of interest, and the price stands.
 */
function moveOpening(tx: LoanTx, itemId: number, txnId: number, amountCents: number | null): void {
  const loan = tx
    .select({ startedBy: warrantyItems.transactionId, direction: warrantyItems.loanDirection, day: transactions.date, amountCents: transactions.amountCents })
    .from(warrantyItems)
    .innerJoin(transactions, eq(transactions.id, warrantyItems.transactionId))
    .where(eq(warrantyItems.id, itemId))
    .get();
  if (loan === undefined || loan.startedBy !== txnId) return;
  const [anchor, ...others] = tx.select().from(loanAnchors).where(eq(loanAnchors.itemId, itemId)).limit(2).all();
  if (anchor === undefined || others.length > 0 || anchor.source !== 'first-entry' || anchor.retractedAt !== null) return;
  const otherPayment = and(eq(loanPayments.itemId, itemId), ne(loanPayments.txnId, txnId));
  const stands =
    tx.select({ id: loanPayments.id }).from(loanPayments).where(otherPayment).get() !== undefined ||
    tx.select({ id: loanPostings.id }).from(loanPostings).where(eq(loanPostings.itemId, itemId)).get() !== undefined;
  const here = openingOf(loan.direction, amountCents ?? 0);
  // Until 2.3.0 such a debt opened a day early at twice the price, with the purchase as a payment on it.
  const isDoubled = anchor.asOfDate < loan.day;
  if (stands && !isDoubled) return;
  const balanceCents = (stands ? openingOf(loan.direction, loan.amountCents) : here) + (isDoubled ? here : 0);
  if (anchor.balanceCents !== balanceCents) tx.update(loanAnchors).set({ balanceCents }).where(eq(loanAnchors.id, anchor.id)).run();
}

export interface NewLoanFromTransaction {
  txnId: number;
  name: string;
  direction: LoanDirection;
  at?: Date;
}

export interface NewLoanResult {
  itemId: number;
  name: string;
  direction: LoanDirection;
  /** Unsigned, exactly as assignTransactionToLoan reports it. */
  appliedCents: number;
  /** The balance after the assign: |txn.amountCents| in every accepted case (ruling A3). */
  balanceAfterCents: number;
}

/** Ruling A6: the first `kind: 'loan'` type in listItemTypes()'s own order (name collate
 *  nocase) -- the exact order the New item form's dropdown renders. No second `order by`. */
function firstLoanTypeId(): number | null {
  return listItemTypes().find((type) => type.kind === 'loan')?.id ?? null;
}

/**
 * Review round (rulings A5, A6 fallback). createItemType('Loan', 'loan') throws outright when
 * some OTHER kind already owns that exact name (a subscription a person happened to name
 * "Loan", say) -- and since this only ever runs inside createLoanFromTransaction's own db
 * transaction, that throw used to roll the whole create back on nothing but the raw name-clash
 * message. "Loan (2)" through "Loan (5)" are tried before giving up; ItemTypeError is the only
 * failure retried (a validation error, e.g. a name schema rejection, is never this function's
 * to swallow and re-throw as something else).
 */
function createLoanItemType(): ItemType {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const name = attempt === 1 ? 'Loan' : `Loan (${attempt})`;
    try {
      return createItemType(name, 'loan');
    } catch (error) {
      if (!(error instanceof ItemTypeError)) throw error;
      if (attempt === 5) throw new Error(LOAN_TYPE_UNAVAILABLE_ERROR);
    }
  }
  throw new Error(LOAN_TYPE_UNAVAILABLE_ERROR);
}

/**
 * Addendum A. Creates a loan item and assigns `txnId` as its first entry, in ONE db transaction
 * (ruling A4). Throws -- never returns an error shape -- so the action's existing catch surfaces
 * every refusal the same way assignToLoanAction already surfaces assignTransactionToLoan's.
 *
 * `viewer` is REQUIRED (ruling A12) and is the only source of the new item's owner_user_id
 * (ruling A10): a self viewer's own id, otherwise the transaction's attributed_user_id falling
 * back to the viewer's own.
 */
export function createLoanFromTransaction(input: NewLoanFromTransaction, viewer: Viewer): NewLoanResult {
  const at = input.at ?? new Date();
  const stamp = nowIso(at);
  const name = input.name.trim();
  if (name.length === 0) throw new Error('Give the loan a name.');

  const txn = getTransaction(input.txnId, viewer);
  if (txn === null) throw new Error('That transaction no longer exists.');
  // Ruling A10: a self viewer's loan is theirs, full stop; a household viewer's follows the row's
  // attribution and falls back to their own id. canActOnOwner then refuses a member acting on
  // somebody else's row, exactly as warranties/actions.ts does.
  const ownerUserId = ownerScope(viewer) === null ? (txn.attributedUserId ?? viewer.id) : viewer.id;
  if (!canActOnOwner(ownerUserId, viewer)) throw new Error(NOT_YOURS_ERROR);

  // Ruling A2 + P4: for a non-'owed' loan, "the first entry is a repayment" and "the money came
  // IN" are the same statement -- said once, through the helper that owns the flip, so the other
  // direction's value is never spelled out in this file.
  if (input.direction !== 'owed' && isLoanRepayment(input.direction, txn.amountCents)) {
    throw new Error(LOAN_LENT_FIRST_ENTRY_ERROR);
  }
  // Ruling A7: the double-submit guard.
  if (paymentLinksForTransaction(input.txnId).loans > 0) throw new Error(LOAN_ALREADY_LINKED_ERROR);

  const openingCents = openingOf(input.direction, txn.amountCents);

  return getDb().transaction((tx): NewLoanResult => {
    const typeId = firstLoanTypeId() ?? createLoanItemType().id; // rulings A5, A6
    const itemId = createWarrantyItem(
      {
        name,
        vendor: null,
        model: null,
        serial: null,
        purchaseDate: txn.date,
        warrantyMonths: null,
        isLifetime: false,
        priceCents: null,
        ownerUserId,
        transactionId: input.txnId,
        typeId,
        notes: null,
        currentBalanceCents: openingCents,
        balanceUpdatedAt: stamp, // MUST-11.7: both, or neither
        // Money that moved is counted from the day before, so that it is the first line. A purchase is the balance itself.
        balanceAsOfDate: openingCents === 0 ? addDaysIso(txn.date, -1) : txn.date,
        balanceAnchorSource: 'first-entry',
        loanDirection: input.direction,
      } satisfies WarrantyInput,
      [],
      stamp,
    );
    // Made just above for this same person, whom the checks at the top already cleared.
    const { appliedCents } = assignTransactionToLoan({ txnId: input.txnId, itemId, viewer, at });
    const balanceAfterCents = tx.select({ cents: warrantyItems.currentBalanceCents }).from(warrantyItems).where(eq(warrantyItems.id, itemId)).get()?.cents ?? 0;
    return { itemId, name, direction: input.direction, appliedCents, balanceAfterCents };
  });
}

/** v2.1.0. The name of a loan some part of this transaction is on, or null when none is. */
function loanOfAPart(tx: ReturnType<typeof getDb>, txnId: number): string | null {
  return (
    tx
      .select({ name: warrantyItems.name })
      .from(transactionSplits)
      .innerJoin(warrantyItems, eq(warrantyItems.id, transactionSplits.loanItemId))
      .where(eq(transactionSplits.txnId, txnId))
      .orderBy(asc(transactionSplits.id))
      .get()?.name ?? null
  );
}

/** What a transaction pays on one loan: its size, unsigned, and who put it there. */
export interface PaymentOnLoan {
  itemId: number;
  amountCents: number;
  source: 'rule' | 'manual';
  /** Left as it is when it is not said. */
  afterBalance?: boolean;
}

/** A loan whose payments changed. `paidFrom` is what was owed before a payment, null when one only left it. */
export interface MovedLoan {
  itemId: number;
  paidFrom: number | null;
}

/**
 * v2.1.0. Makes these exactly the loans one transaction is on: a payment that is not in the list goes,
 * one of another size changes in place, a new one is added, and every loan that moved is walked once.
 * For its parts and for undo, which both know the whole answer. It writes no name on the transaction,
 * and word of a loan that is paid off is settleLoans', once everything is stored.
 */
export function setPaymentsOf(input: { txnId: number; payments: readonly PaymentOnLoan[]; at: string }): MovedLoan[] {
  const at = new Date(input.at);
  return getDb().transaction((tx) => {
    const txn = tx.select({ amountCents: transactions.amountCents }).from(transactions).where(eq(transactions.id, input.txnId)).get();
    if (txn === undefined) return [];
    const now = new Map(
      tx.select().from(loanPayments).where(eq(loanPayments.txnId, input.txnId)).all().map((row) => [row.itemId, row]),
    );
    const next = new Map(input.payments.map((payment) => [payment.itemId, payment]));
    const moved: MovedLoan[] = [];
    for (const itemId of new Set([...now.keys(), ...next.keys()])) {
      const had = now.get(itemId);
      const has = next.get(itemId);
      if (tx.select({ id: warrantyItems.id }).from(warrantyItems).where(eq(warrantyItems.id, itemId)).get() === undefined) throw new Error('That loan no longer exists.');
      if (had !== undefined && has !== undefined && had.amountCents === has.amountCents && had.afterBalance === (has.afterBalance ?? had.afterBalance)) {
        if (had.source !== has.source) tx.update(loanPayments).set({ source: has.source }).where(eq(loanPayments.id, had.id)).run();
        continue;
      }
      const paidFrom = has === undefined ? null : owingOn(tx, itemId, todayIso(at));
      if (had !== undefined) takeOff(tx, itemId, [input.txnId], at);
      if (has !== undefined) {
        const signedCents = Math.sign(txn.amountCents) * has.amountCents;
        moveOpening(tx, itemId, input.txnId, signedCents);
        linkRow(tx, { txnId: input.txnId, itemId, amountCents: has.amountCents, source: has.source, at: had?.createdAt ?? input.at, afterBalance: has.afterBalance ?? had?.afterBalance });
        bringUpToDate(tx, itemId, at);
      }
      moved.push({ itemId, paidFrom });
    }
    return moved;
  });
}

/**
 * v2.1.0. The loans a transaction is on once its parts have changed. One payment per loan, the sum
 * of the parts on it. With no part on a loan, the payments its parts used to make go (`was`) and a
 * link of the whole transaction stays: a purchase divided by category can be on a loan in full.
 */
export function syncLoanParts(input: { txnId: number; was: readonly number[]; at: string }): MovedLoan[] {
  const db = getDb();
  const sums = new Map<number, number>();
  for (const part of db
    .select({ itemId: transactionSplits.loanItemId, amountCents: transactionSplits.amountCents })
    .from(transactionSplits)
    .where(and(eq(transactionSplits.txnId, input.txnId), isNotNull(transactionSplits.loanItemId)))
    .all()) {
    if (part.itemId !== null) sums.set(part.itemId, (sums.get(part.itemId) ?? 0) + Math.abs(part.amountCents));
  }
  const payments: PaymentOnLoan[] =
    sums.size > 0
      ? [...sums].map(([itemId, amountCents]) => ({ itemId, amountCents, source: 'manual' }))
      : db
          .select({ itemId: loanPayments.itemId, amountCents: loanPayments.amountCents, source: loanPayments.source })
          .from(loanPayments)
          .where(eq(loanPayments.txnId, input.txnId))
          .all()
          .filter((row) => !input.was.includes(row.itemId));
  if (sums.size > 0) revertLoanDescription(db, input.txnId, input.at);
  return setPaymentsOf({ txnId: input.txnId, payments, at: input.at });
}

/** Once everything is stored: word of each of these loans that a payment has just paid off. */
export function settleLoans(moved: readonly MovedLoan[], at: Date): void {
  for (const { itemId, paidFrom } of moved) announceIfPaidOff(itemId, paidFrom, at);
}

/**
 * MUST-13.12: takes a transaction off a loan and walks the loan without it, in one transaction. The
 * name this file gave the row goes with the link (item 13), and when the transaction is on the loan by
 * its parts, those parts leave the loan too (releaseLoanParts), and the split goes when nothing else
 * divides it (v2.1.0).
 */
export function unassignTransactionFromLoan(input: { txnId: number; itemId: number; viewer: Viewer; at?: Date }): boolean {
  // Nothing a viewer cannot see is linked as far as they are concerned, so this reads exactly like
  // a pairing that was never linked, which is what the callers already say.
  const visible = visibleToViewer(input.txnId, input.itemId, input.viewer);
  if (!visible.txn || !visible.item) return false;

  const at = input.at ?? new Date();
  return getDb().transaction((tx) => {
    const link = and(eq(loanPayments.txnId, input.txnId), eq(loanPayments.itemId, input.itemId));
    if (tx.select({ id: loanPayments.id }).from(loanPayments).where(link).get() === undefined) return false;
    releaseLoanParts({ itemId: input.itemId, txnId: input.txnId, at: nowIso(at) });
    takeOff(tx, input.itemId, [input.txnId], at);
    revertLoanDescription(tx, input.txnId, nowIso(at));
    return true;
  });
}

/**
 * MUST-13.14: called INSIDE the caller's own transaction, BEFORE it deletes the transactions. The ON
 * DELETE CASCADE on loan_payments.txn_id would remove the rows anyway, but a cascade walks no loan.
 * Returns how many links went. No name is given back: every caller deletes the row itself next.
 *
 * getDb(), not a handle: better-sqlite3 is synchronous and one connection, so this joins whatever
 * transaction is open, as undoImport's untrain() hook already relies on.
 */
export function reverseLoanLinksForTransactions(txnIds: number[], at: Date = new Date()): number {
  const db = getDb();
  const byItem = new Map<number, number[]>();
  let reversed = 0;
  for (const chunk of chunkIds(txnIds)) {
    for (const row of db.select({ itemId: loanPayments.itemId, txnId: loanPayments.txnId }).from(loanPayments).where(inArray(loanPayments.txnId, chunk)).all()) {
      byItem.set(row.itemId, [...(byItem.get(row.itemId) ?? []), row.txnId]);
      reversed += 1;
    }
  }
  for (const [itemId, ids] of byItem) takeOff(db, itemId, ids, at);
  return reversed;
}

/**
 * Ruling B14: called INSIDE undoImport's existing transaction, BEFORE tx.delete(transactions).
 *
 * The ON DELETE SET NULL on paid_txn_id would drop the link anyway -- but a cascade cannot
 * restore paid_at, so without this an installment would be left marked paid by a transaction
 * that no longer exists. That is the same argument reverseLoanLinksForTransactions already makes
 * about balances, which is why the two are called from the same place, one after the other.
 *
 * Keyed on paid_txn_id IN (...), so it can NEVER touch a hand-marked row: a hand-marked row has
 * paid_txn_id NULL, and that is precisely what "a person marked this" means here (ruling B13).
 *
 * Returns the number of installments un-marked. Uses getDb() rather than a passed handle for the
 * reason the note below reverseLoanLinksForTransactions states -- do not change one without the
 * other.
 */
export function reverseInstallmentLinksForTransactions(txnIds: number[]): number {
  if (txnIds.length === 0) return 0;
  const db = getDb();
  let reversed = 0;
  for (const chunk of chunkIds(txnIds)) {
    reversed += db
      .update(billInstallments)
      .set({ paidAt: null, paidTxnId: null })
      .where(inArray(billInstallments.paidTxnId, chunk))
      .run().changes;
  }
  return reversed;
}

// ---------------------------------------------------------------- item ledger (detail page)

export interface ItemLedgerRow {
  txnId: number;
  date: string;
  merchant: string;
  accountName: string;
  /** What this payment is of the transaction, in the transaction's sign: all of it, or its parts on this loan. */
  amountCents: number;
  /** The whole transaction, which amountCents equals unless only part of it is on this loan. */
  wholeCents: number;
  appliedCents: number;
  source: 'rule' | 'manual' | 'installment';
  accountId: number;
  /**
   * Typed in here, all of it for this item, and this viewer's to change or delete. Never one with other
   * money in it, nor the purchase the item was made from, which its first balance hangs on.
   */
  typed: boolean;
  notes: string | null;
  /** On a loan: it came after the balance given for the same day. */
  afterBalance: boolean;
}

export interface ItemLedger {
  rows: ItemLedgerRow[];
  /** Signed, direction-aware for a loan; total paid for anything else. */
  totalAppliedCents: number;
}

/**
 * Item 6 (v1.16.0 plan). The detail page used to show a bare count ("Payments linked: 2") with
 * no way to see the links themselves, even though both source tables were already there and
 * already indexed for exactly this read: loan_payments_item_idx (itemId, id) and
 * bill_installments_item_idx (itemId, dueDate). No migration -- this reads what already exists.
 *
 * Two queries, not one SQL UNION: loan_payments always names a real link row for this item, while
 * a bill installment only belongs on the ledger once it is actually PAID (paid_txn_id set) --
 * folding that distinction into one statement would trade a plain WHERE on each side for a
 * harder-to-read CASE, for two queries that are each already indexed on itemId alone.
 *
 * Newest first, by the LINKED TRANSACTION's own date -- the one date that means the same thing
 * for both sources. loan_payments has no date of its own (only created_at, when the link was
 * recorded, which can lag the transaction during a backfill); a bill installment's due_date is
 * when the money was SCHEDULED to move, not when it did. Ties (same date) break by txnId
 * descending, so the order is total even for two payments posted the same day.
 *
 * Ruling P4 still stands: this file spells no loan direction value directly. totalAppliedCents
 * recovers a loan's sign the same way unassignTransactionFromLoan and debtOverTime already do --
 * read the direction back off the linked transaction's own IMMUTABLE amount, via isLoanRepayment, never off
 * applied_cents itself (loan_payments.applied_cents is stored UNSIGNED in both directions; see
 * link()'s docblock far above). A bill installment carries no direction of its own -- there is no
 * balance for it to move -- so its appliedCents always adds in unsigned, "total paid".
 *
 * v1.64.1: `viewer` decides what a row says about the transaction behind it. For a self viewer, a
 * payment on a transaction that is not theirs (a household loan rule can link one to their loan)
 * reads `Payment` with no account name -- the date and the amounts stay, because it is their loan.
 */
export const OTHER_PAYMENT_LABEL = 'Payment';

const TYPED_COLUMNS = {
  accountId: transactions.accountId,
  origin: transactions.origin,
  importId: transactions.importId,
  notes: transactions.notes,
};

export function itemLedger(itemId: number, viewer: Viewer): ItemLedger {
  const db = getDb();
  const item = db
    .select({ kind: warrantyItemTypes.kind, direction: warrantyItems.loanDirection, startedBy: warrantyItems.transactionId })
    .from(warrantyItems)
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(eq(warrantyItems.id, itemId))
    .get();
  // An untyped item (no type_id at all, or one whose type row is gone) has no `kind` to read --
  // it falls back to 'warranty', the same default every other reader in this codebase uses for
  // an untyped row, so a stray link on one still totals unsigned rather than throwing.
  const kind = item?.kind ?? 'warranty';
  const direction = item?.direction ?? 'owed';

  const loanRows = db
    .select({
      txnId: loanPayments.txnId,
      date: transactions.date,
      rawDescription: transactions.rawDescription,
      displayDescription: transactions.displayDescription,
      ownerId: transactions.attributedUserId,
      accountName: accounts.name,
      wholeCents: transactions.amountCents,
      paymentCents: loanPayments.amountCents,
      appliedCents: loanPayments.appliedCents,
      source: loanPayments.source,
      afterBalance: loanPayments.afterBalance,
      ...TYPED_COLUMNS,
    })
    .from(loanPayments)
    .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
    .innerJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(eq(loanPayments.itemId, itemId))
    .all();

  const installmentRows = db
    .select({
      txnId: billInstallments.paidTxnId,
      date: transactions.date,
      rawDescription: transactions.rawDescription,
      displayDescription: transactions.displayDescription,
      ownerId: transactions.attributedUserId,
      accountName: accounts.name,
      amountCents: transactions.amountCents,
      appliedCents: billInstallments.amountCents,
      ...TYPED_COLUMNS,
    })
    .from(billInstallments)
    .innerJoin(transactions, eq(transactions.id, billInstallments.paidTxnId))
    .innerJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(and(eq(billInstallments.itemId, itemId), isNotNull(billInstallments.paidTxnId)))
    .all();

  // A self viewer reads the transaction's own text and account only on a transaction of theirs.
  const own = ownerScope(viewer);
  const theirs = (row: { ownerId: number | null }) => own === null || row.ownerId === own;
  const merchantOf = (row: { ownerId: number | null; rawDescription: string; displayDescription: string | null }) =>
    theirs(row) ? displayNameOf(row) : OTHER_PAYMENT_LABEL;
  const accountOf = (row: { ownerId: number | null; accountName: string }) => (theirs(row) ? row.accountName : OTHER_ACCOUNT_LABEL);
  const typedBy = (row: { txnId: number | null; ownerId: number | null; accountId: number; origin: string; importId: number | null; notes: string | null }, isWhole: boolean) => ({
    accountId: row.accountId,
    typed: isWhole && row.txnId !== item?.startedBy && canActOnOwner(row.ownerId, viewer) && row.origin === 'manual' && row.importId === null,
    notes: theirs(row) ? row.notes : null,
  });

  const rows: ItemLedgerRow[] = [
    ...loanRows.map((row): ItemLedgerRow => ({
      txnId: row.txnId,
      date: row.date,
      merchant: merchantOf(row),
      accountName: accountOf(row),
      amountCents: Math.sign(row.wholeCents) * row.paymentCents,
      // How large somebody else's transaction was in all is not theirs to read, only what came to their loan.
      wholeCents: theirs(row) ? row.wholeCents : Math.sign(row.wholeCents) * row.paymentCents,
      appliedCents: row.appliedCents,
      source: row.source,
      afterBalance: row.afterBalance,
      ...typedBy(row, Math.abs(row.wholeCents) === row.paymentCents),
    })),
    ...installmentRows.map((row): ItemLedgerRow => ({
      // The isNotNull() filter above guarantees this is never actually null; the cast only
      // satisfies the column's own nullable type (bill_installments.paid_txn_id has no NOT
      // NULL, because most rows are unpaid), the same cast listInstallments() already makes
      // for the identical column.
      txnId: row.txnId as number,
      date: row.date,
      merchant: merchantOf(row),
      accountName: accountOf(row),
      amountCents: row.amountCents,
      wholeCents: row.amountCents,
      appliedCents: row.appliedCents,
      source: 'installment',
      afterBalance: false,
      ...typedBy(row, true),
    })),
  ];
  rows.sort((a, b) => (a.date === b.date ? b.txnId - a.txnId : a.date < b.date ? 1 : -1));

  const totalAppliedCents = rows.reduce((sum, row) => {
    // An installment row has no direction to recover -- a bill has no balance -- and neither
    // does any row on a non-loan item, so both add in unsigned ("total paid"). Only a loan
    // item's OWN loan_payments rows are re-signed into its own frame.
    if (row.source === 'installment' || kind !== 'loan') return sum + row.appliedCents;
    return sum + (isLoanRepayment(direction, row.amountCents) ? -row.appliedCents : row.appliedCents);
  }, 0);

  return { rows, totalAppliedCents };
}

/**
 * Item 6's row-menu Unlink action. A ledger row names exactly one (itemId, txnId) pair, and it
 * came from exactly one of the two source tables (an item is one kind or the other in practice),
 * so trying the loan path first and falling through to the installment path costs nothing on the
 * common case and reports false only when neither table names this pair at all -- which the
 * caller reads as "already gone" (another tab, or a concurrent unlink).
 *
 * The installment arm is NOT a call to unmarkInstallmentPaid (src/lib/warranty/installments.ts):
 * that module already imports paymentLinksForTransaction from THIS file, and importing it back
 * would make the two modules circularly depend on each other. It inlines the same update instead
 * -- paid_at and paid_txn_id cleared, unlinked_at stamped so a rule cannot silently re-mark the
 * exact row a person just unlinked (the same suppression ruling P1 protects, see
 * unmarkInstallmentPaid's own docblock). It is keyed on (itemId, txnId), not on the installment's
 * own id, because that is all a ledger row carries -- ItemLedgerRow deliberately has no
 * installment id to leak onto a page that only ever talks about transactions.
 */
export function unlinkItemTransaction(itemId: number, txnId: number, viewer: Viewer): boolean {
  // The bill branch below writes bill_installments directly, so the gate is applied here too --
  // unassignTransactionFromLoan's own check only covers the path that returns first. "Not yours"
  // and "not linked" are the same answer here, and the callers word it that way.
  const visible = visibleToViewer(txnId, itemId, viewer);
  if (!visible.txn || !visible.item) return false;
  if (unassignTransactionFromLoan({ txnId, itemId, viewer })) return true;
  return (
    getDb()
      .update(billInstallments)
      .set({ paidAt: null, paidTxnId: null, unlinkedAt: nowIso() })
      .where(and(eq(billInstallments.itemId, itemId), eq(billInstallments.paidTxnId, txnId)))
      .run().changes > 0
  );
}

// ---------------------------------------------------------------- read model (summary)

/**
 * MUST-15.4: payoffFraction = clamp(1 - balance / principal, 0, 1), null unless both are set
 * and principal > 0. A zero principal would divide by zero; null is the honest answer.
 */
function payoff(principalCents: number | null, balanceCents: number | null): number | null {
  if (principalCents === null || balanceCents === null || principalCents <= 0) return null;
  return Math.min(1, Math.max(0, 1 - balanceCents / principalCents));
}

/**
 * MUST-15.4: the first date on or after today in addMonthsClamped(startDate, k) for 'monthly'
 * or addMonthsClamped(startDate, 12k) for 'annual'; null when billing_cycle is null, and
 * capped at expiry_date when that is set -- there is no next payment after the payoff date.
 * addMonthsClamped is the EXISTING helper, so month-end clamping (a loan that started on the
 * 31st) is already solved and no new date arithmetic is written here.
 */
function nextPayment(input: {
  startDate: string;
  cycle: BillingCycle | null;
  expiryDate: string | null;
  today: string;
}): string | null {
  if (input.cycle === null) return null;
  const step = input.cycle === 'monthly' ? 1 : 12;
  // A loan that started decades ago must not spin: 1200 steps is a century of months.
  for (let k = 1; k <= 1200; k += 1) {
    const date = addMonthsClamped(input.startDate, step * k);
    if (date < input.today) continue;
    if (input.expiryDate !== null && date > input.expiryDate) return null;
    return date;
  }
  return null;
}

/** What a payment takes off a loan each month, and the month the last one is made. */
export interface PayoffProjection {
  monthlyAppliedCents: number;
  projectedPayoffMonth: string;
}

/**
 * When a loan is done, DISPLAY ONLY: nothing here is stored or read back into a balance. For what the
 * household owes and, since 2.3.0, for what it is owed.
 *
 * The pace is the regular payment somebody typed. Without one it is what was paid in the last six FULL
 * months, a month with nothing counting as nothing: a loan paid twice a year is not paid every month.
 * Until 2.3.0 the typed payment was ignored and the six months ran back past the day the loan was set
 * up here, so a loan added with four years left was "done" two years after its own last payment.
 *
 * Null for anything not honest to say: nothing owed, a payment that does not cover the interest, a
 * credit line still being drawn on (ruling L6), a rate nobody knows (A7), or a date more than a century
 * out, which isMonthKey could not even print.
 */
export function payoffProjection(itemId: number, today: string): PayoffProjection | null {
  const item = getDb()
    .select({
      balanceCents: warrantyItems.currentBalanceCents,
      direction: warrantyItems.loanDirection,
      rateBps: warrantyItems.interestRateBps,
      basis: warrantyItems.interestRateBasis,
      principalCents: warrantyItems.principalCents,
      startedOn: warrantyItems.purchaseDate,
      startedBy: warrantyItems.transactionId,
      postingDay: warrantyItems.postingDay,
      cycle: warrantyItems.billingCycle,
      paymentCents: warrantyItems.billingAmountCents,
    })
    .from(warrantyItems)
    .where(eq(warrantyItems.id, itemId))
    .get();
  if (item === undefined || item.balanceCents === null || item.balanceCents === 0) return null;

  const thisMonth = monthOf(today);
  const past = pastPayments(itemId, item, thisMonth);
  if (item.basis === 'apr_daily' && past.drawn) return null;
  const typedCents = item.cycle === null ? 0 : (item.paymentCents ?? 0) / (item.cycle === 'annual' ? 12 : 1);
  const monthlyAppliedCents = Math.round(typedCents) || past.monthlyCents;
  if (monthlyAppliedCents === 0) return null;
  const doneBy = (elapsed: number) => ({ monthlyAppliedCents, projectedPayoffMonth: addMonths(thisMonth, elapsed) });

  if (item.basis === null || item.basis === 'none') {
    const elapsed = Math.ceil(item.balanceCents / monthlyAppliedCents);
    return elapsed > 1200 ? null : doneBy(elapsed);
  }

  /*
    RULING I18: with interest, dividing would be optimistic by YEARS on a mortgage, so the months are
    walked at the same pace with THE ENGINE'S OWN ARITHMETIC (review B1), on the day the loan itself adds
    its interest (decision 18). The period open now began on the last such day, which is last month's
    while this month's is still ahead.
  */
  if (item.rateBps === null) return null;
  const rate: RateInForce = { effectiveFrom: today, rateBps: item.rateBps, basis: item.basis };
  const day = postingDayFor(item.startedOn, item.postingDay);
  const firstMonth = postingDateInMonth(thisMonth, day) > today ? addMonths(thisMonth, -1) : thisMonth;
  let owing = item.balanceCents;
  for (let elapsed = 1; elapsed <= 1200; elapsed += 1) {
    const { interestCents } = periodCharge({
      start: postingDateInMonth(addMonths(firstMonth, elapsed - 1), day),
      end: postingDateInMonth(addMonths(firstMonth, elapsed), day),
      openingCents: owing,
      principalCents: item.principalCents,
      movements: [],
      rate,
    });
    const next = owing + interestCents - monthlyAppliedCents;
    if (next >= owing) return null;
    owing = next;
    if (owing <= 0) return doneBy(elapsed);
  }
  return null;
}

/**
 * What came off a loan in a usual month, and whether anything was added to it, over the last six full
 * months or as many as the loan has been followed here. By the TRANSACTION's date and never the day it
 * was imported (v1.25.0), and by what a payment took off, not by its size: the rest of it went elsewhere.
 * One from before the first balance took off all of itself, back then. What the loan was made from is
 * neither a payment on it nor more borrowed: until 2.3.0 a purchase of $900 paid itself off in a month.
 */
function pastPayments(
  itemId: number,
  { direction, startedOn, startedBy }: { direction: LoanDirection; startedOn: string; startedBy: number | null },
  thisMonth: string,
): { monthlyCents: number; drawn: boolean } {
  const first = getDb()
    .select({ day: loanAnchors.asOfDate })
    .from(loanAnchors)
    .where(and(eq(loanAnchors.itemId, itemId), isNull(loanAnchors.retractedAt)))
    .orderBy(asc(loanAnchors.asOfDate))
    .limit(1)
    .get()?.day;
  const rows = getDb()
    .select({
      day: transactions.date,
      after: loanPayments.afterBalance,
      wholeCents: transactions.amountCents,
      amountCents: loanPayments.amountCents,
      appliedCents: loanPayments.appliedCents,
    })
    .from(loanPayments)
    .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
    .where(
      and(
        eq(loanPayments.itemId, itemId),
        ne(loanPayments.txnId, startedBy ?? 0),
        gte(transactions.date, monthStart(addMonths(thisMonth, -6))),
        lt(transactions.date, monthStart(thisMonth)),
      ),
    )
    .orderBy(asc(transactions.date))
    .all();
  const followedFrom = monthOf([first ?? startedOn, rows[0]?.day ?? '9999-12-31'].sort()[0]!);
  const oldest = addMonths(thisMonth, -6);
  const months = monthRange(followedFrom > oldest ? followedFrom : oldest, addMonths(thisMonth, -1));
  const repaid = rows.filter((row) => isLoanRepayment(direction, row.wholeCents));
  const byMonth = new Map<string, number>();
  for (const row of repaid) {
    const cents = first !== undefined && isInside({ date: row.day, after: row.after }, { date: first }) ? row.amountCents : row.appliedCents;
    byMonth.set(monthOf(row.day), (byMonth.get(monthOf(row.day)) ?? 0) + cents);
  }
  return { monthlyCents: meanCents(months.map((month) => byMonth.get(month) ?? 0)) ?? 0, drawn: repaid.length < rows.length };
}

/**
 * C1 (review). What a loan is, before anything is DERIVED from it.
 *
 * Three pages used to call listLoans -- the transactions page for a dropdown of names, the reports
 * page for two booleans, and the item page for every item kind including the ones that are not
 * loans at all -- and every one of them built a full ledger per loan and threw it away. That is
 * roughly a hundred queries on the most-visited page in the app, for figures nothing renders.
 *
 * So the read model comes in two sizes. This is the cheap one: one query, no engine, no interest.
 * LoanSummary below adds the derived figures, and only the surfaces that show them ask for it.
 */
export interface LoanRow {
  itemId: number;
  name: string;
  ownerUserId: number;
  ownerName: string;
  principalCents: number | null;
  interestRateBps: number | null;
  currentBalanceCents: number | null;
  balanceUpdatedAt: string | null;
  billingCycle: BillingCycle | null;
  billingAmountCents: number | null;
  /**
   * v1.14.0 (spec BU, ruling P14): shape declared here in T1 -- selected from the column but
   * carrying no behaviour yet. 'owed' is a debt the household owes (every loan before this
   * release); the other value is money someone owes the household. Lane A's Task 2/3 are the
   * ones that make link(), the reversal paths and debtOverTime actually read it.
   */
  loanDirection: LoanDirection;
  startDate: string;
  expiryDate: string | null;
  isLifetime: boolean;
  payoffFraction: number | null;
  nextPaymentDate: string | null;
  lastPaymentAt: string | null;
  paymentCount: number;
}

/** A loan row plus what the engine says about it today. */
export interface LoanSummary extends LoanRow {
  /**
   * B6 (review). THE "WHAT WE OWE" QUANTITY, and the only one any surface should print: the balance and
   * the interest so far. Null only when no balance is followed, which every reader renders as a dash
   * rather than folding into a total as zero.
   */
  owingTodayCents: number | null;
  /** How much of that is interest so far this month, not on the balance yet. */
  accruedCents: number;
  /** Task 16 (v1.7.0): from payoffProjection() above, DISPLAY ONLY. */
  payoffProjection: PayoffProjection | null;
  /** The day of the newest balance somebody gave. */
  checkedOn: string | null;
  /** That was two months ago or more, on a loan whose lender has figures of their own (ruling R10), and nobody has said it is still right since. */
  checkIsOld: boolean;
}

/** What the walk and the balances say about one loan. `history` is null when no balance is followed. */
function summaryOf(row: ReturnType<typeof loanBaseRows>[number], today: string, history: LoanHistory | null, checks: Map<number, string>): LoanSummary {
  const owingTodayCents = history?.owingCents ?? row.currentBalanceCents;
  // Written with every balance and put right with every one taken back: the newest one's own day.
  const checkedOn = row.balanceUpdatedAt?.slice(0, 10) ?? null;
  // "Still right" on Home answers the question for as long as a balance does.
  const lastLook = [checkedOn ?? '', checks.get(row.itemId) ?? ''].sort().at(-1)!;
  return {
    ...toLoanRow(row, today),
    payoffFraction: payoff(row.principalCents, owingTodayCents),
    owingTodayCents,
    accruedCents: history?.accruedCents ?? 0,
    payoffProjection: payoffProjection(row.itemId, today),
    checkedOn,
    checkIsOld: checkedOn !== null && lenderKeepsFigures(row.loanDirection) && lastLook < monthStart(addMonths(monthOf(today), -2)),
  };
}

/**
 * v1.13.0 ruling R2: `viewer` is REQUIRED. A loan's balance and interest rate are the most private
 * numbers in the app, and until now every member could read every one of them.
 *
 * Nothing else in this file takes a viewer. applyPaymentMatchers, link(), markEarliestUnpaid and the
 * reversal helpers are background machinery run by an import or a scheduler, not by a person looking
 * at a screen -- there is no viewer to pass and no screen to protect.
 */
function loanBaseRows(viewer: Viewer, itemId?: number) {
  const scope = ownerScope(viewer);
  const kind = eq(warrantyItemTypes.kind, 'loan');
  const conditions = [kind];
  if (scope !== null) conditions.push(eq(warrantyItems.ownerUserId, scope));
  if (itemId !== undefined) conditions.push(eq(warrantyItems.id, itemId));
  return getDb()
    .select({
      itemId: warrantyItems.id,
      name: warrantyItems.name,
      ownerUserId: warrantyItems.ownerUserId,
      ownerName: users.name,
      principalCents: warrantyItems.principalCents,
      interestRateBps: warrantyItems.interestRateBps,
      interestRateBasis: warrantyItems.interestRateBasis,
      currentBalanceCents: warrantyItems.currentBalanceCents,
      balanceUpdatedAt: warrantyItems.balanceUpdatedAt,
      billingCycle: warrantyItems.billingCycle,
      billingAmountCents: warrantyItems.billingAmountCents,
      loanDirection: warrantyItems.loanDirection,
      startDate: warrantyItems.purchaseDate,
      expiryDate: warrantyItems.expiryDate,
      isLifetime: warrantyItems.isLifetime,
      // MUST-11.8: the DISPLAY "as of" value the UI shows is max(anchor, newest payment), and
      // the two are labelled differently ("You set this on ..." versus "Last payment ...").
      lastPaymentAt: sql<string | null>`(select max(created_at) from ${loanPayments} lp where lp.item_id = ${warrantyItems.id})`,
      paymentCount: sql<number>`(select count(*) from ${loanPayments} lp where lp.item_id = ${warrantyItems.id})`,
    })
    .from(warrantyItems)
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .innerJoin(users, eq(users.id, warrantyItems.ownerUserId))
    .where(and(...conditions))
    .orderBy(asc(warrantyItems.name), asc(warrantyItems.id))
    .all();
}

function toLoanRow(row: ReturnType<typeof loanBaseRows>[number], today: string): LoanRow {
  const { interestRateBasis: _basis, ...rest } = row;
  return {
    ...rest,
    payoffFraction: payoff(row.principalCents, row.currentBalanceCents),
    nextPaymentDate: nextPayment({
      startDate: row.startDate,
      cycle: row.billingCycle,
      expiryDate: row.expiryDate,
      today,
    }),
  };
}

/**
 * C1. Every loan, with nothing derived from the engine. ONE query.
 *
 * For a dropdown of names, a "does this household have loans at all" boolean, or any other caller
 * that will not render an interest figure. The expensive half is listLoanSummaries below.
 *
 * v1.13.0 ruling R2: `viewer` is REQUIRED, as it is on every loan read -- a loan's balance is among
 * the most private numbers in the app.
 */
export function listLoanRows(today: string, viewer: Viewer): LoanRow[] {
  return loanBaseRows(viewer).map((row) => toLoanRow(row, today));
}

/** Every loan with what it owes today and when it is done. One walk for each. */
export function listLoanSummaries(today: string, viewer: Viewer): LoanSummary[] {
  const checks = loanBalanceChecks();
  return loanBaseRows(viewer).map((row) => summaryOf(row, today, loanHistory(row.itemId, today, viewer), checks));
}

/** Everything the loan page shows about one loan, from ONE read of the facts (review C2). */
export interface LoanDetail {
  summary: LoanSummary;
  history: LoanHistory | null;
}

/** C2. One loan, walked once. Null when the viewer may not see the item, or it is not a loan. */
export function loanDetail(itemId: number, today: string, viewer: Viewer): LoanDetail | null {
  const row = loanBaseRows(viewer, itemId)[0];
  if (row === undefined) return null;
  // A loan that charges nothing has no interest to show day by day.
  const history = loanHistory(itemId, today, viewer, { days: row.interestRateBasis !== null && row.interestRateBasis !== 'none' });
  return { summary: summaryOf(row, today, history, loanBalanceChecks()), history };
}

/*
  B6. loansTotalOwedCents lived here and had no caller in src/ at all -- it existed to be the one
  definition of what the household owes, while the dashboard summed stored balances of its own and
  net worth took its debt from debtOverTime. LoanSummary.owingTodayCents is that definition now, on
  the row itself, where a surface cannot print a total its own rows contradict.
*/

// ---------------------------------------------------------------- read model (debt over time)

/** The first month every loan has a balance of its own for. Null when no loan has one. Before it, some are shown at their first. */
export function loansKnownFrom(): string | null {
  const firsts = getDb()
    .select({ day: sql<string>`min(${loanAnchors.asOfDate})` })
    .from(loanAnchors)
    .where(isNull(loanAnchors.retractedAt))
    .groupBy(loanAnchors.itemId)
    .all();
  return firsts.length === 0 ? null : monthOf(firsts.map((row) => row.day).sort().at(-1)!);
}

export interface DebtPoint {
  month: string;
  /** What the household owed at the end of the month, or today. Null when it has no loan of this kind. */
  owedCents: number | null;
  /** v1.14.0 (spec BU, ruling P14). The same for money owed to the household, as its own series. */
  lentCents: number | null;
  /** v1.48.0, ledger spec G2. Interest added to every loan up to and including this month. */
  interestCents: number;
  /** A loan had no balance of its own yet, and stands in the month at its first one. */
  flat: boolean;
}

/**
 * MUST-15.7: what was owed on every loan at the end of each month, oldest first, and today for the
 * month that is not over.
 *
 * v2.3.0. The same walk the loan page reads, asked about another day, interest so far included. Until
 * then this walked the stored balance backwards by hand: it left the interest so far out, so Reports
 * and Home gave two totals for one debt, and it knew nothing before a loan's newest balance, so net
 * worth fell by the whole of a mortgage in the month somebody typed it in.
 *
 * Before the first balance, a loan that had started is held at that balance. It was not nothing, and
 * nobody told the app what it was; `flat` is there so the page can say so. Before the loan started it
 * is nothing.
 */
export function debtOverTime(months: number, opts: { endMonth?: string; today?: string } = {}): DebtPoint[] {
  const today = opts.today ?? todayIso();
  const endMonth = opts.endMonth ?? monthOf(today);
  const db = getDb();
  const loans = db
    .select({ itemId: warrantyItems.id, direction: warrantyItems.loanDirection })
    .from(warrantyItems)
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(eq(warrantyItemTypes.kind, 'loan'))
    .all()
    .map((loan) => ({ ...loan, facts: followedFacts(db, loan.itemId) }));
  // Nothing to draw and nothing owed are different claims: a side nobody uses has no line at all.
  const none = (owed: boolean) => (loans.some((loan) => (loan.direction === 'owed') === owed) ? 0 : null);

  return monthRange(addMonths(endMonth, -(months - 1)), endMonth).map((month) => {
    const point: DebtPoint = { month, owedCents: none(true), lentCents: none(false), interestCents: 0, flat: false };
    const end = monthEnd(month) < today ? monthEnd(month) : today;
    for (const { itemId, direction, facts } of loans) {
      if (facts === null) continue;
      const input = factsOn(facts, end);
      if (input === null && end < facts.startedOn) continue;
      const history = input === null ? null : safely(itemId, () => buildHistory(input));
      const cents = history?.owingCents ?? (input === null ? facts.checks[0]!.balanceCents : (facts.storedCents ?? 0));
      if (input === null && cents > 0) point.flat = true;
      point.interestCents += history?.interestPostedSinceStartCents ?? 0;
      if (direction === 'owed') point.owedCents = (point.owedCents ?? 0) + cents;
      else point.lentCents = (point.lentCents ?? 0) + cents;
    }
    return point;
  });
}
