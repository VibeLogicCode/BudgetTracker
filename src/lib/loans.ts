import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, sql } from 'drizzle-orm';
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
import type { RateVerdict } from '@/lib/notify/ratelimit';
import { meanCents } from '@/lib/predict/stats';
import { releaseLoanParts, soleOwnerClause } from '@/lib/splits';
import { displayNameOf, getTransaction, OTHER_ACCOUNT_LABEL } from '@/lib/transactions';
import {
  countsInPartError,
  isLoanRepayment,
  loanSignedDelta,
  loanTransactionName,
  LOAN_ALREADY_LINKED_ERROR,
  LOAN_LENT_FIRST_ENTRY_ERROR,
  LOAN_TYPE_UNAVAILABLE_ERROR,
  type BillingCycle,
  type LoanDirection,
} from '@/lib/warranty/constants';
import { type InterestBasis } from '@/lib/loans/interest';
import { raiseInterestPosted, type PostedLoan } from '@/lib/notify/evaluate/loans';
import { raiseLoanPaidOff } from '@/lib/notify/raise';
import {
  buildLedger,
  periodCharge,
  postingDateInMonth,
  postingDayFor,
  type Ledger,
  type LedgerInput,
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
 * Item 6 (v1.21.0 backlog): replays EVERY payment currently linked to this loan, in the order the
 * underlying TRANSACTIONS actually happened (their own `date`, ties broken by payment id -- the
 * ORDER a payment was LINKED in has no vote), from the balance implied to have stood before any
 * of them were ever applied.
 *
 * That starting point -- `impliedAnchor` -- is recovered ALGEBRAICALLY rather than stored
 * separately: `currentTotal` is `anchor + sum(signed deltas already applied)`, so
 * `anchor = currentTotal - sum(signed deltas already applied)`, using each row's CURRENTLY
 * STORED applied_cents. That subtraction is exact regardless of whether any individual stored
 * delta was itself computed correctly -- it just undoes whatever `currentTotal` already
 * incorporates, correct or not -- which is what makes this function a REPAIR as well as a write
 * path: it needs no separate anchor column and no migration.
 *
 * This is the fix for the defect a read-only trace confirmed (see the backlog entry): the OLD
 * `link()` clamped a repayment against whatever `current_balance_cents` held AT THE MOMENT of
 * that one call, which depended on which payment a person happened to link first -- link a
 * repayment before the growth that justifies it, and the excess was clamped away and never seen
 * again (not even by unassigning and re-linking, since the excess was never STORED anywhere).
 * Replaying chronologically after every new link makes the final total, and every row's own
 * applied_cents, independent of LINK order: only each transaction's own date and amount decide
 * the outcome, matching what actually happened. A brand-new loan with no existing rows degenerates
 * to exactly the old single-payment math (nothing to undo, nothing to replay first), which is why
 * every existing passing test that exercises one isolated payment needed no changes.
 *
 * Every row's applied_cents is rewritten when the replay disagrees with what is stored, so the
 * item ledger ("Applied $X" beside each payment) stays internally consistent with the new total --
 * a payment that used to read "Applied $8.64" because it was clamped out of order now correctly
 * reads the fuller figure once the growth that justifies it is linked, self-healing without
 * anyone having to notice or ask.
 *
 * Deliberately NOT reused by unassign/reverse below: those still clamp their own single-row
 * restore at zero, pinned exactly as before by tests/lib/loans/debt-over-time.test.ts's "Task 10
 * carry (a)" documented drift. A DELETED row leaves no trace for a replay to reconstruct either
 * way, so running this same replay on delete would not recover a truer number, only a
 * DIFFERENT wrong one, and it would retroactively rewrite a drift that file already accepts and
 * pins as a separate, known trade-off. Growing this fix to cover deletion is a bigger change than
 * item 6 asked for, and item 6's own bug is reachable only through insertion (see below).
 *
 * `direction` and `currentTotal` are needed, never `merchantContains` or anything else about the
 * rule that matched -- this function does not care HOW a payment got linked, only WHEN its
 * transaction happened, so it serves the manual, rule and backfill paths identically without
 * any of them needing to say so.
 */
function recomputeBalance(
  tx: ReturnType<typeof getDb>,
  itemId: number,
  direction: LoanDirection,
  currentTotal: number,
): { balance: number; appliedByTxnId: Map<number, number> } {
  /*
    v1.47.0 (rulings A4, R5). The anchor VALUE is stored now, so the implied-anchor recovery below
    is no longer the only way to find the starting figure -- and it was never a very good one: it
    reconstructed "what a person typed" by undoing every payment ever linked, which is why a late
    import could double-subtract and a deleted old payment could push the balance above the
    statement.

    With a row in loan_anchors the replay starts from the figure a person actually confirmed, and
    THE WALL applies: a movement dated on or before that statement's date is already inside it, so
    it is recorded with applied_cents = 0 rather than moved a second time. That is the existing
    "recorded, not moved" convention (NEW-2), and it is what makes reversing such a row a no-op --
    which is why MUST-13.16's delete path needed no change for any of this.

    No anchor row means no confirmed figure has ever been stored for this loan, so the old
    reconstruction is kept as the fallback and behaves exactly as it did before this release.
  */
  const anchor = tx
    .select({ asOfDate: loanAnchors.asOfDate, balanceCents: loanAnchors.balanceCents })
    .from(loanAnchors)
    // A withdrawn statement no longer governs: the one before it does (review A3).
    .where(and(eq(loanAnchors.itemId, itemId), isNull(loanAnchors.retractedAt)))
    .orderBy(desc(loanAnchors.asOfDate), desc(loanAnchors.id))
    .limit(1)
    .get();

  const rows = tx
    .select({
      id: loanPayments.id,
      txnId: loanPayments.txnId,
      // The payment's own size: part of a transaction can be on a loan. Only the sign is the transaction's.
      amountCents: loanPayments.amountCents,
      appliedCents: loanPayments.appliedCents,
      txnDate: transactions.date,
      txnAmountCents: transactions.amountCents,
    })
    .from(loanPayments)
    .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
    .where(eq(loanPayments.itemId, itemId))
    .all();

  let impliedAnchor = anchor?.balanceCents ?? currentTotal;
  if (anchor === undefined) {
    for (const row of rows) {
      const wasRepayment = isLoanRepayment(direction, row.txnAmountCents);
      impliedAnchor -= wasRepayment ? -row.appliedCents : row.appliedCents;
    }
  }

  /*
    v1.48.0 (ledger spec P5). Interest that has been POSTED is part of the balance, so the replay
    adds it alongside the movements. Only rows after the anchor count -- a statement is the truth
    for its own date, so anything the app posted before it has already been superseded by the
    figure a person confirmed, exactly as the movement wall below says of payments.

    Accrued-but-unposted interest is deliberately absent: the stored balance is what has actually
    been charged, and "owing today" is computed on top of it by the engine (P6).
  */
  const postedRows =
    anchor === undefined
      ? []
      : tx
          .select({ at: loanPostings.periodEnd, interestCents: loanPostings.interestCents })
          .from(loanPostings)
          .where(and(eq(loanPostings.itemId, itemId), gte(loanPostings.periodStart, anchor.asOfDate)))
          .orderBy(asc(loanPostings.periodEnd), asc(loanPostings.id))
          .all();

  // Chronological order -- the one thing insertion order corrupted. A tie (same date) breaks by
  // payment id ascending, so an EXISTING row (a smaller id, since it was inserted first) always
  // replays before a same-day new one -- exactly today's behaviour whenever nothing is actually
  // out of order, which is every existing test in this suite.
  rows.sort((a, b) => (a.txnDate === b.txnDate ? a.id - b.id : a.txnDate < b.txnDate ? -1 : 1));

  /*
    LEDGER_EVENTS. One chronological walk over payments AND postings together.

    v1.48.0 added every posted interest figure to the opening balance BEFORE walking the payments,
    which meant a payment could be capped against interest that posted months after it -- and the
    ledger engine, which interleaves, then disagreed with this column by the amount that cap
    swallowed. The review reproduced it as a loan reading $0.00 on its card and $2.03 on its ledger.

    Interleaved, the two walk the same events in the same order under the same cap, so they cannot
    disagree. A posting lands on its period end; a payment on its transaction's date; a payment on
    the same day as a posting comes first, because the household paid before the lender charged.
  */
  let balance = impliedAnchor;
  const appliedByTxnId = new Map<number, number>();
  let postingIndex = 0;
  const applyPostingsThrough = (date: string | null): void => {
    while (postingIndex < postedRows.length && (date === null || postedRows[postingIndex]!.at <= date)) {
      balance = Math.max(0, balance + postedRows[postingIndex]!.interestCents);
      postingIndex += 1;
    }
  };

  for (const row of rows) {
    // The wall. Everything dated on or before the confirmed figure is already inside it.
    if (anchor !== undefined && row.txnDate <= anchor.asOfDate) {
      appliedByTxnId.set(row.txnId, 0);
      if (row.appliedCents !== 0) {
        tx.update(loanPayments).set({ appliedCents: 0 }).where(eq(loanPayments.id, row.id)).run();
      }
      continue;
    }
    // Every posting that closed BEFORE this payment landed, applied first.
    applyPostingsThrough(row.txnDate === null ? null : addDaysIso(row.txnDate, -1));
    const magnitude = row.amountCents;
    const isRepayment = isLoanRepayment(direction, row.txnAmountCents);
    // Repayments clamp at zero against the balance AS OF THIS ROW'S OWN chronological position;
    // growth applies in full, exactly as before (MUST-11.14 / MUST-13.6).
    const applied = isRepayment ? Math.max(0, Math.min(magnitude, balance)) : magnitude;
    balance += isRepayment ? -applied : applied;
    appliedByTxnId.set(row.txnId, applied);
    if (applied !== row.appliedCents) {
      tx.update(loanPayments).set({ appliedCents: applied }).where(eq(loanPayments.id, row.id)).run();
    }
  }
  applyPostingsThrough(null);

  return { balance: Math.max(0, balance), appliedByTxnId };
}

/**
 * MUST-11.15: the link row IS the guard. INSERT ... ON CONFLICT DO NOTHING, and the balance
 * move runs in the SAME statement sequence, conditional on changes > 0, so a crash between
 * "decide to apply" and "record that we applied" is impossible.
 *
 * F1 fix-round (sign-aware apply): `signedAmountCents` carries the transaction's real sign.
 * A NEGATIVE **signed delta in the loan's own frame** (see loanSignedDelta, v1.14.0 below) is a
 * REPAYMENT and DECREMENTS the balance, clamped at zero (MUST-11.14 / MUST-13.6). A POSITIVE one
 * GROWS the balance by its full magnitude; there is no ceiling to clamp against on that side.
 *
 * v1.14.0 (spec BU, ruling P4): `input.direction` re-expresses `signedAmountCents` into the
 * loan's own frame via `loanSignedDelta` before any of the above is decided. For an `owed` loan
 * (every loan before this release) `loanSignedDelta` is the identity, so this paragraph and
 * every line below it describe EXACTLY today's behaviour, unchanged. For a `lent` loan the frame
 * is flipped: money OUT (a negative transaction) GROWS what is owed to the household, and money
 * IN (a positive transaction) is a REPAYMENT that shrinks it.
 *
 * `applied_cents` always stores the UNSIGNED size of the move (never negative, so the
 * existing `applied_cents >= 0 AND applied_cents <= amount_cents` CHECK in drizzle/0007
 * needs no migration). The DIRECTION is therefore never read back off this row. It is
 * recovered at reversal time from the linked transaction's own (immutable) sign instead, by
 * `unassignTransactionFromLoan` and `reverseLoanLinksForTransactions` below. A payment
 * against a loan already at zero still produces a link row with applied_cents = 0: the
 * payment is recorded, the balance stays at zero, and nothing is silently swallowed.
 *
 * NEW-2 fix-round: `balanceCents` is `number | null` because `assignTransactionToLoan` can
 * target a loan whose balance is genuinely UNKNOWN (never anchored). An unknown balance
 * cannot be moved in either direction, so `applied` is forced to 0, recording the link (the
 * assignment itself is still real and still shown) without ever fabricating a move. Treating
 * null as 0 here was the exact bug: a disbursement against an unset balance would otherwise
 * record a phantom `applied_cents`, and a LATER unassign, after a person finally anchors the
 * balance, would subtract that phantom figure off a real number it had nothing to do with.
 *
 * Item 6 (v1.21.0 backlog): the tracked-balance branch below INSERTS the new row FIRST (with a
 * placeholder applied_cents of 0, since its true figure depends on where it lands chronologically
 * among every other row already on record), then hands the WHOLE ledger -- the new row included,
 * already visible to this same db.transaction -- to recomputeBalance, which replays it in true
 * date order and reports back what THIS row specifically applied. `balance` (the new
 * current_balance_cents, already written by recomputeBalance's caller -- see below) is returned
 * so a caller processing several transactions in one batch (applyPaymentMatchers, backfillLoanRule)
 * can feed it straight into the NEXT call's `balanceCents`, rather than re-reading the column or
 * re-deriving a running total by hand -- either of which is a second place this number could drift
 * from what recomputeBalance just decided.
 */
function linkRow(
  tx: ReturnType<typeof getDb>,
  input: { txnId: number; itemId: number; signedAmountCents: number; source: 'rule' | 'manual'; at: string },
): boolean {
  const result = tx
    .insert(loanPayments)
    .values({
      txnId: input.txnId,
      itemId: input.itemId,
      amountCents: Math.abs(input.signedAmountCents),
      appliedCents: 0,
      source: input.source,
      createdAt: input.at,
    })
    .onConflictDoNothing()
    .run();
  return result.changes > 0;
}

/**
 * Replay one loan and store the result. The ONE place current_balance_cents is written by machine.
 *
 * C10: split out of link() so a caller linking a batch can insert every row and replay ONCE. link()
 * replaying per row made an import quadratic -- fifty matched payments replayed a fifty-row ledger
 * fifty times -- and the intermediate answers were thrown away anyway, since the last replay is the
 * only one that describes the finished batch.
 */
function replayAndStore(
  tx: ReturnType<typeof getDb>,
  itemId: number,
  direction: LoanDirection,
  currentTotal: number,
): { balance: number; appliedByTxnId: Map<number, number> } {
  const result = recomputeBalance(tx, itemId, direction, currentTotal);
  tx.update(warrantyItems)
    .set({ currentBalanceCents: result.balance })
    // MUST-11.8: balance_updated_at is NOT touched. It is the human anchor.
    .where(eq(warrantyItems.id, itemId))
    .run();
  return result;
}

function link(
  tx: ReturnType<typeof getDb>,
  input: {
    txnId: number;
    itemId: number;
    signedAmountCents: number;
    balanceCents: number | null;
    source: 'rule' | 'manual';
    at: string;
    direction: LoanDirection;
  },
): { appliedCents: number; balance: number | null } | null {
  if (!linkRow(tx, input)) return null;

  // NEW-2 (unchanged): an untracked balance takes no move in either direction, so there is
  // nothing to replay -- the link is recorded plainly, once, with no placeholder to resolve later.
  if (input.balanceCents === null) return { appliedCents: 0, balance: null };

  const { balance, appliedByTxnId } = replayAndStore(tx, input.itemId, input.direction, input.balanceCents);
  return { appliedCents: appliedByTxnId.get(input.txnId) ?? 0, balance };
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
    }));
}

/**
 * RULING R2: THE ONE WRITER of a human balance.
 *
 * Every figure a person confirms about a loan goes through here -- the Reconcile action (all three
 * intake routes converge on it), the item form's balance field for a loan with no anchor yet, and
 * createLoanFromTransaction. Nothing else may write current_balance_cents from a human figure.
 *
 * What it does, in order: work out what the app BELIEVED the balance was on that date, so the row
 * can record the difference honestly; append the row; then replay the confirmed figure forward
 * through the movements linked after it and cache the result on the item.
 *
 * WHAT IT DELIBERATELY DOES NOT DO: attribute the difference. difference_cents is arithmetic on two
 * knowns and therefore a fact; how much of it was interest, fees, or a payment nobody linked is not
 * knowable here, is not stored, and is not guessed (ruling R4). The screen lists the candidates in
 * one sentence and asserts none of them.
 *
 * balance_updated_at becomes the STATEMENT's date, not the moment of typing. That is the whole
 * point of the as-of date: a statement dated the 1st and entered on the 18th used to move the
 * balance as though it were true on the 18th.
 */
export function setLoanAnchor(input: {
  itemId: number;
  /** The statement's own date. */
  asOfDate: string;
  balanceCents: number;
  source: 'migrated' | 'form' | 'first-entry' | 'reconcile';
  actorUserId: number | null;
  note?: string | null;
  rateBps?: number | null;
  basis?: InterestBasis | null;
  statedInterestCents?: number | null;
  prefilledFrom?: 'pdf' | 'csv' | null;
  prefillBalanceCents?: number | null;
  receiptId?: number | null;
  at?: Date;
}): { balanceCents: number; anchorId: number } {
  const at = input.at ?? new Date();
  const stamp = nowIso(at);

  const settled = getDb().transaction((tx) => {
    const item = tx
      .select({
        balance: warrantyItems.currentBalanceCents,
        direction: warrantyItems.loanDirection,
        rateBps: warrantyItems.interestRateBps,
        basis: warrantyItems.interestRateBasis,
      })
      .from(warrantyItems)
      .where(eq(warrantyItems.id, input.itemId))
      .get();
    if (!item) throw new Error('That loan no longer exists.');

    /*
      The anchor STRICTLY BEFORE this one, not the newest overall. Entering an older statement after
      a newer one used to compare it against the newer figure -- an empty movementsBetween and a
      difference_cents describing two unrelated dates, written into a column the schema calls a
      fact (review A11).
    */
    const previous = tx
      .select({ asOfDate: loanAnchors.asOfDate, balanceCents: loanAnchors.balanceCents })
      .from(loanAnchors)
      .where(
        and(
          eq(loanAnchors.itemId, input.itemId),
          lt(loanAnchors.asOfDate, input.asOfDate),
          isNull(loanAnchors.retractedAt),
        ),
      )
      .orderBy(desc(loanAnchors.asOfDate), desc(loanAnchors.id))
      .limit(1)
      .get();

    /*
      What the app believed on the as-of date, and what was linked between the two statements. Both
      are computed from the previous anchor forward, so they describe the period this row CLOSES --
      the row is the boundary, and the comparison belongs to the period behind it.
    */
    const between = previous === undefined ? [] : movementsBetween(tx, input.itemId, previous.asOfDate, input.asOfDate);
    const paymentsBetween = between.reduce(
      (total, row) => total + loanSignedDelta(item.direction, row.txnAmountCents < 0 ? -row.appliedCents : row.appliedCents),
      0,
    );
    const appBalance = previous === undefined ? null : previous.balanceCents + paymentsBetween;

    const inserted = tx
      .insert(loanAnchors)
      .values({
        itemId: input.itemId,
        asOfDate: input.asOfDate,
        balanceCents: input.balanceCents,
        source: input.source,
        createdAt: stamp,
        createdByUserId: input.actorUserId,
        note: input.note ?? null,
        // The rate IN FORCE FROM THIS DATE. Snapshotted so a closed period keeps being estimated
        // with the rate that actually applied to it, and editing the rate later cannot rewrite
        // history (ruling R7).
        interestRateBps: input.rateBps === undefined ? item.rateBps : input.rateBps,
        interestRateBasis: input.basis === undefined ? item.basis : input.basis,
        paymentsBetweenCents: previous === undefined ? null : paymentsBetween,
        estimatedInterestCents: null,
        appBalanceCents: appBalance,
        differenceCents: appBalance === null ? null : input.balanceCents - appBalance,
        statedInterestCents: input.statedInterestCents ?? null,
        prefilledFrom: input.prefilledFrom ?? null,
        prefillBalanceCents: input.prefillBalanceCents ?? null,
        receiptId: input.receiptId ?? null,
      })
      .run();
    // A10: the row's own id, so a caller storing the statement FILE afterwards can point this row
    // at it without a second lookup. See attachStatementReceipt below for why that order.
    const anchorId = Number(inserted.lastInsertRowid);

    // Replay forward from the figure just confirmed. recomputeBalance reads the newest anchor row
    // itself, which is the one written immediately above, so the wall is already in place.
    /*
      P4/C2, INSIDE this transaction. A statement moves the start point, so every period between it
      and today is due again -- from the statement's own date, which is usually mid-cycle and so a
      short first period. Doing it here means the committed balance is the settled one: there is no
      window in which the database holds "the statement plus a month of superseded interest",
      which is what the post-commit version left behind whenever its swallowed call failed.
    */
    /*
      A period that STRADDLES the statement is gone: the statement covers part of it and is the
      authority for that part, so the cycle is re-cut from the statement's own date. Those rows are
      deleted rather than left, because the partial unique index on (item, period_end) would
      otherwise silently refuse the short period that replaces them -- and the household would end
      up with the superseded figure and no sign of it.

      Periods entirely BEFORE the statement are untouched history; periods entirely after cannot
      exist yet. This is the one place a posting is ever removed, and only a person entering a
      statement can cause it.
    */
    tx.delete(loanPostings)
      .where(
        and(
          eq(loanPostings.itemId, input.itemId),
          lt(loanPostings.periodStart, input.asOfDate),
          gt(loanPostings.periodEnd, input.asOfDate),
        ),
      )
      .run();

    postDueInterest(input.itemId, todayIso(at), { tx, actorUserId: input.actorUserId, at });

    const { balance } = recomputeBalance(tx, input.itemId, item.direction, input.balanceCents);
    // An older statement entered after a newer one must not drag the anchor stamp backwards: the
    // newest by date still governs, and debtOverTime reads this column as its known/unknown wall.
    const isNewest =
      tx
        .select({ asOfDate: loanAnchors.asOfDate })
        .from(loanAnchors)
        .where(and(eq(loanAnchors.itemId, input.itemId), isNull(loanAnchors.retractedAt)))
        .orderBy(desc(loanAnchors.asOfDate), desc(loanAnchors.id))
        .limit(1)
        .get()?.asOfDate === input.asOfDate;
    tx.update(warrantyItems)
      .set(
        isNewest
          ? { currentBalanceCents: balance, balanceUpdatedAt: input.asOfDate + 'T00:00:00.000Z' }
          : { currentBalanceCents: balance },
      )
      .where(eq(warrantyItems.id, input.itemId))
      .run();

    return { balanceCents: balance, anchorId };
  });

  return settled;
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

export function listRateHistory(itemId: number): RateInForce[] {
  return getDb()
    .select({
      effectiveFrom: loanRateHistory.effectiveFrom,
      rateBps: loanRateHistory.rateBps,
      basis: loanRateHistory.basis,
    })
    .from(loanRateHistory)
    .where(eq(loanRateHistory.itemId, itemId))
    .orderBy(asc(loanRateHistory.effectiveFrom), asc(loanRateHistory.id))
    .all();
}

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
 * that counts, so a rate filed before the one there is now would run up to it and quietly stop.
 */
export function rateStartRefusal(itemId: number, effectiveFrom: string): string | null {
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

/** Everything the pure engine needs, read in one place so the reader and the writer cannot diverge. */
function ledgerFacts(
  tx: ReturnType<typeof getDb>,
  itemId: number,
  today: string,
): { input: LedgerInput; direction: LoanDirection } | null {
  const item = tx
    .select({
      purchaseDate: warrantyItems.purchaseDate,
      principalCents: warrantyItems.principalCents,
      postingDay: warrantyItems.postingDay,
      direction: warrantyItems.loanDirection,
      basis: warrantyItems.interestRateBasis,
    })
    .from(warrantyItems)
    .where(eq(warrantyItems.id, itemId))
    .get();
  // No basis means the rate was typed under a promise that nothing would be computed from it (D2).
  if (!item || item.basis === null) return null;

  const anchor = tx
    .select({ asOfDate: loanAnchors.asOfDate, balanceCents: loanAnchors.balanceCents })
    .from(loanAnchors)
    // A withdrawn statement no longer governs: the one before it does (review A3).
    .where(and(eq(loanAnchors.itemId, itemId), isNull(loanAnchors.retractedAt)))
    .orderBy(desc(loanAnchors.asOfDate), desc(loanAnchors.id))
    .limit(1)
    .get();
  // Nothing has ever been confirmed, so there is no figure to estimate forward from.
  if (anchor === undefined) return null;

  /*
    Movements in the loan's OWN frame, dated by the TRANSACTION (the v1.25.0 rule). loanSignedDelta
    is applied here so the engine never learns which way the loan points -- ruling P4, which is also
    why the literal stays out of ledger.ts.
  */
  const movements = tx
    .select({
      date: transactions.date,
      appliedCents: loanPayments.appliedCents,
      txnAmountCents: transactions.amountCents,
    })
    .from(loanPayments)
    .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
    .where(and(eq(loanPayments.itemId, itemId), gt(transactions.date, anchor.asOfDate)))
    .orderBy(asc(transactions.date), asc(loanPayments.id))
    .all()
    .map((row) => ({
      date: row.date,
      amountCents: loanSignedDelta(item.direction, row.txnAmountCents < 0 ? -row.appliedCents : row.appliedCents),
    }));

  const stored = tx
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
    /*
      BY PERIOD START, not period end. A statement supersedes every period that BEGAN before it --
      including a correction, whose periodStart names the period it corrects rather than the day it
      was found. Filtering on periodEnd meant an adjustment dated today survived a statement dated
      last week and was counted a second time on top of it (review A1).
    */
    .where(and(eq(loanPostings.itemId, itemId), gte(loanPostings.periodStart, anchor.asOfDate)))
    .orderBy(asc(loanPostings.periodEnd), asc(loanPostings.id))
    .all();

  const history = tx
    .select({
      effectiveFrom: loanRateHistory.effectiveFrom,
      rateBps: loanRateHistory.rateBps,
      basis: loanRateHistory.basis,
    })
    .from(loanRateHistory)
    .where(eq(loanRateHistory.itemId, itemId))
    .orderBy(asc(loanRateHistory.effectiveFrom), asc(loanRateHistory.id))
    .all();

  /*
    THE ITEM'S OWN COLUMNS ARE THE FALLBACK, and this is load-bearing rather than defensive.

    rateOn returns null before the first history row, and a period with no rate charges nothing --
    so a loan that has a basis and an empty history would silently stop earning interest, with no
    error and nothing on screen to say why. Migration 0026 backfills a row for every loan that had
    a basis at upgrade time, but a row can still be missing: a database restored from an older
    backup, a basis set outside the form, a history deleted.

    warranty_items.interest_rate_bps and .interest_rate_basis are the CURRENT truth by design, so
    reading them here is not a guess. Dated from the statement, because that is the earliest point
    anything is estimated from.
  */
  if (history.length === 0) {
    const rateBps = tx
      .select({ rateBps: warrantyItems.interestRateBps })
      .from(warrantyItems)
      .where(eq(warrantyItems.id, itemId))
      .get()?.rateBps;
    /*
      A MISSING rate is not a rate of zero (review A7). `?? 0` turned "we do not know what this
      loan costs" into the positive claim that it costs nothing, and that claim was then written
      into closed periods, where it stays. No rate, no ledger: the screen says the rate is missing
      and the sweep posts nothing, which is recoverable. A rate somebody actually typed as 0 is a
      different statement and still computes.
    */
    if (rateBps === null || rateBps === undefined) return null;
    history.push({ effectiveFrom: anchor.asOfDate, rateBps, basis: item.basis });
  }

  return {
    direction: item.direction,
    input: {
      startDate: anchor.asOfDate,
      startBalanceCents: anchor.balanceCents,
      principalCents: item.principalCents,
      postingDay: postingDayFor(item.purchaseDate, item.postingDay),
      rateHistory: history,
      movements,
      stored,
      today,
    },
  };
}

/**
 * The ledger for a loan, or null when it has no basis or has never been anchored -- or (v1.64.1)
 * when the viewer cannot open the loan (getWarrantyItem). Its payment rows read `Payment`, never the
 * bank text of the transaction behind them.
 */
export function loanLedger(itemId: number, today: string, viewer: Viewer, options: { days?: boolean } = {}): Ledger | null {
  if (getWarrantyItem(itemId, viewer) === null) return null;
  const facts = ledgerFacts(getDb(), itemId, today);
  return facts === null ? null : buildLedger(facts.input, options);
}

/**
 * P2. Write down every closed period that has none, and settle any correction the stored rows need.
 *
 * Idempotent, because it is called from everywhere: the nightly sweep, the boot catch-up, a payment
 * being linked or unlinked, a rate change, a reconcile. The engine decides what is missing by
 * comparing periods to rows, so calling this twice in a second writes once.
 *
 * It never writes current_balance_cents itself -- it calls recomputeBalance, which stays the single
 * writer of that column (guard G3).
 */
export function postDueInterest(
  itemId: number,
  today: string,
  opts: { actorUserId?: number | null; at?: Date; collect?: PostedLoan[]; tx?: ReturnType<typeof getDb> } = {},
): { posted: StoredPosting[]; adjusted: StoredPosting | null } {
  const stamp = nowIso(opts.at ?? new Date());
  /*
    An OPTIONAL transaction handle, so a caller that must be atomic with its own write (setLoanAnchor)
    can hand one down. better-sqlite3 nests through savepoints, so the earlier note here claiming a
    nested db.transaction would deadlock was wrong -- and the cost of believing it was a reconcile
    that committed a balance it already knew to be too high, then corrected it afterwards in a call
    whose failure was swallowed (review A2).
  */
  const run = (tx: ReturnType<typeof getDb>) => {
    const facts = ledgerFacts(tx, itemId, today);
    if (facts === null) return { posted: [], adjusted: null };

    let ledger = buildLedger(facts.input);

    /*
      THE RE-CUT (2026-09-20). A payment dated inside a period that has already been posted makes
      that row, and every row after it, a statement about a balance that is no longer true. Until
      now those rows were left standing and the difference was swept into dated corrections, so a
      household entering a year of payments by hand ended up with a ledger whose interest charges
      could not be reproduced from the balances printed beside them.

      Rows the app worked out itself are estimates, and an estimate can be made again. So they are
      deleted and the periods posted fresh. TWO BOUNDS, and both matter:

        - recutFromPeriodStart: nothing before the period that actually changed is touched.
        - facts.input.startDate, which IS the newest statement's date (ledgerFacts reads the anchor
          into it): a figure a person confirmed against a real statement is never deleted. This is
          the fourth reader of the period-START wall, and it filters the same way the other three
          do -- on periodStart, so a correction dated today whose periodStart names last month goes
          with the period it corrects.

      One pass, never a loop: after the delete those periods have no stored row at all, so the
      rebuilt ledger finds nothing left to mismatch against and proposes them as ordinary postings.
    */
    if (ledger.recutFromPeriodStart !== null) {
      tx.delete(loanPostings)
        .where(
          and(
            eq(loanPostings.itemId, itemId),
            gte(loanPostings.periodStart, ledger.recutFromPeriodStart),
            gte(loanPostings.periodStart, facts.input.startDate),
          ),
        )
        .run();
      const afterCut = ledgerFacts(tx, itemId, today);
      if (afterCut === null) return { posted: [], adjusted: null };
      ledger = buildLedger(afterCut.input);
    }

    if (ledger.duePostings.length === 0 && ledger.dueAdjustment === null) {
      return { posted: [] as StoredPosting[], adjusted: null as StoredPosting | null };
    }

    const write = (row: StoredPosting) =>
      tx
        .insert(loanPostings)
        .values({
          itemId,
          kind: row.kind,
          periodStart: row.periodStart,
          periodEnd: row.periodEnd,
          openingCents: row.openingCents,
          interestCents: row.interestCents,
          paymentsCents: row.paymentsCents,
          advancesCents: row.advancesCents,
          closingCents: row.closingCents,
          rateBps: row.rateBps,
          basis: row.basis,
          averageDailyBalanceCents: row.averageDailyBalanceCents,
          note: row.note,
          createdAt: stamp,
          createdByUserId: opts.actorUserId ?? null,
        })
        // Two callers racing on the same period (a payment landing as the nightly sweep runs) must
        // not produce two rows. The partial unique index makes the second a no-op.
        .onConflictDoNothing()
        .run();

    for (const row of ledger.duePostings) write(row);
    if (ledger.dueAdjustment !== null) write(ledger.dueAdjustment);

    const item = tx
      .select({ direction: warrantyItems.loanDirection, balance: warrantyItems.currentBalanceCents })
      .from(warrantyItems)
      .where(eq(warrantyItems.id, itemId))
      .get();
    if (item) {
      const { balance } = recomputeBalance(tx, itemId, item.direction, item.balance ?? 0);
      tx.update(warrantyItems).set({ currentBalanceCents: balance }).where(eq(warrantyItems.id, itemId)).run();
    }

    return { posted: ledger.duePostings, adjusted: ledger.dueAdjustment };
  };

  const written = opts.tx === undefined ? getDb().transaction(run) : run(opts.tx);

  /*
    N2. One line per LOAN, not per period: catching up three missed months is one thing that
    happened, not three. And when a sweep is running, the lines are collected so the whole sweep
    sends one message -- five loans posting on the same night is one message naming five, which is
    the 2026-09-09 ruling about coming_due applied to this event.
  */
  if (written.posted.length > 0 || written.adjusted !== null) {
    const line = postedLine(itemId, written);
    if (line !== null) {
      if (opts.collect !== undefined) opts.collect.push(line);
      else announce([line], opts.at ?? new Date());
    }
  }
  return written;
}

/** What one loan did in this call, as the single line N2 puts in the message. */
function postedLine(
  itemId: number,
  written: { posted: StoredPosting[]; adjusted: StoredPosting | null },
): PostedLoan | null {
  const item = getDb()
    .select({
      name: warrantyItems.name,
      ownerUserId: warrantyItems.ownerUserId,
      balance: warrantyItems.currentBalanceCents,
    })
    .from(warrantyItems)
    .where(eq(warrantyItems.id, itemId))
    .get();
  if (!item) return null;
  const rows = [...written.posted, ...(written.adjusted === null ? [] : [written.adjusted])];
  const newest = rows.reduce((best, row) => (row.periodEnd > best.periodEnd ? row : best));
  return {
    itemId,
    itemName: item.name,
    ownerUserId: item.ownerUserId,
    // The whole catch-up, summed: what this loan charged since anyone last looked.
    interestCents: rows.reduce((total, row) => total + row.interestCents, 0),
    balanceCents: item.balance ?? newest.closingCents,
    periodEnd: newest.periodEnd,
    adjusted: written.adjusted !== null,
  };
}

function announce(lines: PostedLoan[], at: Date): void {
  try {
    raiseInterestPosted({ posted: lines, at });
  } catch (error) {
    console.error('[loans] could not announce a posting', error);
  }
}

/**
 * P3. Every loan that has a basis, in one sweep. The nightly job and the boot catch-up both call
 * this, so a machine that was switched off for a month posts the month it missed.
 */
export function postAllDueInterest(
  today: string,
  at: Date = new Date(),
): { items: number; posted: number; adjusted: number; failed: number } {
  const ids = getDb()
    .select({ id: warrantyItems.id })
    .from(warrantyItems)
    .where(isNotNull(warrantyItems.interestRateBasis))
    .all();

  let items = 0;
  let posted = 0;
  let adjusted = 0;
  let failed = 0;
  // Collected rather than sent one at a time: the sweep is one event, however many loans it touched.
  const lines: PostedLoan[] = [];
  for (const { id } of ids) {
    /*
      PER ITEM. One loan with a corrupt date used to throw out of the loop, so every loan after it
      silently stopped posting and the nightly job logged a single line (review A4). A failure is
      counted and reported instead.
    */
    try {
      const result = postDueInterest(id, today, { at, collect: lines });
      if (result.posted.length > 0 || result.adjusted !== null) items += 1;
      posted += result.posted.length;
      if (result.adjusted !== null) adjusted += 1;
    } catch (error) {
      failed += 1;
      console.error('[loans] could not post due interest for item ' + id, error);
    }
  }
  if (lines.length > 0) announce(lines, at);
  return { items, posted, adjusted, failed };
}

/**
 * A3. Withdraw a statement.
 *
 * A statement typed with the wrong year could not be undone: the newest as_of_date governs, the
 * table is append-only, and entering the right one does not help because the right one is older and
 * never wins. The balance sat on a figure nobody meant, every payment was zeroed behind its wall,
 * and the only route back was direct SQL.
 *
 * The row is kept -- this app does not forget what somebody entered, and the reconciliation history
 * is a record of what was seen -- but every balance read skips it, so the statement before it takes
 * over. The postings that ran from the withdrawn date are re-cut on the way out.
 */
export function retractLoanAnchor(input: { anchorId: number; itemId: number; actorUserId: number | null; at?: Date }): boolean {
  const at = input.at ?? new Date();
  const stamp = nowIso(at);
  const itemId = getDb().transaction((tx) => {
    const row = tx
      .select({ itemId: loanAnchors.itemId, asOfDate: loanAnchors.asOfDate, retractedAt: loanAnchors.retractedAt })
      .from(loanAnchors)
      // v1.58.1: the anchor must belong to the item the caller was cleared to act on.
      .where(and(eq(loanAnchors.id, input.anchorId), eq(loanAnchors.itemId, input.itemId)))
      .get();
    if (!row || row.retractedAt !== null) return null;

    tx.update(loanAnchors).set({ retractedAt: stamp }).where(eq(loanAnchors.id, input.anchorId)).run();
    // Anything posted from the withdrawn statement forward described a cycle cut at a date that no
    // longer means anything, so it goes and the sweep below re-cuts it from the statement that now
    // governs. Postings before it are untouched history.
    tx.delete(loanPostings)
      .where(and(eq(loanPostings.itemId, row.itemId), gte(loanPostings.periodStart, row.asOfDate)))
      .run();

    const item = tx
      .select({ direction: warrantyItems.loanDirection, balance: warrantyItems.currentBalanceCents })
      .from(warrantyItems)
      .where(eq(warrantyItems.id, row.itemId))
      .get();
    if (item) {
      postDueInterest(row.itemId, todayIso(at), { tx, actorUserId: input.actorUserId, at });
      const { balance } = recomputeBalance(tx, row.itemId, item.direction, item.balance ?? 0);
      tx.update(warrantyItems).set({ currentBalanceCents: balance }).where(eq(warrantyItems.id, row.itemId)).run();
    }
    return row.itemId;
  });
  return itemId !== null;
}

/**
 * P4. Bring a loan's postings up to date after something changed underneath them.
 *
 * Called AFTER the caller's own transaction has committed, never inside it: postDueInterest opens
 * one of its own, and nesting would deadlock better-sqlite3. It is also deliberately swallowed --
 * a payment must still link, and an import must still finish, if posting interest fails. The next
 * nightly sweep picks it up.
 */
function postAfterChange(itemId: number, at: Date): void {
  try {
    postDueInterest(itemId, todayIso(at), { at });
  } catch (error) {
    // A LedgerRangeError here means a corrupt date on THIS loan; every other loan is unaffected and
    // the payment that triggered this has already been linked. Log and carry on (review A4).
    console.error('[loans] could not post due interest for item', itemId, error);
  }
}

/**
 * N5. Announce a loan that has just reached zero.
 *
 * Takes the balance BEFORE and reads the one after, so it can tell "just cleared" from "was
 * already clear" -- a payment against a loan sitting at zero is not a payoff. The direction is
 * passed through to the renderer, which owns the wording; this file still never spells it (P4).
 */
function announceIfPaidOff(itemId: number, before: number | null, at: Date): void {
  try {
    if (before === null || before <= 0) return;
    const item = getDb()
      .select({
        name: warrantyItems.name,
        balance: warrantyItems.currentBalanceCents,
        ownerUserId: warrantyItems.ownerUserId,
        direction: warrantyItems.loanDirection,
      })
      .from(warrantyItems)
      .where(eq(warrantyItems.id, itemId))
      .get();
    if (!item || item.balance !== 0) return;
    raiseLoanPaidOff({
      itemId,
      itemName: item.name,
      ownerUserId: item.ownerUserId,
      direction: item.direction,
      at,
    });
  } catch (error) {
    console.error('[loans] could not announce a paid-off loan', error);
  }
}

/** Linked movements dated after one statement and up to and including the next. */
function movementsBetween(
  tx: ReturnType<typeof getDb>,
  itemId: number,
  afterDate: string,
  throughDate: string,
): { appliedCents: number; txnAmountCents: number }[] {
  return tx
    .select({ appliedCents: loanPayments.appliedCents, txnAmountCents: transactions.amountCents })
    .from(loanPayments)
    .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
    .where(
      and(
        eq(loanPayments.itemId, itemId),
        gt(transactions.date, afterDate),
        lte(transactions.date, throughDate),
      ),
    )
    .all();
}

/**
 * Item 6 (v1.21.0 backlog): the explicit repair action the backlog required -- "there must be a
 * route back" -- for a loan whose current_balance_cents predates this fix and is already wrong.
 * Reuses recomputeBalance exactly as link() now does, just invoked over the whole ledger on
 * demand instead of triggered by inserting one more row: existing loans self-heal only as NEW
 * activity touches them, so a loan with no reason to get a new link soon needs a way back that
 * does not require deleting and recreating it, which is the thing the report actually had to do.
 *
 * Does not touch balance_updated_at (MUST-11.8): this recomputes what the payments already on
 * record imply, in the order they actually happened -- it is not a person typing a new number.
 */
export function recomputeLoanBalance(itemId: number): { balanceCents: number } {
  return getDb().transaction((tx) => {
    const item = tx
      .select({ balance: warrantyItems.currentBalanceCents, direction: warrantyItems.loanDirection })
      .from(warrantyItems)
      .where(eq(warrantyItems.id, itemId))
      .get();
    if (!item) throw new Error('That loan no longer exists.');
    if (item.balance === null) throw new Error('This loan has no balance being tracked yet.');

    const { balance } = recomputeBalance(tx, itemId, item.direction, item.balance);
    tx.update(warrantyItems)
      .set({ currentBalanceCents: balance })
      .where(eq(warrantyItems.id, itemId))
      .run();
    return { balanceCents: balance };
  });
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
    return getDb().transaction((tx) => {
      const rules = activeRules(tx);
      if (rules.length === 0) return 0; // the loans-side dormancy bail
      const balances = new Map(rules.map((rule) => [rule.itemId, rule.balanceCents]));
      // v1.14.0 (spec BU, ruling P4): the running balance below moves the way the LOAN moves,
      // not the way the account does, so the sign flip needs each item's own direction on hand.
      const directions = new Map(rules.map((rule) => [rule.itemId, rule.direction]));
      const linked = alreadyLinked(tx, txnIds);
      // C10: the loans this batch actually wrote a row against, replayed once each at the end.
      const touched = new Set<number>();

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

        if (!linkRow(tx, { txnId: txn.id, itemId: match.itemId, signedAmountCents: txn.amountCents, source: 'rule', at: stamp })) {
          continue;
        }
        touched.add(match.itemId);
        linked.add(txn.id);
        created += 1;
      }

      /*
        ONE REPLAY PER LOAN, after every row is in (review C10).

        Item 6 (v1.21.0 backlog) established that the balance is REPLACED by a full chronological
        replay rather than advanced by a running delta -- that still holds, and is what makes this
        safe: the replay reads the whole ledger from the statement forward, so it does not care how
        many rows arrived since the last one. Doing it per row was therefore quadratic work for an
        answer only the last pass could give.
      */
      for (const itemId of touched) {
        const balance = balances.get(itemId);
        if (balance === null || balance === undefined) continue;
        replayAndStore(tx, itemId, directions.get(itemId) ?? 'owed', balance);
      }
      return created;
    });
  } catch (error) {
    console.error('[loans] matcher failed', error);
    if (report) report.failed = true;
    return 0;
  }
}

/**
 * MUST-13.9 / MUST-13.10: the opt-in historical pass. Scans transactions with
 * date >= addDaysIso(today, -LOAN_BACKFILL_DAYS) (served by transactions_date_idx), applies
 * the same matching and clamping rules, and stops after LOAN_BACKFILL_MAX links. One
 * transaction, and it reports both the count and the total applied so a mistake is visible
 * immediately rather than discovered a month later.
 */
export function backfillLoanRule(
  ruleId: number,
  opts: { days?: number; max?: number; at?: Date } = {},
): { linked: number; appliedCents: number } {
  const at = opts.at ?? new Date();
  const since = addDaysIso(todayIso(at), -(opts.days ?? LOAN_BACKFILL_DAYS));
  const cap = opts.max ?? LOAN_BACKFILL_MAX;
  try {
    const stamp = nowIso(at);
    return getDb().transaction((tx) => {
      // v1.12.0: backfill stays loan-only (design doc, Component 5) -- a bill ruleId is simply
      // not found here, same "no link, no error" shape as every other dormant-rule case.
      const rule = activeRules(tx).find((candidate) => candidate.ruleId === ruleId && candidate.kind === 'loan');
      if (rule === undefined) return { linked: 0, appliedCents: 0 };
      // activeRules' WHERE clause requires a non-null balance for every loan-kind row it
      // returns, so this is never actually null; the fallback only satisfies the type after
      // ActiveRule.balanceCents was widened to number | null for the bill branch.
      const anchoredBalance = rule.balanceCents ?? 0;

      const rows = tx
        .select({
          id: transactions.id,
          accountId: transactions.accountId,
          amountCents: transactions.amountCents,
        })
        .from(transactions)
        .where(
          and(
            gte(transactions.date, since),
            eq(transactions.isTransfer, false),
            sql`${transactions.amountCents} < 0`,
            sql`instr(${transactions.normalizedMerchant}, ${rule.merchantContains}) > 0`,
            rule.accountId === null ? sql`1 = 1` : eq(transactions.accountId, rule.accountId),
            rule.ownerScopeId === null ? sql`1 = 1` : soleOwnerClause(rule.ownerScopeId),
            sql`not exists (select 1 from ${loanPayments} lp where lp.txn_id = ${transactions.id})`,
          ),
        )
        .orderBy(asc(transactions.date), asc(transactions.id))
        .limit(cap)
        .all();

      const linkedTxnIds: number[] = [];
      for (const row of rows) {
        // The query above already filters to amount_cents < 0 (an outgoing transaction, same
        // rule as applyPaymentMatchers -- ruling P8), so row.amountCents is always negative here.
        if (linkRow(tx, { txnId: row.id, itemId: rule.itemId, signedAmountCents: row.amountCents, source: 'rule', at: stamp })) {
          linkedTxnIds.push(row.id);
        }
      }
      if (linkedTxnIds.length === 0) return { linked: 0, appliedCents: 0 };

      /*
        C10, and a more honest total besides. Every row goes in, then the loan is replayed once and
        each row's share is read out of that one answer -- so what is reported is what the FINISHED
        backfill applied, in true date order, rather than a sum of intermediate figures that an
        older payment arriving later could change. Ruling P4: the loan's own direction, not the
        account's.
      */
      const { appliedByTxnId } = replayAndStore(tx, rule.itemId, rule.direction, anchoredBalance);
      const appliedTotal = linkedTxnIds.reduce((total, txnId) => total + (appliedByTxnId.get(txnId) ?? 0), 0);
      return { linked: linkedTxnIds.length, appliedCents: appliedTotal };
    });
  } catch (error) {
    console.error('[loans] backfill failed', error);
    return { linked: 0, appliedCents: 0 };
  }
}

/**
 * Item 13 (v1.21.0 backlog): "set display_description automatically... with its OWN
 * display_source value ('loan'), distinct from 'manual' and 'rename'."
 *
 * v1.31.0 R-03 / ruling R24: precedence is no longer MIRRORED here from applyRenameRules'
 * docblock -- it is READ from DISPLAY_SOURCE_PRECEDENCE (src/lib/display-source.ts), the one
 * definition both writers of display_description now consult. The old copy said it mirrored
 * applyRenameRules' rule and did not: each refused only 'manual', so each overwrote the other and
 * the label a row showed depended on which pass ran last. The order is manual > loan > rename >
 * unset, so this function may write over a rename (a bulk text-matched preference) and over its
 * own earlier loan label, and never over 'manual' (a name a person typed for THIS row).
 *
 * Still a narrow, argued exception to MUST-13.2's transactions-table boundary -- see the docblock
 * at the top of this file. src/lib/display-source.ts is pure, DB-free and imports nothing, so
 * consulting it does not widen what this file reaches for (engine.ts stays un-imported here:
 * engine.ts imports THIS file, so the dependency only runs one way).
 */
function applyLoanDescription(
  tx: ReturnType<typeof getDb>,
  txnId: number,
  itemName: string,
  direction: LoanDirection,
  signedAmountCents: number,
  at: string,
): boolean {
  const row = tx.select({ displaySource: transactions.displaySource }).from(transactions).where(eq(transactions.id, txnId)).get();
  if (row === undefined || !displaySourceMayWrite('loan', row.displaySource)) return false;
  tx.update(transactions)
    .set({ displayDescription: loanTransactionName(direction, itemName, signedAmountCents), displaySource: 'loan', updatedAt: at })
    .where(eq(transactions.id, txnId))
    .run();
  return true;
}

/**
 * Item 13 (v1.21.0 backlog): "Unlinking must REVERT the description, exactly as deleting a rename
 * rule does" -- applyRenameRules' own "clear only what THIS source set" rule, copied for
 * display_source = 'loan' rather than 'rename'. A row this file never labelled (display_source is
 * null, 'manual' or 'rename') is left exactly as it was; only a row THIS file set is handed back
 * to raw, the same way clearing a rename rule hands a row back to the bank's own wording pending
 * whatever the rules engine next decides for it.
 *
 * v1.31.0 R-03: "pending whatever the rules engine next decides" is now IMMEDIATE rather than
 * whenever some unrelated pass next runs -- unassignFromLoanAction calls applyRenameRules for the
 * unlinked id straight after this. The call is in the action, not here, so this file still never
 * reaches into the categorization engine (MUST-13.2 boundary, top of this file).
 */
function revertLoanDescription(tx: ReturnType<typeof getDb>, txnId: number, at: string): void {
  const row = tx.select({ displaySource: transactions.displaySource }).from(transactions).where(eq(transactions.id, txnId)).get();
  if (row === undefined || row.displaySource !== 'loan') return;
  tx.update(transactions).set({ displayDescription: null, displaySource: null, updatedAt: at }).where(eq(transactions.id, txnId)).run();
}

/**
 * v1.31.0 finding B-1: re-derives this file's own label for a row that still has a manual loan
 * link, for the one caller that can legitimately take that label away -- the clear branch of
 * setTransactionDisplayName (src/lib/categorize/engine.ts).
 *
 * WHY IT HAS TO EXIST. Clearing a hand-typed name hands the row DOWN the precedence order
 * (DISPLAY_SOURCE_PRECEDENCE, src/lib/display-source.ts), and the step below 'manual' is 'loan',
 * not 'rename'. The clear branch used to null both columns and call applyRenameRules straight
 * afterwards, so a live loan payment came back wearing the merchant's name -- and unlinking could
 * not repair it, because revertLoanDescription above only clears a row still labelled 'loan'. The
 * household's only route back was to unlink and re-link, with nothing on screen to suggest it.
 *
 * WHY ONLY A `source = 'manual'` LINK. assignTransactionToLoan is the ONLY path that labels a row
 * at all -- the rule and backfill paths link without labelling (see link(), which writes no
 * description) -- so restoring from any live link would INVENT a label the row never carried and
 * make an unrelated clear look like it had labelled the row itself. The newest manual link wins,
 * which is exactly what the row was showing before the clear: each assign overwrites the last
 * one's label.
 *
 * WHY HERE RATHER THAN IN engine.ts. The label text and the precedence gate are already used in
 * this file; rebuilding either at the caller would be a second copy of this file's own answer,
 * which is the defect ruling R24 exists to stop. engine.ts already imports this module, so the
 * dependency runs the way it already ran.
 *
 * v2.1.0: a transaction on a loan by a part of it never carries a loan's name, so there is none to
 * bring back.
 *
 * Returns whether a label was written -- a caller that has just cleared a row should be able to
 * say which source now owns it rather than assume.
 */
export function restoreLoanDescription(txnId: number, at?: Date): boolean {
  const stamp = nowIso(at);
  return getDb().transaction((tx) => {
    if (loanOfAPart(tx, txnId) !== null) return false;
    const link = tx
      .select({
        itemName: warrantyItems.name,
        direction: warrantyItems.loanDirection,
        amountCents: transactions.amountCents,
      })
      .from(loanPayments)
      .innerJoin(warrantyItems, eq(warrantyItems.id, loanPayments.itemId))
      .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
      .where(and(eq(loanPayments.txnId, txnId), eq(loanPayments.source, 'manual')))
      .orderBy(desc(loanPayments.id))
      .limit(1)
      .get();
    if (link === undefined) return false;
    return applyLoanDescription(tx, txnId, link.itemName, link.direction, link.amountCents, stamp);
  });
}

/**
 * MUST-13.11: the same insert-and-decrement as the rule path, with source 'manual' and two
 * differences: it does NOT skip a transaction that already has a link to a DIFFERENT loan
 * (MUST-11.16: a combined payment is legitimate), and it does NOT require the transaction
 * to be negative, because a household may want a loan disbursement or an adjustment on the
 * record. It still refuses a transaction already linked to THIS loan; the unique index makes
 * that a no-op, reported as linked: false.
 */
/**
 * REVIEW D2/D3/D4/D10. Can this viewer act on this pairing?
 *
 * Three actions reached these primitives with no ownership check at all -- one of them called
 * getTransaction and threw the answer away -- so any signed-in member could move any loan's balance
 * by posting two integers. The docblock above assignTransactionToLoan said warranty items were
 * household-shared and any signed-in user could link to any of them; that was true when written and
 * stopped being true in v1.13.0, when ruling R2 gave a self-visibility member a scope of their own.
 *
 * The gate lives HERE rather than in each action, because an action that forgets is exactly the
 * defect the review found three times. Both halves are checked: the transaction, whose amount is a
 * private figure, and the loan, whose balance is a more private one.
 *
 * OUT OF SCOPE READS AS ABSENT, which is getTransaction's own documented convention: the callers
 * below refuse with the same words they already used for a row that genuinely does not exist, so
 * nothing here says whether it does.
 *
 * Background machinery -- the rule matcher, the import sweep, the scheduler -- passes
 * HOUSEHOLD_VIEWER, which ownerScope resolves to no restriction. There is no person behind those
 * calls and no screen to protect, the same reasoning listLoans' own docblock gives.
 */
function visibleToViewer(txnId: number, itemId: number, viewer: Viewer): { txn: boolean; item: boolean } {
  return { txn: getTransaction(txnId, viewer) !== null, item: getWarrantyItem(itemId, viewer) !== null };
}

export function assignTransactionToLoan(input: { txnId: number; itemId: number; viewer: Viewer; at?: Date }): {
  linked: boolean;
  appliedCents: number;
} {
  const visible = visibleToViewer(input.txnId, input.itemId, input.viewer);
  // The same two sentences the checks inside the transaction below already use.
  if (!visible.txn) throw new Error('That transaction no longer exists.');
  if (!visible.item) throw new Error('That loan no longer exists.');

  const at = input.at ?? new Date();
  const stamp = nowIso(at);
  const before = balanceOfItem(input.itemId);
  const outcome = getDb().transaction((tx) => {
    const txn = tx
      .select({ amountCents: transactions.amountCents })
      .from(transactions)
      .where(eq(transactions.id, input.txnId))
      .get();
    if (!txn) throw new Error('That transaction no longer exists.');

    const item = tx
      .select({ balance: warrantyItems.currentBalanceCents, direction: warrantyItems.loanDirection, name: warrantyItems.name })
      .from(warrantyItems)
      .where(eq(warrantyItems.id, input.itemId))
      .get();
    if (!item) throw new Error('That loan no longer exists.');

    // v1.12.1 (item T / MON-2, ruling P4). Ruling P4 chose the refusal over the weaker option of
    // feeding the bill leg into the over-link WARNING: the rule path already refuses this exact
    // situation, and a warning that appears after the balance has already moved is not the same
    // guarantee. assignToLoanAction's existing generic `catch (error) { return { error:
    // error.message } }` (src/app/(app)/transactions/actions.ts) already surfaces this without any
    // change there. MUST-11.16 is untouched: a transaction may still be assigned to a SECOND loan,
    // because a combined payment is legitimate. Only the cross-table case is refused.
    if (paymentLinksForTransaction(input.txnId).bills > 0) {
      throw new Error('That transaction already pays a bill installment. Unmark that installment first.');
    }
    // v2.1.0. In full or by its parts, never both: the same money would be on the loan twice.
    const partOf = loanOfAPart(tx, input.txnId);
    if (partOf !== null) throw new Error(countsInPartError(partOf));

    if (txn.amountCents === 0) throw new Error('A zero-amount transaction cannot be a loan payment.');
    moveOpening(tx, input.itemId, input.txnId, openingSeed(item.direction, txn.amountCents));
    // F1 ruling: manual assign supports BOTH signs. A negative txn decrements the balance
    // (a payment), a positive one increments it (a disbursement or an adjustment) -- for an
    // OWED loan. v1.14.0 (ruling P8): this is the ONLY path an incoming repayment on a LENT
    // loan can take today -- applyPaymentMatchers' rules only ever match outgoing money.
    // NEW-2 fix-round: item.balance is passed through UNCOALESCED -- `?? 0` here used to
    // treat "unknown balance" as "zero balance", see link()'s docblock.
    const result = link(tx, {
      txnId: input.txnId,
      itemId: input.itemId,
      signedAmountCents: txn.amountCents,
      balanceCents: item.balance,
      source: 'manual',
      at: stamp,
      direction: item.direction,
    });
    if (result === null) return { linked: false, appliedCents: 0 };
    // Item 13: label the row for what it is, whether or not this specific link moved the
    // balance -- the linkage itself is the fact being described, not the delta.
    applyLoanDescription(tx, input.txnId, item.name, item.direction, txn.amountCents, stamp);
    return { linked: true, appliedCents: result.appliedCents };
  });

  // P4. A payment changes what the period cost, so the ledger catches up at once rather than
  // waiting for 2am -- which is what makes the figure on screen right the moment money is assigned.
  if (outcome.linked) {
    postAfterChange(input.itemId, at);
    announceIfPaidOff(input.itemId, before, at);
  }
  return outcome;
}

/** The stored balance, read outside any transaction. Used to spot a zero crossing (N5). */
function balanceOfItem(itemId: number): number | null {
  return (
    getDb()
      .select({ balance: warrantyItems.currentBalanceCents })
      .from(warrantyItems)
      .where(eq(warrantyItems.id, itemId))
      .get()?.balance ?? null
  );
}

/** What a loan started from a purchase opens at, so that the purchase itself leaves |amount| standing (ruling A3). */
function openingSeed(direction: LoanDirection, amountCents: number): number {
  return isLoanRepayment(direction, amountCents) ? Math.abs(amountCents) * 2 : 0;
}

/**
 * The opening figure of a loan started from a purchase is not a statement: the app worked it out for
 * that one purchase. With the purchase off the loan and nothing else on it, nothing is owed; with it
 * back on, the figure is back. A second payment, any other balance or a posting, and it stands.
 */
function moveOpening(tx: ReturnType<typeof getDb>, itemId: number, txnId: number, openingCents: number): void {
  const started = tx.select({ txnId: warrantyItems.transactionId }).from(warrantyItems).where(eq(warrantyItems.id, itemId)).get()?.txnId;
  if (started !== txnId) return;
  const [anchor, ...others] = tx
    .select({ id: loanAnchors.id, source: loanAnchors.source, balanceCents: loanAnchors.balanceCents, retractedAt: loanAnchors.retractedAt })
    .from(loanAnchors)
    .where(eq(loanAnchors.itemId, itemId))
    .limit(2)
    .all();
  if (anchor === undefined || others.length > 0 || anchor.source !== 'first-entry' || anchor.retractedAt !== null) return;
  if (anchor.balanceCents === openingCents) return;
  const otherPayment = and(eq(loanPayments.itemId, itemId), ne(loanPayments.txnId, txnId));
  if (tx.select({ id: loanPayments.id }).from(loanPayments).where(otherPayment).get() !== undefined) return;
  if (tx.select({ id: loanPostings.id }).from(loanPostings).where(eq(loanPostings.itemId, itemId)).get() !== undefined) return;
  tx.update(loanAnchors).set({ balanceCents: openingCents }).where(eq(loanAnchors.id, anchor.id)).run();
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

  // Ruling A3: seed = target - delta. link() is still the only code that moves the balance.
  const seedCents = openingSeed(input.direction, txn.amountCents);

  return getDb().transaction((): NewLoanResult => {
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
        currentBalanceCents: seedCents,
        balanceUpdatedAt: stamp, // MUST-11.7: both, or neither
        /*
          v1.48.0. The opening figure is true the day BEFORE the transaction that created the loan
          -- which is what lets that transaction then be applied. Dating it on the same day would
          put it behind the anchor wall, where a movement is recorded and deliberately not moved,
          and the loan would open at its seed with the transaction that created it doing nothing.
        */
        balanceAsOfDate: addDaysIso(txn.date, -1),
        balanceAnchorSource: 'first-entry',
        loanDirection: input.direction,
      } satisfies WarrantyInput,
      [],
      stamp,
    );
    /*
      The loan was created one statement ago by this same call, for this same person, so the viewer
      that reached here is this function's own, already used above to resolve the transaction and to
      refuse an owner the viewer may not act for. HOUSEHOLD_VIEWER would be wrong here.
    */
    const result = assignTransactionToLoan({ txnId: input.txnId, itemId, viewer, at });
    return {
      itemId,
      name,
      direction: input.direction,
      appliedCents: result.appliedCents,
      balanceAfterCents:
        seedCents + (isLoanRepayment(input.direction, txn.amountCents) ? -result.appliedCents : result.appliedCents),
    };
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
}

/** A loan whose payments changed. `paidFrom` is the balance before a payment, null when one only left it. */
export interface MovedLoan {
  itemId: number;
  paidFrom: number | null;
}

/**
 * v2.1.0. Makes these exactly the loans one transaction is on: a payment that is not in the list
 * goes, one of another size changes in place, a new one is added, and every loan that moved is
 * replayed once. For its parts and for undo, which both know the whole answer. It writes no name on
 * the transaction, and what follows a payment is settleLoans', once everything is stored.
 */
export function setPaymentsOf(input: { txnId: number; payments: readonly PaymentOnLoan[]; at: string }): MovedLoan[] {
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
      const item = tx
        .select({ balance: warrantyItems.currentBalanceCents, direction: warrantyItems.loanDirection })
        .from(warrantyItems)
        .where(eq(warrantyItems.id, itemId))
        .get();
      if (item === undefined) throw new Error('That loan no longer exists.');
      if (had !== undefined && has !== undefined && had.amountCents === has.amountCents) {
        if (had.source !== has.source) tx.update(loanPayments).set({ source: has.source }).where(eq(loanPayments.id, had.id)).run();
        continue;
      }
      const signedCents = Math.sign(txn.amountCents) * (has?.amountCents ?? 0);
      if (had === undefined) linkRow(tx, { txnId: input.txnId, itemId, signedAmountCents: signedCents, source: has!.source, at: input.at });
      else if (has === undefined) tx.delete(loanPayments).where(eq(loanPayments.id, had.id)).run();
      else tx.update(loanPayments).set({ amountCents: has.amountCents, appliedCents: 0, source: has.source }).where(eq(loanPayments.id, had.id)).run();
      moveOpening(tx, itemId, input.txnId, has === undefined ? 0 : openingSeed(item.direction, signedCents));
      if (item.balance !== null) {
        // What the old payment had moved comes off first, for a loan with no figure of its own to start from.
        const undone = had === undefined ? 0 : isLoanRepayment(item.direction, txn.amountCents) ? had.appliedCents : -had.appliedCents;
        replayAndStore(tx, itemId, item.direction, Math.max(0, item.balance + undone));
      }
      moved.push({ itemId, paidFrom: has === undefined ? null : item.balance });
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

/** What follows a payment on each of these loans: interest that is due, and the word that a loan is paid off. */
export function settleLoans(moved: readonly MovedLoan[], at: Date): void {
  for (const { itemId, paidFrom } of moved) {
    postAfterChange(itemId, at);
    announceIfPaidOff(itemId, paidFrom, at);
  }
}

/**
 * MUST-13.12: deletes the link row and restores current_balance_cents in the SAME
 * transaction. Neither operation touches balance_updated_at (MUST-11.8).
 *
 * F1 fix-round: undoes the SIGNED delta `link()` applied, recovered from the linked
 * transaction's own (immutable) sign, not from this row. A payment link (a decrement) is
 * restored by adding applied_cents back; a disbursement link (an increment) is restored by
 * subtracting it back.
 *
 * F2 fix-round: an UNKNOWN balance must stay unknown. The old `coalesce(..., 0)` fabricated
 * a balance out of NULL the moment any link was reversed; the `is not null` guard instead
 * makes the update match zero rows when the balance is already unknown, same as every other
 * read here treating NULL as "we don't track this loan's balance", not "it is zero".
 *
 * NEW-1 fix-round: the restore is clamped at zero (`max(0, ...)`), the same inexactness trade
 * the forward payment clamp already makes. Two links against one loan do not commute when the
 * balance has moved in between (a disbursement followed by a payment that clamped can leave
 * less room than the disbursement's own applied_cents), so undoing just one of them in
 * isolation can ask for a balance below zero, which used to hit the `current_balance_cents
 * >= 0` CHECK and throw a raw SqliteError instead of ever reaching a state a person could see.
 * Clamping trades perfect reconstruction for "never crash, never go negative", which is the
 * same trade every other clamp in this file already makes.
 *
 * Item 13 (v1.21.0 backlog): also reverts the display_description/display_source this file may
 * have set on assign (revertLoanDescription below), unconditionally -- unlike the balance
 * restore, this runs whether or not row.appliedCents was ever nonzero, because the LABEL
 * describes the linkage itself, not the amount it moved.
 *
 * v2.1.0: when the transaction is on the loan by its parts, those parts leave the loan too
 * (releaseLoanParts), and the split goes when nothing else divides it.
 */
export function unassignTransactionFromLoan(input: {
  txnId: number;
  itemId: number;
  viewer: Viewer;
  at?: Date;
}): boolean {
  // Nothing a viewer cannot see is linked as far as they are concerned, so this reads exactly like
  // a pairing that was never linked -- which is what the callers already say.
  const visible = visibleToViewer(input.txnId, input.itemId, input.viewer);
  if (!visible.txn || !visible.item) return false;

  const at = input.at ?? new Date();
  const stamp = nowIso(input.at);
  const removed = getDb().transaction((tx) => {
    const row = tx
      .select({
        appliedCents: loanPayments.appliedCents,
        txnAmountCents: transactions.amountCents,
        direction: warrantyItems.loanDirection,
        balanceCents: warrantyItems.currentBalanceCents,
      })
      .from(loanPayments)
      .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
      .innerJoin(warrantyItems, eq(warrantyItems.id, loanPayments.itemId))
      .where(and(eq(loanPayments.txnId, input.txnId), eq(loanPayments.itemId, input.itemId)))
      .get();
    if (!row) return false;
    releaseLoanParts({ itemId: input.itemId, txnId: input.txnId, at: stamp });
    tx.delete(loanPayments)
      .where(and(eq(loanPayments.txnId, input.txnId), eq(loanPayments.itemId, input.itemId)))
      .run();
    moveOpening(tx, input.itemId, input.txnId, 0);
    /*
      REPLAYED, not added back on (review A8).

      `current + restore` was arithmetic over a figure the postings had also moved, so a loan with
      interest written down ended up with a column the ledger did not agree with. The replay walks
      payments and postings together under one cap, which is the same walk the ledger does.

      The restore is still computed, because it seeds the replay for a loan that has never been
      anchored -- there recomputeBalance reconstructs the starting figure by undoing the rows that
      REMAIN, so it has to be handed the balance as it will stand once this row is gone. With an
      anchor the seed is ignored and the statement governs.
    */
    if (row.balanceCents !== null) {
      // v1.14.0 (ruling P4): recovered from the loan's own frame, not the account's.
      const restore = isLoanRepayment(row.direction, row.txnAmountCents) ? row.appliedCents : -row.appliedCents;
      replayAndStore(tx, input.itemId, row.direction, Math.max(0, row.balanceCents + restore));
    }
    // Item 13: revert what assignment set, regardless of whether the balance moved -- the
    // linkage is gone either way, so a label describing it must go too.
    revertLoanDescription(tx, input.txnId, stamp);
    return true;
  });

  // P4, and K3 in particular: undoing a payment inside a period that has already posted produces a
  // REVERSING adjustment here, so the ledger settles itself without anyone opening the page.
  if (removed) postAfterChange(input.itemId, at);
  return removed;
}

/**
 * MUST-13.14: called INSIDE undoImport's existing transaction, BEFORE tx.delete(transactions).
 *
 * The ON DELETE CASCADE on loan_payments.txn_id would remove the rows anyway, but a cascade
 * cannot restore a balance, so the explicit reversal must run first. Returns rows reversed.
 *
 * F1 fix-round: joins back to the (still-existing, not-yet-deleted) transaction to recover
 * each link's sign, same as unassignTransactionFromLoan, and sums SIGNED restores per item
 * before applying. A batch can legitimately reverse a payment and a disbursement on the
 * same loan in one undo.
 *
 * F2 fix-round: same "don't fabricate a balance out of NULL" guard as unassign.
 *
 * NEW-1 fix-round: same zero-clamp as unassign, and for the same reason it matters MORE
 * here: this runs inside undoImport's own transaction, and an uncaught CHECK-constraint
 * SqliteError would abort that ENTIRE transaction, rolling back the delete of every OTHER
 * sole transaction the undo was supposed to remove, not just this loan's. Clamping makes
 * that abort structurally impossible rather than merely unlikely.
 *
 * Item 13 (v1.21.0 backlog): deliberately does NOT call revertLoanDescription, unlike
 * unassignTransactionFromLoan. Every caller of this function (there is exactly one --
 * src/lib/import/commit.ts's undoImport) deletes the transaction row itself immediately
 * afterward, in the SAME enclosing transaction -- reverting a label on a row about to disappear
 * is a write with no reader ever able to see it.
 *
 * Review A8: it reports the loans it touched, because posting cannot happen here. The postings a
 * reversal invalidates have to be re-cut AFTER the enclosing transaction commits -- catchUpLoans
 * below is what the callers run -- and a caller that never asked would otherwise leave the ledger
 * counting a payment that no longer exists until the next nightly sweep.
 */
export function reverseLoanLinksForTransactions(txnIds: number[]): { reversed: number; itemIds: number[] } {
  if (txnIds.length === 0) return { reversed: 0, itemIds: [] };
  const db = getDb();
  const rows: {
    itemId: number;
    txnId: number;
    appliedCents: number;
    txnAmountCents: number;
    direction: LoanDirection;
    balanceCents: number | null;
  }[] = [];
  for (const chunk of chunkIds(txnIds)) {
    rows.push(
      ...db
        .select({
          itemId: loanPayments.itemId,
          txnId: loanPayments.txnId,
          appliedCents: loanPayments.appliedCents,
          txnAmountCents: transactions.amountCents,
          direction: warrantyItems.loanDirection,
          balanceCents: warrantyItems.currentBalanceCents,
        })
        .from(loanPayments)
        .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
        .innerJoin(warrantyItems, eq(warrantyItems.id, loanPayments.itemId))
        .where(inArray(loanPayments.txnId, chunk))
        .all(),
    );
  }
  if (rows.length === 0) return { reversed: 0, itemIds: [] };

  const byItem = new Map<number, { restore: number; direction: LoanDirection; balanceCents: number | null }>();
  for (const row of rows) {
    // v1.14.0 (ruling P4): recovered from the loan's own frame, not the account's.
    const restore = isLoanRepayment(row.direction, row.txnAmountCents) ? row.appliedCents : -row.appliedCents;
    const seen = byItem.get(row.itemId);
    byItem.set(row.itemId, {
      restore: (seen?.restore ?? 0) + restore,
      direction: row.direction,
      balanceCents: row.balanceCents,
    });
  }

  // The rows go FIRST, so the replay below walks the ledger as it will actually stand.
  for (const chunk of chunkIds(txnIds)) {
    db.delete(loanPayments).where(inArray(loanPayments.txnId, chunk)).run();
  }
  for (const row of rows) moveOpening(db, row.itemId, row.txnId, 0);

  for (const [itemId, item] of byItem) {
    /*
      REPLAYED, not added back on (review A8) -- the same change unassignTransactionFromLoan makes
      just above, for the same reason and with the same seed. A loan whose balance is not tracked
      is left alone, which is what the `is not null` guard on the old arithmetic update did.
    */
    if (item.balanceCents === null) continue;
    replayAndStore(db, itemId, item.direction, Math.max(0, item.balanceCents + item.restore));
  }
  return { reversed: rows.length, itemIds: [...byItem.keys()] };
}

/**
 * A8. Re-cut the postings of loans a reversal changed, once the caller's transaction has committed.
 *
 * Deliberately outside that transaction: posting runs the engine, and an engine failure on one loan
 * must not roll back the delete of every unrelated row the undo was there to remove. postAfterChange
 * already swallows and logs, so this is safe to call with whatever ids came back.
 */
export function catchUpLoans(itemIds: number[], at: Date = new Date()): void {
  for (const itemId of new Set(itemIds)) postAfterChange(itemId, at);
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

export function itemLedger(itemId: number, viewer: Viewer): ItemLedger {
  const db = getDb();
  const item = db
    .select({ kind: warrantyItemTypes.kind, direction: warrantyItems.loanDirection })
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

// Note on reverseLoanLinksForTransactions and the enclosing transaction: it uses getDb()
// rather than a passed-in tx handle. better-sqlite3 transactions are synchronous and
// db.transaction() nests statements on the same connection, so calls made through getDb()
// inside an open transaction join it. That is the same pattern undoImport's untrain() hook
// already relies on; do not change it to take a tx parameter without also changing the Bayes
// hook, or the two will disagree about what "inside the transaction" means.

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

/** The shape payoffProjection() returns below; also embedded (optionally) in LoanSummary. */
export interface PayoffProjection {
  monthlyAppliedCents: number;
  projectedPayoffMonth: string;
}

/**
 * Task 16 (v1.7.0): a payoff projection, DISPLAY ONLY -- like payoffFraction and
 * nextPaymentDate above it, this never writes to the database and is never read back into any
 * balance-affecting code in this file. It deliberately never touches interest_rate_bps: that
 * column was display only (MUST-13.1, retired in v1.47.0 -- see MUST-13.1' and ruling I18, which
 * make this projection interest-aware when a basis is set; the whole-file
 * regex scan, and re-guarded function-scoped by tests/lib/loan-payoff.test.ts). A projection
 * built only from what the household has actually paid needs no rate at all.
 *
 * The pace is read from loan_payments.applied_cents, never amount_cents: applied_cents is the
 * piece of a linked transaction that actually moved current_balance_cents (see link()'s
 * docblock far above), while amount_cents is the size of the transaction itself and can be
 * larger than what the loan absorbed (a payment that also covered a fee, or one that landed
 * after the balance had already reached zero and so applied nothing further). A projection of
 * when the BALANCE reaches zero has to be paced by the number that actually moves the balance.
 *
 * DIRECTION RULE (fix-round, F-payoff): applied_cents alone is not enough, because it is stored
 * UNSIGNED IN BOTH DIRECTIONS. A payment (a negative transaction) decrements the balance, but a
 * disbursement or upward adjustment (a positive transaction, linked via assignTransactionToLoan)
 * INCREMENTS it, and BOTH write a positive applied_cents (see link()'s docblock far above). A
 * plain sum(applied_cents) therefore counts money drawn AGAINST the loan as though it had been
 * paid off it -- one linked disbursement can make a barely-paid loan look nearly paid off. The
 * query below joins `transactions` and counts a loan_payments row only when
 * transactions.amount_cents < 0, the SAME "re-derive direction from the linked transaction's own
 * immutable sign, never from applied_cents itself" rule applyPaymentMatchers's own
 * `if (txn.amountCents >= 0) continue` guard, unassignTransactionFromLoan and debtOverTime all
 * already follow. Do not simplify this join away: a bare sum(applied_cents) is exactly the
 * defect this comment exists to keep from coming back.
 *
 * The window is the six FULL calendar months immediately before today's month -- the same
 * "completed months only, never the one still in progress" convention
 * notify/evaluate/monthly.ts's comparePredicted already uses for its own six-month lookback --
 * so running this on the 2nd of the month is never skewed low by a mostly-empty in-progress
 * month. A month with no payment posted counts as a ZERO in the mean, not as a data point to
 * skip over: a loan paid once in six months must project at one sixth of that payment's size,
 * not at the full amount, or a household that pays twice a year would be told its loan behaves
 * like one paid every month.
 *
 * v1.25.0 (owner-reported regression): the same fix as debtOverTime's own v1.25.0 paragraph in
 * this file (see its docblock for the full argument) -- the pace below is bucketed, and the
 * window is bounded, by the linked TRANSACTION's own date (transactions.date), never
 * loan_payments.created_at (the day the row was WRITTEN, i.e. the day a statement was
 * imported). A catch-up import of several months' statements used to pile every payment into
 * whichever single month it happened to be IMPORTED in -- often outside the trailing window
 * entirely -- so the pace, and the "months remaining" derived from it, swung around the import
 * date instead of tracking when the household actually paid. The `transactions` join this
 * function already has (see DIRECTION RULE above) is reused for the date too, with no COALESCE
 * fallback to created_at: loan_payments.txn_id is NOT NULL, so every row has a real transaction
 * to date it by.
 *
 * ABSURD-PACE BOUND (fix-round, F-payoff): a projection more than 1200 months (100 years) out
 * returns null instead of a month. A pace of a few cents against a large balance divides out to
 * a payoff centuries away; isMonthKey (src/lib/dates.ts) requires EXACTLY a 4-digit year, so a
 * year that far out fails it and monthLabel silently hands back the raw "YYYYYYYYY-MM" storage
 * key instead of a formatted month. "We cannot meaningfully project this" is the honest call at
 * that point, and a garbled year is not, so null wins over displaying one. 1200 is not a new
 * number invented for this fix -- it is the same "a century of months" cap nextPayment() above
 * already uses for the same reason (a loan that started decades ago must not spin).
 *
 * Clock-free (v1.4.0 rule): `today` arrives as a parameter; nothing here reads the clock.
 */
export function payoffProjection(itemId: number, today: string): PayoffProjection | null {
  const item = getDb()
    .select({
      balanceCents: warrantyItems.currentBalanceCents,
      direction: warrantyItems.loanDirection,
      rateBps: warrantyItems.interestRateBps,
      basis: warrantyItems.interestRateBasis,
      principalCents: warrantyItems.principalCents,
      purchaseDate: warrantyItems.purchaseDate,
      postingDay: warrantyItems.postingDay,
    })
    .from(warrantyItems)
    .where(eq(warrantyItems.id, itemId))
    .get();
  const balanceCents = item?.balanceCents ?? null;
  if (balanceCents === null || balanceCents === 0) return null;
  // Ruling P9: the query below sums applied cents over transactions with amount_cents < 0,
  // which for a LENT loan is the balance GROWING. A projection built from that would read
  // advances as repayments and print a payoff month that means nothing, so there is no
  // projection to make.
  if (item?.direction !== 'owed') return null;

  const thisMonth = monthOf(today);
  const months = monthRange(addMonths(thisMonth, -6), addMonths(thisMonth, -1));

  const rows = getDb()
    .select({
      // v1.25.0: bucketed by the linked TRANSACTION's own date, not loan_payments.created_at --
      // see the docblock above for the full argument, and debtOverTime's own docblock for the
      // full argument this one is the same fix as.
      month: sql<string>`substr(${transactions.date}, 1, 7)`,
      total: sql<number>`sum(${loanPayments.appliedCents})`,
    })
    .from(loanPayments)
    .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
    .where(
      and(
        eq(loanPayments.itemId, itemId),
        sql`${transactions.amountCents} < 0`,
        sql`substr(${transactions.date}, 1, 7) >= ${months[0]}`,
        sql`substr(${transactions.date}, 1, 7) <= ${months[months.length - 1]}`,
      ),
    )
    .groupBy(sql`substr(${transactions.date}, 1, 7)`)
    .all();

  const byMonth = new Map(rows.map((row) => [row.month, row.total ?? 0]));
  // meanCents (predict/stats.ts) rounds half away from zero and is what "a month with no
  // payment counts as zero" means in practice: months.map fills every one of the 6 slots.
  const monthlyAppliedCents = meanCents(months.map((month) => byMonth.get(month) ?? 0)) ?? 0;
  if (monthlyAppliedCents === 0) return null;

  /*
    RULING L6: a balance being DRAWN ON has no payoff month. The query above sums repayments only
    (amount_cents < 0), so a line of credit with advances in the same window would project a date
    from half the story -- confidently wrong, and wrong in the optimistic direction.

    NARROWED TO apr_daily, which is the revolving case L6 was written about. A one-off disbursement
    on an ordinary loan is a different event: v1.21.0 fixed a reproduction where a $5,900
    disbursement against a $6,000 balance made the pace look like six months instead of sixty, and
    the fix was to exclude disbursements from the PACE while still projecting from the balance.
    Refusing to project at all there would overturn that fix for a case it was right about. A line
    of credit is the one whose balance is drawn on as a matter of course.
  */
  const advances = item?.basis !== 'apr_daily' ? undefined : getDb()
    .select({ n: sql<number>`count(*)` })
    .from(loanPayments)
    .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
    .where(
      and(
        eq(loanPayments.itemId, itemId),
        gt(transactions.amountCents, 0),
        gte(sql`substr(${transactions.date}, 1, 7)`, months[0]!),
        lte(sql`substr(${transactions.date}, 1, 7)`, months[months.length - 1]!),
      ),
    )
    .get();
  if ((advances?.n ?? 0) > 0) return null;

  /*
    RULING I18. Without a basis this stays the division it always was. With one, dividing would be
    optimistic by YEARS on a mortgage -- and the dashboard card and the loan page would then print
    different payoff dates for the same loan, which is the contradiction that makes a household stop
    believing both. So it simulates forward at the same pace instead, adding each month's charge.

    A payment that does not clear the month's interest never pays the loan off, and the balance is
    growing: null, and the page says "at this pace the balance is not going down."
  */
  if (item?.basis != null) {
    // A7 again: no rate means nothing honest to project, rather than a projection at zero interest.
    if (item.rateBps === null) return null;
    const rate: RateInForce = { effectiveFrom: today, rateBps: item.rateBps, basis: item.basis };
    // Decision 18: periods run on the day the ledger itself posts, not the 1st.
    const day = postingDayFor(item.purchaseDate, item.postingDay);
    let owing = balanceCents;
    // The period the ledger has open runs from the last posting date on or before today. When this
    // month's posting day is still ahead, that is last month's posting date: starting at this
    // month's would skip the period in progress. The labels below stay counted from thisMonth.
    const anchorMonth = postingDateInMonth(thisMonth, day) > today ? addMonths(thisMonth, -1) : thisMonth;
    for (let elapsed = 1; elapsed <= 1200; elapsed += 1) {
      /*
        THE ENGINE'S OWN ARITHMETIC, month by month (review B1).

        This loop used to charge ratePpb() once per iteration. That is right for the monthly bases,
        where the periodic rate IS a month -- and wrong by a factor of thirty for apr_daily, where
        it is a day. A line of credit at 19.99% was projected to clear in five years against a
        payment that does not cover its interest. periodCharge dispatches on the basis and counts
        the month's real days, so the payoff date and the ledger's cycle charge come from one place.
      */
      const charge = periodCharge({
        start: postingDateInMonth(addMonths(anchorMonth, elapsed - 1), day),
        end: postingDateInMonth(addMonths(anchorMonth, elapsed), day),
        openingCents: owing,
        principalCents: item.principalCents,
        movements: [],
        rate,
      }).interestCents;
      const next = owing + charge - monthlyAppliedCents;
      if (next >= owing) return null;
      owing = next;
      if (owing <= 0) return { monthlyAppliedCents, projectedPayoffMonth: addMonths(thisMonth, elapsed) };
    }
    // See ABSURD-PACE BOUND above: beyond a century out, null is the honest answer.
    return null;
  }

  const monthsNeeded = Math.ceil(balanceCents / monthlyAppliedCents);
  // See ABSURD-PACE BOUND above: beyond a century out, null is the honest answer.
  if (monthsNeeded > 1200) return null;
  return { monthlyAppliedCents, projectedPayoffMonth: addMonths(thisMonth, monthsNeeded) };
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

/** A loan row plus everything the engine derives about it. */
export interface LoanSummary extends LoanRow {
  /**
   * B6 (review). THE "WHAT WE OWE" QUANTITY, and the only one any surface should print.
   *
   * Owing today when the loan has an interest estimate, the stored balance otherwise -- interest
   * charged and not yet paid IS owed. Three surfaces used to answer this question three ways: the
   * dashboard summed currentBalanceCents, the loan page printed owingCents, and loansTotalOwedCents
   * existed to settle it and had no callers at all. A household reading two different totals for
   * one debt has no way to know which to believe, and is right not to believe either.
   *
   * Null only when the balance itself is untracked, which every reader renders as a dash rather
   * than folding into a total as zero.
   */
  owingTodayCents: number | null;
  /** Task 16 (v1.7.0): from payoffProjection() above, DISPLAY ONLY. Optional so pre-existing
   *  LoanSummary fixtures/tests need no changes; absent and null both mean "nothing to show". */
  payoffProjection?: PayoffProjection | null;
  /**
   * v1.47.0. The interest estimate, or null when there is nothing honest to say -- which is the
   * case for every loan on every existing install until a person chooses a basis (ruling I5), and
   * for any loan with no confirmed figure to start from.
   */
  interest?: LoanInterest | null;
  /** The statement history and what it lets the screen claim (rulings R9, R10). */
  reconciliation?: LoanReconciliation | null;
}

/**
 * What the app estimates about interest on one loan, all of it DERIVED at read time and none of it
 * stored (ruling I12). Every figure here is an estimate and the UI labels it as one; the two
 * figures that are NOT estimates live on LoanReconciliation.
 */
export interface LoanInterest {
  basis: InterestBasis;
  /** The statement this estimate runs from. Every claim on screen is dated with it. */
  anchorDate: string;
  anchorBalanceCents: number;
  /** principal + interest charged and not yet paid. The headline figure. */
  owingCents: number;
  /** Interest charged and still unpaid. */
  potCents: number;
  thisMonthChargeCents: number;
  /**
   * Twelve times this month's charge. Labelled "if the balance stayed where it is" and never
   * "annual interest": on any amortising loan the balance falls all year, so the plain reading
   * would overstate it (ruling I20, flag 1).
   */
  yearAtCurrentBalanceCents: number;
  interestSinceAnchorCents: number;
}

export interface LoanReconciliation {
  anchors: LoanAnchor[];
  newest: LoanAnchor | null;
  /** Has anybody ever checked the estimate against a statement, as opposed to just typing a figure? */
  everReconciled: boolean;
  /** Newest statement more than two months old -- two missed statements (ruling R10). */
  stale: boolean;
  /**
   * Sum of the interest figures the STATEMENTS printed, with how many carried one. Not an
   * estimate: this is the lender's own number, so the screen states it without qualification
   * (ruling I21). Null when no statement has carried one.
   */
  statedInterestTotalCents: number | null;
  statedInterestCount: number;
}

/**
 * The interest estimate for one loan, and the state of its statement history.
 *
 * RULING I14: every figure here comes out of src/lib/loans/interest.ts, which is pure -- this
 * function's whole job is to gather that module's inputs from the database and hand them over in
 * the loan's own frame. It decides nothing about interest itself.
 *
 * NULL INTEREST is the common and unremarkable answer: no basis set (every loan on every existing
 * install, until a person says how the rate is charged) or no confirmed figure to run from. The
 * reconciliation half is returned either way, because "you have never checked this against a
 * statement" is worth saying about a loan with no basis too.
 */
function interestFor(
  itemId: number,
  today: string,
  item: {
    direction: LoanDirection;
    rateBps: number | null;
    basis: InterestBasis | null;
    principalCents: number | null;
  },
  /**
   * C2: the ledger, built by the caller. The loan page builds one; this used to build a second
   * from the same facts, and a third arrived through loanLedger on the page itself -- eleven
   * buildLedger runs to render one loan. Passing it in costs nothing and is one fewer place that
   * can disagree about what the ledger says.
   */
  ledger: Ledger | null,
): { interest: LoanInterest | null; reconciliation: LoanReconciliation } {
  const anchors = listLoanAnchors(itemId);
  const newest = anchors.length === 0 ? null : anchors[anchors.length - 1]!;

  const stated = anchors.filter((row) => row.statedInterestCents !== null);
  const reconciliation: LoanReconciliation = {
    anchors,
    newest,
    everReconciled: anchors.some((row) => row.source === 'reconcile'),
    // Two months without a statement. One rule for every loan and every basis (ruling R10).
    stale: newest !== null && newest.asOfDate < addMonths(monthOf(today), -2) + '-01',
    statedInterestTotalCents:
      stated.length === 0 ? null : stated.reduce((total, row) => total + (row.statedInterestCents ?? 0), 0),
    statedInterestCount: stated.length,
  };

  if (newest === null || item.basis === null) return { interest: null, reconciliation };

  /*
    v1.48.0. The SAME engine the ledger card reads, so the dashboard, net worth and the loan page
    cannot print different figures for one loan.

    Until this release the summary came from simulate(), which walked calendar months while the
    ledger walks the loan's own posting cycle. Both were defensible; having both was not -- a
    household seeing one balance on the dashboard and another on the loan itself has no way to
    know which to believe, and would be right to believe neither.
  */
  if (ledger === null) return { interest: null, reconciliation };

  return {
    interest: {
      basis: item.basis,
      anchorDate: newest.asOfDate,
      anchorBalanceCents: newest.balanceCents,
      owingCents: ledger.owingCents,
      /*
        What has been charged and not yet paid (review B2).

        The old expression was `owing - posted + accrued`, and owing IS posted + accrued, so it
        reduced to twice this cycle's accrual: every period already written down was ignored and the
        open one was counted twice. Both figures now come straight off the ledger's own totals --
        the same totals the loan page prints -- so the two screens cannot disagree.
      */
      potCents:
        Math.max(0, ledger.interestPostedSinceStartCents - ledger.interestPaidToDateCents) + ledger.accruedCents,
      thisMonthChargeCents: ledger.interestThisPeriodCents,
      yearAtCurrentBalanceCents: ledger.yearAtThisBalanceCents,
      // Everything CHARGED since the statement, paid or not. Adding what was paid on top of what
      // was posted, as this did, made a payment look like it increased the interest charged.
      interestSinceAnchorCents: ledger.interestPostedSinceStartCents + ledger.accruedCents,
    },
    reconciliation,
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

/**
 * Every loan, with the interest estimate, the reconciliation state and the payoff projection.
 *
 * One ledger per loan, built once here and handed to interestFor rather than built again inside it.
 */
export function listLoanSummaries(today: string, viewer: Viewer): LoanSummary[] {
  return loanBaseRows(viewer).map((row) => {
    // v1.47.0: attached the same way payoffProjection is, for the same reason -- the card and the
    // detail page stay presentational, fed by the caller's own `today`.
    const derived = interestFor(
      row.itemId,
      today,
      {
        direction: row.loanDirection,
        rateBps: row.interestRateBps,
        basis: row.interestRateBasis,
        principalCents: row.principalCents,
      },
      loanLedger(row.itemId, today, viewer),
    );
    return {
      ...toLoanRow(row, today),
      owingTodayCents: derived.interest?.owingCents ?? row.currentBalanceCents,
      // Task 16 (v1.7.0): attached here, rather than as a new LoansCard prop, so the card stays
      // a pure presentational component fed by the caller's existing `today` parameter.
      payoffProjection: payoffProjection(row.itemId, today),
      interest: derived.interest,
      reconciliation: derived.reconciliation,
    };
  });
}

/** Everything the loan page renders about one loan, from ONE read of the facts (review C2). */
export interface LoanDetail {
  summary: LoanSummary;
  ledger: Ledger | null;
}

/**
 * C2. One loan, read once.
 *
 * The item page used to call listLoans -- building every OTHER loan's ledger to find this one --
 * and then loanLedger for the same loan again, while interestFor built a third from the same facts
 * and read the movements twice. Around 105 queries and eleven engine runs to render one page.
 *
 * Null when the viewer may not see the item, or it is not a loan.
 */
export function loanDetail(itemId: number, today: string, viewer: Viewer): LoanDetail | null {
  const row = loanBaseRows(viewer, itemId)[0];
  if (row === undefined) return null;

  // A loan that charges nothing has no interest to show day by day.
  const ledger = loanLedger(itemId, today, viewer, { days: row.interestRateBasis !== 'none' });
  const derived = interestFor(
    itemId,
    today,
    {
      direction: row.loanDirection,
      rateBps: row.interestRateBps,
      basis: row.interestRateBasis,
      principalCents: row.principalCents,
    },
    ledger,
  );

  return {
    summary: {
      ...toLoanRow(row, today),
      owingTodayCents: derived.interest?.owingCents ?? row.currentBalanceCents,
      payoffProjection: payoffProjection(itemId, today),
      interest: derived.interest,
      reconciliation: derived.reconciliation,
    },
    ledger,
  };
}

/*
  B6. loansTotalOwedCents lived here and had no caller in src/ at all -- it existed to be the one
  definition of what the household owes, while the dashboard summed stored balances of its own and
  net worth took its debt from debtOverTime. LoanSummary.owingTodayCents is that definition now, on
  the row itself, where a surface cannot print a total its own rows contradict.
*/

// ---------------------------------------------------------------- read model (debt over time)

/**
 * The months debtOverTime knows loans from: `first`, when the earliest tracked balance starts, and
 * `all`, when every tracked loan is in. Before `all` a total leaves something out, so a caller must
 * not compare across it: a mortgage typed in this month is not a fall in net worth. Null when no loan
 * has a balance.
 */
export function loanHistoryMonths(): { first: string; all: string } | null {
  const loans = getDb()
    .select({ createdAt: warrantyItems.createdAt, anchorAt: warrantyItems.balanceUpdatedAt })
    .from(warrantyItems)
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(and(eq(warrantyItemTypes.kind, 'loan'), isNotNull(warrantyItems.currentBalanceCents), isNotNull(warrantyItems.balanceUpdatedAt)))
    .all();
  if (loans.length === 0) return null;
  const starts = loans
    .map((loan) => (loan.createdAt > (loan.anchorAt as string) ? loan.createdAt : (loan.anchorAt as string)).slice(0, 7))
    .sort();
  return { first: starts[0]!, all: starts[starts.length - 1]! };
}

export interface DebtPoint {
  month: string;
  owedCents: number | null;
  /**
   * v1.14.0 (spec BU, ruling P14). The same reconstruction over loans pointed the other way, as
   * its own series -- same null semantics, computed independently -- one unknown such loan must
   * not break the household-debt line and vice versa.
   *
   * v1.14.0 shape-first (plan T1): declared here so the dashboard/report lane and the maths
   * lane are type-independent. The second accumulator lands in the same fold below; until it
   * does, null is the honest value -- no lent loan can exist before the item forms ship.
   */
  lentCents: number | null;
  /**
   * v1.48.0, ledger spec G2. Interest POSTED across every loan up to and including this month.
   *
   * Cumulative, not per-month, so the series reads as "how much of this debt is interest" against
   * the balance line above it -- which is the question the owner asked: how the
   * interest has been growing.
   */
  interestCents: number;
}

/**
 * MUST-15.7: the reconstruction, exactly. One point per calendar month, oldest first. For a
 * month whose last day is E, each loan L contributes:
 *   - E < date(L.created_at)                      -> 0        (the loan did not exist)
 *   - L.current_balance_cents IS NULL, or
 *     L.balance_updated_at IS NULL                -> 0        (no balance is being tracked)
 *   - E < date(L.balance_updated_at)              -> UNKNOWN  (a person typed a balance after
 *       this month, which discarded whatever it was before; anything plotted here would be
 *       invented)
 *   - otherwise -> L.current_balance_cents + SUM(the signed undo of applied_cents) over rows
 *       whose LINKED TRANSACTION's own date is > E
 *
 * The month's owedCents is the sum UNLESS any loan contributed unknown, in which case it is
 * null and the line breaks. A total that silently drops a loan for some months and includes
 * it for others is a chart that lies about a trend.
 *
 * MUST-15.9: the walk goes BACKWARDS from the present, never forwards from the principal. The
 * present balance is the one number a person has verified; the principal is a figure from a
 * contract that may never have matched the first statement.
 *
 * MUST-15.8: TWO queries, then a fold in memory over the month axis produced by the existing
 * monthRange/addMonths helpers -- the same pair cashflowTrend uses. No per-month query, no N+1.
 *
 * Task 10's fix round established that loan_payments.applied_cents is UNSIGNED -- a link's
 * direction is only recoverable from its transaction's amount sign, the same way
 * reverseLoanLinksForTransactions reads it back (see that function's doc comment above).
 * Undoing a payment (a negative transaction, which DECREMENTED the balance going forward) ADDS
 * applied_cents back; undoing a disbursement (a positive transaction, which INCREMENTED it)
 * SUBTRACTS applied_cents back. The join below folds that sign into the per-month sum, rather
 * than summing applied_cents unsigned, so a disbursement walked backwards is not mistaken for
 * a payment.
 *
 * v1.25.0 (owner-reported regression): the per-payment date this reconstruction buckets by, and
 * walks against, is the LINKED TRANSACTION's own `date` (transactions.date -- the real calendar
 * day the money moved), never loan_payments.created_at (the day the row was WRITTEN, which for
 * an imported statement is the day the import ran). This is the exact confusion v1.21.0 already
 * removed from link()'s own chronological replay (recomputeBalance's docblock far above, and
 * this file's top-of-file docblock) -- it survived here because debtOverTime does its own SQL
 * aggregation rather than reusing recomputeBalance's in-memory one. A statement imported two
 * months late used to attribute its payment to the import month instead of the month it
 * actually happened in, corrupting the reconstruction for every month in between the two.
 * loan_payments.txn_id is NOT NULL (drizzle/0007_loans.sql, unchanged by every migration since
 * -- verified here rather than assumed) so every loan_payments row names a real transaction with
 * a real date; the INNER JOIN to `transactions` this query already needs for amount_cents' sign
 * is reused for the date too, with no COALESCE back to created_at -- there is no loan_payments
 * row this schema can produce that lacks a linked transaction to date it by.
 *
 * v1.14.0 (spec BU, rulings P5, P6): a second, independent reconstruction over loans pointed the
 * other way, as its own series (DebtPoint.lentCents). Of the two SQL queries above, the per-month
 * `case when amount_cents < 0 ...` aggregation is UNCHANGED from before this release (ruling P5)
 * -- it already computes the undo delta in the OWED frame, and the other direction's undo delta
 * is exactly its negation, so the flip happens in the in-memory fold below via loanSignedDelta,
 * never in SQL. The loans query only gained the `direction` column (needed to sort each loan into
 * its own series below). A loan contributes to exactly one series; one series going unknown for
 * a month must never break the other, so "unknown" is now tracked PER SERIES rather than returned
 * early for the whole month as the pre-1.14.0 version did.
 *
 * Task 10 carry (a) -- KNOWN, DOCUMENTED drift after a clamped unassign: unassignTransactionFromLoan
 * and reverseLoanLinksForTransactions clamp their restore at zero (NEW-1 fix-round) rather than
 * ever driving current_balance_cents negative. That clamp is correct for the CURRENT balance --
 * it is the number a person can see and it must never go negative -- but the clamped link row is
 * then DELETED, so the amount the clamp swallowed leaves no trace for this function's backward
 * walk to re-add. Concretely: balance 10,000; a +60,000 disbursement in June takes it to 70,000;
 * a -70,000 payment in July takes it to exactly 0; unassigning the June disbursement afterwards
 * asks for 0 - 60,000 = -60,000, which clamps to 0 and deletes the June link row entirely. The
 * CURRENT month is still exact (0, matching current_balance_cents precisely, because this
 * function anchors every reconstruction on that column). Every month BEFORE the clamped event
 * is off by exactly the amount the clamp swallowed -- here, the reconstructed pre-June balance
 * comes back as 70,000, not the true 10,000, because the deleted June row can no longer be added
 * back on the walk backwards. This is a chart-history inexactness, not a balance-correctness bug
 * (MUST-13.12's own guarantee -- the CURRENT balance is always exactly restored -- still holds);
 * tests/lib/loans/debt-over-time.test.ts pins the exact numbers above as the documented behavior,
 * so a future change to either clamp cannot silently make the drift worse without that test
 * being touched on purpose.
 */
export function debtOverTime(months: number, opts: { endMonth?: string; today?: string } = {}): DebtPoint[] {
  const today = opts.today ?? todayIso();
  const endMonth = opts.endMonth ?? monthOf(today);
  const keys = monthRange(addMonths(endMonth, -(months - 1)), endMonth);

  const loans = getDb()
    .select({
      itemId: warrantyItems.id,
      createdAt: warrantyItems.createdAt,
      balanceCents: warrantyItems.currentBalanceCents,
      anchorAt: warrantyItems.balanceUpdatedAt,
      direction: warrantyItems.loanDirection,
    })
    .from(warrantyItems)
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(eq(warrantyItemTypes.kind, 'loan'))
    .all();
  if (loans.length === 0) return keys.map((month) => ({ month, owedCents: null, lentCents: null, interestCents: 0 }));

  /*
    C11 (review). THE WINDOW, not all history.

    Both aggregates below feed one question: what has to be UNDONE to walk today's balance back to
    the end of month M. Only movements in a month LATER than M matter, and M is never earlier than
    the first key -- so a movement at or before the first key's month can be excluded outright. A
    household with five years of statements and a twenty-four-month chart was aggregating every row
    it had ever imported, per render, to use the last two years of them.

    The cumulative interest line (G2) is the one figure that does look further back, so what falls
    outside the window is summed once, below, rather than kept row by row.
  */
  const windowStart = keys[0] as string;
  const afterWindowStart = monthStart(addMonths(windowStart, 1));

  const applied = getDb()
    .select({
      itemId: loanPayments.itemId,
      // v1.25.0: bucketed by the linked TRANSACTION's own date, not loan_payments.created_at --
      // see the docblock above for the full argument. loan_payments.txn_id is NOT NULL, so the
      // INNER JOIN already below (needed for amount_cents' sign) always has a date to give.
      month: sql<string>`substr(${transactions.date}, 1, 7)`,
      // Signed undo delta: +applied_cents for a payment (undo a decrement), -applied_cents
      // for a disbursement (undo an increment) -- see the sign-recovery note above.
      total: sql<number>`sum(case when ${transactions.amountCents} < 0 then ${loanPayments.appliedCents} else -${loanPayments.appliedCents} end)`,
    })
    .from(loanPayments)
    .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
    .where(gte(transactions.date, afterWindowStart))
    .groupBy(loanPayments.itemId, sql`substr(${transactions.date}, 1, 7)`)
    .all();

  const byItem = new Map<number, Map<string, number>>();
  for (const row of applied) {
    const inner = byItem.get(row.itemId) ?? new Map<string, number>();
    inner.set(row.month, (inner.get(row.month) ?? 0) + (row.total ?? 0));
    byItem.set(row.itemId, inner);
  }

  /*
    v1.48.0, G1. Interest that has POSTED is part of the stored balance, so walking backwards has to
    undo it exactly as the payments above are undone. Without this every historical month would
    carry interest that had not been charged yet, and the chart would show a household owing more
    last January than it actually did.

    Bucketed by the posting's own period_end, which is the day the charge became real -- the same
    principle as bucketing payments by the transaction's date rather than when the link was made.
  */
  const postings = getDb()
    .select({
      itemId: loanPostings.itemId,
      month: sql<string>`substr(${loanPostings.periodEnd}, 1, 7)`,
      total: sql<number>`sum(${loanPostings.interestCents})`,
    })
    .from(loanPostings)
    // From the first key's month forward: earlier postings are never undone (they are inside every
    // month the chart draws), and their contribution to the cumulative line is the scalar below.
    .where(gte(loanPostings.periodEnd, monthStart(windowStart)))
    .groupBy(loanPostings.itemId, sql`substr(${loanPostings.periodEnd}, 1, 7)`)
    .all();

  // Everything charged before the window opened, as one figure. G2's line is cumulative over all
  // time, so the window alone would restart it from zero at the left edge of every chart.
  const interestBeforeWindow =
    getDb()
      .select({ total: sql<number>`coalesce(sum(${loanPostings.interestCents}), 0)` })
      .from(loanPostings)
      .where(lt(loanPostings.periodEnd, monthStart(windowStart)))
      .get()?.total ?? 0;

  const postedByItem = new Map<number, Map<string, number>>();
  for (const row of postings) {
    const inner = postedByItem.get(row.itemId) ?? new Map<string, number>();
    inner.set(row.month, (inner.get(row.month) ?? 0) + (row.total ?? 0));
    postedByItem.set(row.itemId, inner);
  }

  // v1.14.0: the old code started `total = 0` (never null, once loans.length > 0 was already
  // ruled out above) and a loan that contributed nothing for a given month -- not yet created,
  // or an untracked (null) balance -- left it at that 0. Keep that meaning PER SERIES: a series
  // whose direction has at least one loan in the household starts at 0 and sums into it; a
  // series with NO loan of that direction anywhere defaults to null instead, the same way the
  // whole function would if `loans` were empty. 0 draws the line at zero; null breaks it; those
  // are different claims and a direction nobody uses should make the honest one.
  const hasOwed = loans.some((loan) => loan.direction === 'owed');
  const hasLent = loans.some((loan) => loan.direction !== 'owed');

  /*
    C11. The cumulative interest line, in ONE pass over the window.

    This used to be re-folded inside the month loop -- every posting of every loan, re-summed for
    every month drawn -- which is months x postings work for a running total the axis itself
    supplies. A9: adjustments are counted alongside postings on purpose. A correction IS a net
    change to what was charged, and leaving it out would draw a line that disagrees with the
    ledger's own total.
  */
  const interestByMonth = new Map<string, number>();
  for (const inner of postedByItem.values()) {
    for (const [postedMonth, cents] of inner) {
      interestByMonth.set(postedMonth, (interestByMonth.get(postedMonth) ?? 0) + cents);
    }
  }
  const cumulativeInterest = new Map<string, number>();
  let runningInterest = interestBeforeWindow;
  for (const month of keys) {
    runningInterest += interestByMonth.get(month) ?? 0;
    cumulativeInterest.set(month, runningInterest);
  }

  return keys.map((month) => {
    const end = monthEnd(month);
    // v1.14.0 (rulings P5, P6): two independent reconstructions over one month axis. A loan
    // contributes to exactly one of them, and one series going unknown must never break the
    // other -- so "unknown" is tracked PER SERIES rather than returned early for the whole
    // month, which is what the pre-1.14.0 single-series version did.
    let owedTotal: number | null = hasOwed ? 0 : null;
    let owedUnknown = false;
    let lentTotal: number | null = hasLent ? 0 : null;
    let lentUnknown = false;
    for (const loan of loans) {
      if (end < loan.createdAt.slice(0, 10)) continue;
      if (loan.balanceCents === null || loan.anchorAt === null) continue;
      const owedSide = loan.direction === 'owed';
      if (end < loan.anchorAt.slice(0, 10)) {
        if (owedSide) owedUnknown = true;
        else lentUnknown = true;
        continue;
      }
      let balance = loan.balanceCents;
      // G1: every posting after this month is undone, the same way a later payment is.
      for (const [postedMonth, cents] of postedByItem.get(loan.itemId) ?? []) {
        if (postedMonth > month) balance -= cents;
      }
      for (const [paymentMonth, cents] of byItem.get(loan.itemId) ?? []) {
        // "the transaction's own month > E's month" is the whole of every LATER month, since E
        // is a month end (v1.25.0: paymentMonth is keyed off transactions.date now, not
        // loan_payments.created_at -- see the docblock above). The SQL sum is the undo delta in
        // the OWED frame; loanSignedDelta re-expresses it in the loan's own frame. For 'owed' it
        // is the identity, which is why the query above did not have to change for THAT (ruling
        // P5).
        if (paymentMonth > month) balance += loanSignedDelta(loan.direction, cents);
      }
      if (owedSide) owedTotal = (owedTotal ?? 0) + balance;
      else lentTotal = (lentTotal ?? 0) + balance;
    }
    return {
      month,
      owedCents: owedUnknown ? null : owedTotal,
      lentCents: lentUnknown ? null : lentTotal,
      // G2. Interest posted up to and including this month, across every loan. Never null: zero is
      // the true answer for a household that has posted none, and a broken line would imply
      // unknown. C11: read off the cumulative map built once above, not re-folded per month.
      interestCents: cumulativeInterest.get(month) ?? interestBeforeWindow,
    };
  });
}
