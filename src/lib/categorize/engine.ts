import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, ne, not, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { cache } from 'react';
import { getDb } from '@/db/client';
import { loanPayments, transactions, transactionSplits } from '@/db/schema';
import { nowIso } from '@/lib/clock';
import { transactionHasSplits } from '@/lib/splits';
// Ruling R24 (R-03): the ONE definition of which display_description writer outranks which.
import { displaySourceMayWrite, displaySourcesAbove, type DisplaySource } from '@/lib/display-source';
import { applyPaymentMatchers, loanLinksForTransactions, restoreLoanDescription } from '@/lib/loans';
import { amountWithinBounds, isBounded } from '@/lib/categorize/amount-bounds';
import { isCategoryArchived } from '@/lib/categories';
import { classify, train, untrain } from './bayes';
import { tokenize } from './normalize';
import {
  bumpRuleUsage,
  deleteExactRule,
  deleteRule,
  exactRuleOwner,
  isMerchantMarkKind,
  listRules,
  matchRule,
  matchTypeAllowedForKind,
  patternMatches,
  RECURRING_MARK_KINDS,
  ruleCategoryArchived,
  setRuleDisabledFlag,
  upsertRuleFromCorrection,
  type MatchType,
  type MerchantRuleRecord,
  type RuleKind,
} from './rules';
import { askRuleFor, householdRuleFor, isStoreRule, purchaseAsks, storeIsSettled, storeKey, storeWaits, writeStoreRule } from './stores';

/**
 * Card-payment patterns ONLY (spec section 4).
 * E-transfers are deliberately absent: an e-transfer to your own account is
 * textually indistinguishable from rent to a landlord or a gift, and
 * auto-flagging would silently erase real spending from every report.
 */
export const CARD_PAYMENT_PATTERNS: readonly string[] = [
  'PAYMENT - THANK YOU',
  'PAYMENT THANK YOU',
  'PAIEMENT - MERCI',
  'TD VISA PAYMENT',
  'VISA PAYMENT',
  'MASTERCARD PAYMENT',
  'AMEX PAYMENT',
  'AMERICAN EXPRESS PAYMENT',
  'CREDIT CARD PAYMENT',
  'CREDIT CARD/LOC PAY',
  'TFR-TO',
  'TFR-FR',
  'TRANSFER TO C/C',
  'TRANSFER FROM C/C',
];

/**
 * v1.31.0 (review finding R-07, P3). Does this merchant text hit the card-payment list at all --
 * the ONE definition, for the two places that ask.
 *
 * It was written twice: detectTransfer walked CARD_PAYMENT_PATTERNS with a `for` loop and an
 * early `return true`, and setTransferFlag asked the same question with a `.some((pattern) =>
 * ...includes(pattern))`. Same semantics on the day they were written, and nothing tying them
 * together -- so `includes` becoming a word-boundary test on one side (the obvious future edit
 * here: `TFR-TO` matching inside a longer token is the list's weakest entry) would silently leave
 * the other side matching substrings.
 *
 * The two are not interchangeable callers, which is exactly why they must not be two predicates.
 * detectTransfer's ORDER is load-bearing -- a not_transfer override wins outright, THEN this list,
 * then a learned transfer rule -- and setTransferFlag's `else if (matchesCardPaymentPattern(...))`
 * branch exists solely to author the not_transfer override that detectTransfer's first step will
 * honour. A person un-flagging a row is telling us this list was wrong about that text; the branch
 * only reaches the right conclusion while both sides agree on what "this list matched" means.
 *
 * Raw substring, no boundary, deliberately unchanged from what both copies did: these are whole
 * descriptor phrases a bank prints ('PAYMENT - THANK YOU'), and the two `TFR-`/`C/C` entries carry
 * punctuation that a token split would have to special-case. Narrowing it is a behaviour change
 * with real rows behind it, not a tidy-up, so it is not smuggled in here.
 */
export function matchesCardPaymentPattern(normalizedMerchant: string): boolean {
  return CARD_PAYMENT_PATTERNS.some((pattern) => normalizedMerchant.includes(pattern));
}

export interface EngineTxn {
  id: number;
  normalizedMerchant: string;
  /**
   * 2026-09-13 (migration 0024). The row's own signed amount, so a rule carrying an amount window
   * can be asked about it. REQUIRED rather than optional, deliberately: a caller that simply
   * forgot it would make every bounded rule invisible on that path -- the rules page would read
   * "Affects 0" while imports quietly filed rows by the very rule -- which is the R-01 failure
   * shape this repo has already paid for once. A caller with genuinely no amount to offer passes
   * null and says so; matchRule then skips every bounded rule rather than guessing.
   */
  amountCents: number | null;
}

export interface CategorizeOutcome {
  categoryId: number | null;
  source: 'rule' | 'bayes' | 'none';
  confidence: number | null;
  isTransfer: boolean;
  matchedRuleId: number | null;
}

export interface CategorizeContext {
  rules: MerchantRuleRecord[];
}

/**
 * v1.13.0 ruling R4, fix round 1 (reviewer finding: R4 was unimplemented for three of the four
 * rule-writing entry points). Shared by confirmCategory and setTransferFlag, which each write at
 * most one transaction row and, on some paths, learn or refuse a merchant rule.
 *
 * `has_splits` is this function family's pre-R4 `false` (a split row is never touched -- see each
 * function's own docblock for why). `owned_by_another` is R4's refusal. Both leave every row and
 * every rule exactly as they were: ownership is always resolved BEFORE any row write below, never
 * after, so a refusal can never half-apply a category or a transfer flag alongside a rule nobody
 * agreed to.
 */
export type RuleGuardedWriteResult =
  /** `ruleEnabledAgain`: confirmCategory's teach found its exact rule disabled and turned it back on. */
  | { ok: true; ruleEnabledAgain?: true }
  | { ok: false; reason: 'has_splits' }
  | { ok: false; reason: 'owned_by_another'; ownerName: string };

/** applyCategoryToMatching's own shape: success also reports how many rows it touched. */
export type CategoryMatchResult =
  | { ok: true; count: number }
  | { ok: false; reason: 'owned_by_another'; ownerName: string };

export function buildContext(): CategorizeContext {
  return { rules: listRules() };
}

export function detectTransfer(normalizedMerchant: string, ctx: CategorizeContext): boolean {
  // An exact 'not_transfer' override wins outright and skips the pattern list
  // entirely: it exists specifically to undo a manual "not a transfer" toggle
  // on a merchant the CARD_PAYMENT_PATTERNS list would otherwise re-catch on
  // every future import/re-run.
  if (matchRule(normalizedMerchant, 'not_transfer', ctx.rules) !== null) return false;

  // R-07: the card-payment list is consulted through matchesCardPaymentPattern, which
  // setTransferFlag's not_transfer branch also uses -- see that function's docblock for why the
  // two must stay one predicate rather than two that agree today.
  if (matchesCardPaymentPattern(normalizedMerchant)) return true;
  // Whatever match type the transfer rule carries -- setTransferFlag only ever LEARNS an exact
  // one, but the rules form and a pack may both write a 'contains' transfer rule and matchRule
  // fires it as a substring match. attributedRuleId (below) is what keeps attribution honest
  // about that, rather than a docblock asking every reader to assume otherwise.
  return matchRule(normalizedMerchant, 'transfer', ctx.rules) !== null;
}

/**
 * Who files a purchase, in this order: a transfer rule or card-payment text; the rule on the store
 * itself; an Always ask rule that covers more than one text; the broader category rules somebody in
 * the household wrote; the list of stores that sell a bit of everything; a pack's category rules;
 * the guess. purchaseAsks and householdRuleFor (stores.ts) hold every step a person decided, so
 * Review and "Next time" give the same answer as this function.
 *
 * The store's own rule comes before a broad Always ask because it is the more exact answer, and it
 * is what "Next time" writes: a store set to file under a category has to file there. When that
 * category has been archived the purchase waits, and nothing after the store's own rule is asked.
 */
export function categorizeTransaction(txn: EngineTxn, ctx: CategorizeContext): CategorizeOutcome {
  if (detectTransfer(txn.normalizedMerchant, ctx)) {
    return { categoryId: null, source: 'none', confidence: null, isTransfer: true, matchedRuleId: null };
  }

  if (purchaseAsks(txn.normalizedMerchant, txn.amountCents, ctx)) {
    return { categoryId: null, source: 'none', confidence: null, isTransfer: false, matchedRuleId: null };
  }

  const own = householdRuleFor(txn.normalizedMerchant, txn.amountCents, ctx);
  if (own === null && storeWaits(txn.normalizedMerchant, txn.amountCents, ctx)) {
    return { categoryId: null, source: 'none', confidence: null, isTransfer: false, matchedRuleId: null };
  }
  const rule = own ?? matchRule(txn.normalizedMerchant, 'category', ctx.rules, txn.amountCents);
  // v1.31.0 R-02: matchRule can no longer HAND BACK a category rule with no category -- it skips
  // one at the choke point (ruleOutcomeMissing, rules.ts), so a shorter rule that can actually
  // file the merchant gets its turn instead of being shadowed by a winner that then declines to
  // act. The null test below stays because categoryId is typed `number | null` and this branch
  // needs the narrowing; it is no longer the silent fall-through R-02 named.
  if (rule && rule.categoryId !== null) {
    return { categoryId: rule.categoryId, source: 'rule', confidence: null, isTransfer: false, matchedRuleId: rule.id };
  }

  const guess = classify(tokenize(txn.normalizedMerchant));
  if (guess) {
    return { categoryId: guess.categoryId, source: 'bayes', confidence: guess.margin, isTransfer: false, matchedRuleId: null };
  }

  return { categoryId: null, source: 'none', confidence: null, isTransfer: false, matchedRuleId: null };
}

export interface EngineResult {
  processed: number;
  categorized: number;
  transfers: number;
  skipped: number;
  /**
   * v1.21.0 (item 11). How many of the `processed` rows actually ended up with a different
   * category_id or is_transfer than they carried going in -- distinct from `processed`, which
   * counts every row the engine LOOKED AT regardless of whether anything changed (a bayes-guessed
   * row that gets re-guessed to the identical category is processed but not changed). This is the
   * figure a re-run confirmation actually needs: "this will change N transactions", not "this will
   * look at N transactions".
   */
  changed: number;
}

/**
 * Only rows with category_id IS NULL or source = 'bayes' are ever touched -- and, per spec
 * ruling 2a (v1.7.0), never a row that has splits. A split row is categorized by its parts
 * (transaction_splits, see src/lib/splits.ts), even though setTransactionSplits deliberately
 * leaves the parent's OWN category_id untouched -- so an uncategorized-before-split row would
 * otherwise stay eligible here forever. That is not merely cosmetic: if this row's merchant
 * later matches a transfer rule, rerunEngine (below) would set is_transfer = 1 on it, and
 * every report/budget aggregate excludes transfers, so that one flag would silently erase
 * every one of its split parts everywhere. Served by transaction_splits_txn_idx (migration
 * 0009).
 */
const ELIGIBLE = and(
  or(isNull(transactions.categoryId), eq(transactions.categorizationSource, 'bayes')),
  sql`not exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id})`,
);

/**
 * ELIGIBLE, asked of a row already in hand -- the JavaScript half of the SAME predicate, and
 * deliberately adjacent to it so the two can be read as one thing.
 *
 * v1.31.0 (review finding R-06, P3). It was not one thing. `(row.categoryId === null ||
 * row.source === 'bayes') && row.hasSplits === 0` was typed out three times (runEngine,
 * previewRerun, eligibleForRuleReapply) beside the SQL above, and the docblock on `hasSplits`
 * below claimed the opposite -- "ONE predicate serves both paths, instead of two that agree today
 * and drift tomorrow". v1.12.1 had made the JS copy COMPLETE (it added the splits half, which was
 * genuinely missing); it did not make it single. Three copies of a two-clause predicate is not a
 * hypothetical drift risk: the splits clause was the clause that went missing the first time.
 *
 * The two halves still cannot be literally the same expression -- one is a drizzle `SQL` handed to
 * `.where()`, the other runs over rows already fetched -- so what binds them is this comment plus
 * adjacency plus the fact that every JS caller now goes through this function and no other.
 * `hasSplits` is a number rather than a boolean because that is the shape selectRowsByIds derives
 * from its membership query; see its own note.
 */
function isEligibleRow(row: { categoryId: number | null; source: string; hasSplits: number }): boolean {
  return (row.categoryId === null || row.source === 'bayes') && row.hasSplits === 0;
}

/**
 * REVIEW E1. THE TRANSFER FLAG IS ONE-DIRECTIONAL HERE: this engine raises it, and never lowers it.
 *
 * "Also mark as a transfer" on a loan assignment deliberately writes NO rule -- one transfer rule
 * for a merchant like HONDA FIN would catch every unrelated payment to it (setTransferFlag's own
 * comment says so). What it leaves behind is is_transfer = 1, category NULL, source 'none', which
 * is precisely the shape this engine calls eligible. So the next re-run asked the rules whether
 * that merchant is a transfer, got no, and wrote that answer over a person's decision -- and since
 * every report and budget aggregate excludes transfers, a loan payment silently reappeared as money
 * spent, months after anybody would think to look.
 *
 * Lowering was never this function's job in the first place. A flag the rules set is cleared by
 * clearRuleFromTransactions when the rule goes; a flag a person set is cleared by that person
 * through setTransferFlag. Both paths write is_transfer = false themselves. Between them there is
 * no case left where a re-run is the right thing to clear a flag -- and the alternative fix,
 * reading loan_payments here to spot the rows worth protecting, would have put the link table in
 * front of the categorizer, which is the one thing MUST-13.2 exists to prevent.
 */
function transferFlagAfterRun(row: { isTransfer: boolean }, outcome: { isTransfer: boolean }): boolean {
  return outcome.isTransfer || row.isTransfer;
}

/** Chunked well under SQLite's bound-parameter ceiling — see the note in dedup.ts. */
const ID_CHUNK = 400;

function selectRowsByIds(ids: number[]) {
  const db = getDb();
  const rows: {
    id: number;
    normalizedMerchant: string;
    categoryId: number | null;
    source: 'rule' | 'bayes' | 'manual' | 'none';
    /** v1.21.0 (item 11). Selected alongside categoryId so runEngine/previewRerun can tell
     *  "this row changed" from "this row was merely looked at" -- see EngineResult.changed. */
    isTransfer: boolean;
    /** 2026-09-13 (migration 0024). Selected so a bounded rule's window is ANSWERABLE off a
     *  fetched row -- every path that re-simulates a match (runEngine, previewRerun,
     *  eligibleForRuleReapply) reads it from here. */
    amountCents: number;
    newStore: boolean;
    selfFiled: boolean;
    /** What this purchase taught the guess (schema.ts). */
    trainedCategoryId: number | null;
    /**
     * v1.12.1 (item BC / MON-6). ELIGIBLE (above) carries the splits half of the predicate and its
     * docblock explains at length why. runEngine re-derived eligibility in JavaScript and
     * reproduced only the category half, so the guard the comment describes as living on ELIGIBLE
     * did not apply on that path at all. Selecting the flag here is what makes the splits half
     * ANSWERABLE off a fetched row at all.
     *
     * v1.31.0 (R-06) corrects what this comment used to claim. It said selecting the flag meant
     * "ONE predicate serves both paths, instead of two that agree today and drift tomorrow", and
     * that was not true: the flag was available, and three separate call sites then each spelled
     * the two-clause test out for themselves. isEligibleRow (beside ELIGIBLE, above) is the one
     * predicate this sentence was promising, and it is now the only reader of this field.
     */
    hasSplits: number;
  }[] = [];
  for (let offset = 0; offset < ids.length; offset += ID_CHUNK) {
    const chunk = ids.slice(offset, offset + ID_CHUNK);
    const chunkRows = db
      .select({
        id: transactions.id,
        normalizedMerchant: transactions.normalizedMerchant,
        categoryId: transactions.categoryId,
        source: transactions.categorizationSource,
        isTransfer: transactions.isTransfer,
        amountCents: transactions.amountCents,
        newStore: transactions.newStore,
        selfFiled: transactions.selfFiled,
        trainedCategoryId: transactions.trainedCategoryId,
      })
      .from(transactions)
      .where(inArray(transactions.id, chunk))
      .all();
    // A drizzle column reference interpolated into a raw sql fragment is not table-qualified
    // when that fragment sits in the SELECT list (only in a .where() condition -- see the
    // identical warning on transactionHasSplits, below). A correlated `hasSplits` subquery
    // written directly into this .select() would have its bare `id` resolve against
    // transaction_splits' OWN id column instead of this outer transactions row, so it would
    // come back true for every row in the chunk the moment ANY split exists anywhere in the
    // database. Querying transaction_splits' txn_id directly, scoped to this same chunk, keeps
    // the same "not exists (select 1 from transaction_splits where txn_id = transactions.id)"
    // predicate ELIGIBLE (above) uses -- just resolved as a second membership query instead of
    // an unqualified correlated one.
    const splitTxnIds = new Set(
      db
        .select({ txnId: transactionSplits.txnId })
        .from(transactionSplits)
        .where(inArray(transactionSplits.txnId, chunk))
        .all()
        .map((row) => row.txnId),
    );
    rows.push(...chunkRows.map((row) => ({ ...row, hasSplits: splitTxnIds.has(row.id) ? 1 : 0 })));
  }
  return rows;
}

/**
 * The stores the household already has a filed purchase from. A purchase still waiting in Review
 * does not count (nobody has looked at it), nor does a transfer (nobody gave it a category), nor
 * one a self-only member took out of Review (no adult has seen it).
 */
function storesAlreadyFiled(ctx: CategorizeContext): Set<string> {
  const rows = getDb()
    .selectDistinct({ normalizedMerchant: transactions.normalizedMerchant })
    .from(transactions)
    .where(and(eq(transactions.isTransfer, false), eq(transactions.selfFiled, false), not(REVIEW_WHERE as SQL)))
    .all();
  return new Set(rows.map((row) => storeKey(row.normalizedMerchant, ctx)));
}

export function runEngine(txnIds: number[]): EngineResult {
  if (txnIds.length === 0) return { processed: 0, categorized: 0, transfers: 0, skipped: 0, changed: 0 };

  const db = getDb();
  let result: EngineResult = { processed: 0, categorized: 0, transfers: 0, skipped: 0, changed: 0 };

  // The rename pass, the categorization pass and the rule-hit bumps must land
  // atomically as one unit of work, not three independent commits — a crash
  // between them would otherwise leave categorization and display state (or
  // rule hit counts) inconsistent. better-sqlite3 nests via SAVEPOINT when a
  // transaction is opened while one is already active (applyRenameRules opens
  // its own), so this composes safely.
  db.transaction((tx) => {
    const rows = selectRowsByIds(txnIds);
    const ctx = buildContext();

    // Display renames are a presentation pass over ALL the given rows — independent
    // of the categorization eligibility filter, because a row whose category is
    // already confirmed can still need its display name refreshed.
    applyRenameRules(txnIds, ctx);

    const eligible = rows.filter(isEligibleRow);
    const skipped = rows.length - eligible.length;

    const at = new Date();
    let categorized = 0;
    let transfers = 0;
    let changed = 0;
    const ruleHits = new Map<number, number>();

    // A store nobody has seen is shown once, even when a broad or pack rule knew its category.
    // Asked before anything is written, so purchases arriving together count as one first sight.
    const rulesById = new Map(ctx.rules.map((rule) => [rule.id, rule]));
    const newStores = new Map<string, boolean>();
    let filedBefore: Set<string> | null = null;
    const isNewStore = (row: { normalizedMerchant: string }, outcome: CategorizeOutcome): boolean => {
      const rule = outcome.matchedRuleId === null ? undefined : rulesById.get(outcome.matchedRuleId);
      if (rule === undefined || isStoreRule(rule)) return false;
      const key = storeKey(row.normalizedMerchant, ctx);
      let isNew = newStores.get(key);
      if (isNew === undefined) {
        filedBefore ??= storesAlreadyFiled(ctx);
        isNew = key !== '' && !storeIsSettled(key, ctx) && !filedBefore.has(key);
        newStores.set(key, isNew);
      }
      return isNew;
    };
    const outcomes = eligible.map((row) => {
      const outcome = categorizeTransaction(
        { id: row.id, normalizedMerchant: row.normalizedMerchant, amountCents: row.amountCents },
        ctx,
      );
      return { row, outcome, newStore: !transferFlagAfterRun(row, outcome) && isNewStore(row, outcome) };
    });

    for (const { row, outcome, newStore } of outcomes) {
      if (outcome.isTransfer) transfers += 1;
      if (outcome.categoryId !== null) categorized += 1;
      if (outcome.matchedRuleId !== null) {
        ruleHits.set(outcome.matchedRuleId, (ruleHits.get(outcome.matchedRuleId) ?? 0) + 1);
      }
      // v1.21.0 (item 11): EngineResult.changed. Compared against what the row ALREADY carried,
      // not against what this loop just wrote to a different row -- so a re-guess that lands on
      // the same category, or a row that was already flagged a transfer, does not inflate the count.
      if (outcome.categoryId !== row.categoryId || transferFlagAfterRun(row, outcome) !== row.isTransfer) changed += 1;
      tx.update(transactions)
        .set({
          categoryId: outcome.categoryId,
          categorizationSource: outcome.source,
          confidence: outcome.confidence,
          isTransfer: transferFlagAfterRun(row, outcome),
          newStore,
          updatedAt: nowIso(at),
        })
        .where(eq(transactions.id, row.id))
        .run();
    }

    for (const [ruleId, hits] of ruleHits) {
      for (let i = 0; i < hits; i += 1) bumpRuleUsage(ruleId, at);
    }

    result = { processed: eligible.length, categorized, transfers, skipped, changed };
  });

  return result;
}

/**
 * v1.24.0 (the ask: a date range on this, and on the re-apply logic too).
 * Inclusive ISO `YYYY-MM-DD` bounds on transactions.date; null/undefined on either side means
 * unbounded on that side, so `{}` is "all time" and stays the default everywhere.
 *
 * One shape for both directions of the same question -- what a rule is about to ADD (a scoped
 * re-apply: eligibleForRerun/rerunEngine/eligibleForRuleReapply/previewRuleReapply/applyRuleNow)
 * and what it is about to REMOVE (ruleImpactIds/ruleClearIds/clearRuleFromTransactions) -- because
 * a person setting "from / to" in one dialog and then the other must not have to learn that the
 * two ends of the range mean something different depending on which button they pressed.
 *
 * Always applied as SQL `gte`/`lte`, never as a JavaScript filter over materialized ids: the
 * bounded case exists precisely because the unbounded one is large, and narrowing after fetching
 * every id would give up the whole point (transactions_date_idx, schema.ts, serves it).
 */
export interface RuleScope {
  /** Inclusive lower bound on transactions.date, or null/undefined for "no lower bound". */
  from?: string | null;
  /** Inclusive upper bound on transactions.date, or null/undefined for "no upper bound". */
  to?: string | null;
}

/**
 * The two optional date predicates, ready to spread into an `and(...)`. drizzle's `and` drops
 * `undefined` members, so an unbounded side costs nothing and no caller needs a branch.
 * Deliberately one helper rather than the same two ternaries repeated at each of the six call
 * sites below -- the bug this shape prevents is one call site quietly using `>` where the others
 * use `>=`, which is invisible until somebody's boundary transaction goes missing.
 */
function dateBounds(scope: RuleScope) {
  return [
    scope.from ? gte(transactions.date, scope.from) : undefined,
    scope.to ? lte(transactions.date, scope.to) : undefined,
  ] as const;
}

export function eligibleForRerun(scope: RuleScope & { accountId?: number } = {}): number[] {
  return getDb()
    .select({ id: transactions.id })
    .from(transactions)
    .where(
      and(
        ELIGIBLE,
        scope.accountId === undefined ? undefined : eq(transactions.accountId, scope.accountId),
        ...dateBounds(scope),
      ),
    )
    .orderBy(asc(transactions.id))
    .all()
    .map((row) => row.id);
}

export function rerunEngine(scope: RuleScope & { accountId?: number } = {}): EngineResult {
  return runEngine(eligibleForRerun(scope));
}

export interface RerunPreview {
  /** Rows runEngine(txnIds) would look at (same count as the eventual EngineResult.processed). */
  eligible: number;
  /** Rows whose category_id or is_transfer would actually differ afterward. */
  wouldChange: number;
}

/**
 * v1.21.0 (item 11): report a count before and after, which is the difference between a
 * useful button and a frightening one. A read-only dry run over exactly the rows
 * runEngine(txnIds) would touch, so a confirm step can say "this will change N transactions"
 * BEFORE anything is written.
 *
 * Deliberately duplicates runEngine's per-row simulation rather than sharing a helper with it:
 * runEngine's loop composes its write inside the very same pass as the count on purpose (one
 * transaction, one pass over `eligible` -- see its own docblock on why the rename pass, the
 * categorize pass and the rule-hit bumps all land atomically together), so splitting "compute
 * outcome" from "write outcome" there would cost that guarantee for every REAL run just so this
 * preview could reuse three lines. This function does no `db.transaction`, no `tx.update`, no
 * `bumpRuleUsage` -- nothing it does can race or invalidate the write runEngine performs moments
 * later when a person clicks through, and calling it twice in a row is exactly as safe as calling
 * it once.
 */
export function previewRerun(txnIds: number[]): RerunPreview {
  if (txnIds.length === 0) return { eligible: 0, wouldChange: 0 };
  const rows = selectRowsByIds(txnIds);
  const ctx = buildContext();
  const eligible = rows.filter(isEligibleRow);
  let wouldChange = 0;
  for (const row of eligible) {
    const outcome = categorizeTransaction(
      { id: row.id, normalizedMerchant: row.normalizedMerchant, amountCents: row.amountCents },
      ctx,
    );
    // E1: the same one-directional rule the run itself applies, or the preview would promise a
    // change ("N would change") that the run then declines to make.
    if (outcome.categoryId !== row.categoryId || transferFlagAfterRun(row, outcome) !== row.isTransfer) {
      wouldChange += 1;
    }
  }
  return { eligible: eligible.length, wouldChange };
}

/**
 * WHICH RULE OF `kind` A MERCHANT TEXT CURRENTLY RESOLVES TO -- the single definition of
 * attribution, for every kind, that all four attribution surfaces below share
 * (eligibleForRuleReapply, ruleImpactCounts, ruleImpactIds, ruleClearIds).
 *
 * v1.31.0 (review finding R-01, P1). Until now this was one idea with two implementations. The
 * category branch simulated: it asked categorizeTransaction what would really happen and kept the
 * winner. The transfer and not_transfer branches took a SHORTCUT -- `normalized_merchant =
 * rule.pattern`, exact text only -- on the strength of six docblocks (this one's predecessor
 * included) asserting that "transfer and not_transfer are exact-match-only kinds". Nothing
 * enforced that. matchTypeAllowedForKind (rules.ts) refuses only 'word' on those kinds, so the
 * rules form and the pack importer have both always accepted a `contains` transfer rule, and
 * matchRule has always fired it on every merchant containing its text.
 *
 * What that cost, in the household's terms: for a `contains E-TRANSFER` rule, "Affects" read
 * near-zero, "Apply now" processed only the rows whose text was exactly `E-TRANSFER`, and -- the
 * one that loses data -- "Delete rule and clear from transactions" previewed N, un-flagged those
 * N, and left every other substring-matched row still flagged as a transfer, which means excluded
 * from every report and every budget, with the rule gone and nothing left to attribute it to.
 *
 * THE ALTERNATIVE WAS CONSIDERED AND REFUSED. Narrowing matchTypeAllowedForKind so transfer kinds
 * accept only 'exact' would have made the six claims true instead of making the code honest. It
 * was rejected on two counts. First, `contains` transfer rules are a shipped capability that this
 * repo's own tests exercise (tests/lib/categorize/rules.test.ts, tests/lib/categorize/engine.test.ts),
 * so narrowing would break existing household rows and need a hygiene migration to list them.
 * Second, and the reason it is not close: the shortcut IS the defect. An invariant asserted in six
 * places and enforced in none is this codebase's most-repeated failure shape, and "make the claim
 * true this once" leaves the identical trap armed for whatever match type somebody adds next.
 *
 * Per kind:
 *  - category: the full categorizeTransaction simulation, unchanged -- a transfer is checked
 *    FIRST, so a merchant a transfer rule also claims must never be attributed to a category rule
 *    that would in fact never fire for it.
 *  - transfer: the winning transfer rule, AND detectTransfer must actually come out true. matchRule
 *    alone is not enough: a not_transfer override vetoes the merchant outright, so a rule counted
 *    on such a row would promise a flip that can never happen. (The CARD_PAYMENT_PATTERNS list does
 *    NOT veto -- it flags the same row for its own reasons, and the rule still genuinely claims it,
 *    exactly as an exact rule on that text has always been treated.)
 *  - not_transfer / rename: the winning rule of that kind. Nothing can pre-empt either: a
 *    not_transfer match is the first thing detectTransfer honours, and a rename resolves on its own.
 *
 * Cheap by construction, and bounded the same way the category branch already bounds itself: one
 * verdict per DISTINCT merchant (ruleAttributor, below), and matchRule's per-rule work for a
 * non-matching kind is a single `ruleKind !==` comparison.
 */
function attributedRuleId(
  normalizedMerchant: string,
  amountCents: number | null,
  kind: RuleKind,
  ctx: CategorizeContext,
  storedCategoryId: number | null = null,
): number | null {
  if (kind === 'category') {
    const live = categorizeTransaction({ id: 0, normalizedMerchant, amountCents }, ctx);
    const liveWinner = live.isTransfer ? null : live.matchedRuleId;
    // A rule whose category is archived no longer fires, yet its rows keep the category it filed.
    // Asked with the row's stored category, look at the rule list with archived rules visible and
    // credit the winner only when it is an archived rule that filed exactly that category;
    // anything else keeps today's live answer.
    if (storedCategoryId !== null && hasArchivedCategoryRule(ctx)) {
      const visible = categorizeTransaction({ id: 0, normalizedMerchant, amountCents }, withArchivedRulesVisible(ctx));
      if (!visible.isTransfer && visible.matchedRuleId !== null && visible.matchedRuleId !== liveWinner) {
        const winner = ctx.rules.find((r) => r.id === visible.matchedRuleId);
        if (winner && ruleCategoryArchived(winner) && winner.categoryId === storedCategoryId) return winner.id;
      }
    }
    return liveWinner;
  }
  const rule = matchRule(normalizedMerchant, kind, ctx.rules, amountCents);
  if (rule === null) return null;
  if (kind === 'transfer' && !detectTransfer(normalizedMerchant, ctx)) return null;
  return rule.id;
}

/** Does the rule list hold a category rule whose category is archived? Gates every extra step the
 *  archived-rule attribution takes, so a household without one runs exactly the queries it always did. */
function hasArchivedCategoryRule(ctx: CategorizeContext): boolean {
  return ctx.rules.some((rule) => ruleCategoryArchived(rule));
}

const visibleContexts = new WeakMap<CategorizeContext, CategorizeContext>();

/** The same context with no rule treated as archived (ctx itself when none is), so a simulation can
 *  see the rule that filed a row after its category was archived. Read-only; built once per context. */
function withArchivedRulesVisible(ctx: CategorizeContext): CategorizeContext {
  if (!hasArchivedCategoryRule(ctx)) return ctx;
  let visible = visibleContexts.get(ctx);
  if (!visible) {
    visible = { ...ctx, rules: ctx.rules.map((rule) => (rule.categoryArchived ? { ...rule, categoryArchived: false } : rule)) };
    visibleContexts.set(ctx, visible);
  }
  return visible;
}

/** Spec 2026-10-21 (fix from Budgets) §2.3. The category rule that filed a row, by the one definition the Rules page's Affects column uses (attributedRuleId), or null: not a rule-filed row, or no current rule accounts for its category (edited, deleted or shadowed since). Never names a rule it cannot stand behind. */
export function categoryRuleThatFiled(
  row: { normalizedMerchant: string; amountCents: number | null; categoryId: number | null; source: 'rule' | 'bayes' | 'manual' | 'none' },
  ctx: CategorizeContext = buildContext(),
): MerchantRuleRecord | null {
  if (row.source !== 'rule' || row.categoryId === null) return null;
  const id = attributedRuleId(row.normalizedMerchant, row.amountCents, 'category', ctx, row.categoryId);
  if (id === null) return null;
  const rule = ctx.rules.find((r) => r.id === id);
  return rule && rule.categoryId === row.categoryId ? rule : null;
}

/**
 * 2026-09-13 (migration 0024). Does this rule list contain anything whose verdict can depend on
 * the amount? Computed ONCE per context by the callers below and used to decide how much they
 * have to do, which is what keeps a household with no bounded rule paying exactly nothing for
 * this feature: the memo stays keyed on the merchant alone and ruleImpactCounts' grouping stays
 * byte-identical to what it was.
 */
function contextHasBoundedRules(ctx: CategorizeContext): boolean {
  return ctx.rules.some((rule) => isBounded(rule));
}

/**
 * attributedRuleId memoized per distinct merchant text, which is the bound every caller here needs:
 * all four walk a whole table, and a household's transactions collapse to far fewer distinct
 * merchants than rows.
 *
 * 2026-09-13 (migration 0024) WIDENED THE KEY, CONDITIONALLY. The memo rested on "attribution
 * reads NOTHING but the merchant text and the rule list ctx was built from" -- the same assumption
 * ruleImpactCounts' `group by normalized_merchant` rests on. A bounded rule falsifies it: two
 * charges from one insurer, $140 and $89, share a merchant and must resolve to DIFFERENT rules, so
 * a merchant-only key would hand the second row the first row's answer. Silently, and only for
 * households that have a bounded rule at all -- which is the worst shape a cache bug can take.
 *
 * So the key is `(merchant, amount)` when the context holds any bounded rule, and the merchant
 * alone otherwise. Conditional rather than unconditional because the amount is far more distinct
 * than the merchant: keying on it always would turn a memo with one entry per merchant into one
 * with an entry per (merchant, amount) pair for every household, to fix a collision only a bounded
 * rule can cause.
 */
function ruleAttributor(
  kind: RuleKind,
  ctx: CategorizeContext,
): (normalizedMerchant: string, amountCents: number | null, storedCategoryId?: number | null) => number | null {
  const cache = new Map<string, number | null>();
  const amountMatters = contextHasBoundedRules(ctx);
  // The stored category joins the key only for the category kind and only when an archived category
  // rule exists, like the amount above.
  const categoryMatters = kind === 'category' && hasArchivedCategoryRule(ctx);
  return (normalizedMerchant, amountCents, storedCategoryId = null) => {
    const base = amountMatters ? `${amountCents ?? ''}|${normalizedMerchant}` : normalizedMerchant;
    const stored = categoryMatters ? storedCategoryId : null;
    const key = categoryMatters ? `${stored ?? ''}|${base}` : base;
    if (!cache.has(key)) cache.set(key, attributedRuleId(normalizedMerchant, amountCents, kind, ctx, stored));
    return cache.get(key) ?? null;
  };
}

/**
 * v1.21.0 (item 11): the rows eligibleForRerun() would already touch (so a human decision --
 * categorization_source = 'manual' -- is never in scope; see ELIGIBLE's own docblock), narrowed
 * to the ones that CURRENTLY resolve to this one specific rule, so "Apply now" on one row can
 * never reach past that rule's own pattern into what a different rule already reconciled.
 *
 * Rename rules return an empty scope: they are already retroactive on every save/disable/delete
 * (upsertRenameRule / setRuleDisabled / deleteRenameRule all call applyRenameRules), so there is
 * nothing left for "Apply now" to do that saving the rule did not already do the moment it was
 * saved.
 *
 * v1.31.0 (R-01): every remaining kind resolves through attributedRuleId, so a `contains` transfer
 * rule scopes "Apply now" to the rows it will really flag rather than to the one row whose text
 * happens to equal its pattern. See attributedRuleId's docblock for what the shortcut cost.
 *
 * v1.24.0: takes a RuleScope. A BOUNDED re-apply is safe for every kind because re-applying only
 * ever ADDS -- a row outside the range is simply not looked at, and nothing about it is left
 * inconsistent by having been skipped. (That is exactly the asymmetry that makes a bounded CLEAR
 * unsafe for renames; see clearRuleFromTransactions' own docblock.) The bound is handed to
 * eligibleForRerun, so it is applied in SQL before any id is materialized.
 */
function eligibleForRuleReapply(rule: MerchantRuleRecord, scope: RuleScope = {}): number[] {
  // A merchant mark (spec 2026-10-05 §2.2, 2026-10-21 §2.1) changes nothing on a row, so like a rename there is nothing to apply.
  if (rule.ruleKind === 'rename' || isMerchantMarkKind(rule.ruleKind)) return [];
  // 2026-09-13. The attribution kind CANNOT go through eligibleForRerun: ELIGIBLE is entirely
  // about categories (an uncategorized or Bayes-guessed row, no splits), and a row whose category
  // a person confirmed by hand is still a row whose PERSON this rule may legitimately set. Using
  // it here would silently scope "Apply now" to the household's undecided rows only.
  //
  // ruleImpactIds is the right set and is already the forward-looking one -- the rows this rule
  // would CHANGE -- so the number the dialog previews is the number the write then makes, and a
  // second pass over the same rule honestly reports nothing left to do.
  if (rule.ruleKind === 'attribution') return ruleImpactIds(rule.id, scope);
  const ids = eligibleForRerun(scope);
  if (ids.length === 0) return [];
  // v1.31.0 (R-06): NO second eligibility filter here. These ids came out of eligibleForRerun,
  // which is ELIGIBLE applied in SQL, so re-testing isEligibleRow over the fetched rows was pure
  // duplication -- the exact "two that agree today and drift tomorrow" shape, with the added twist
  // that a future edit to ELIGIBLE alone would leave this path silently narrower than every other
  // caller of eligibleForRerun. The rows are still fetched, because attribution needs their
  // merchant text.
  const rows = selectRowsByIds(ids);
  const attributedTo = ruleAttributor(rule.ruleKind, buildContext());
  return rows.filter((row) => attributedTo(row.normalizedMerchant, row.amountCents) === rule.id).map((row) => row.id);
}

/** Per-rule "Apply now" preview: the confirm text before the click. */
export function previewRuleReapply(ruleId: number, scope: RuleScope = {}): RerunPreview {
  const rule = listRules().find((r) => r.id === ruleId);
  if (!rule) return { eligible: 0, wouldChange: 0 };
  // 2026-09-13. previewRerun re-simulates CATEGORIZATION over the ids it is given, which says
  // nothing about a person and would report wouldChange: 0 for every attribution rule. The ids
  // themselves already are the rows that would change (eligibleForRuleReapply's own note), so for
  // this kind the two numbers are the same number and are stated as such.
  if (rule.ruleKind === 'attribution') {
    const ids = eligibleForRuleReapply(rule, scope);
    return { eligible: ids.length, wouldChange: ids.length };
  }
  return previewRerun(eligibleForRuleReapply(rule, scope));
}

/**
 * Per-rule "Apply now" (item 11): re-runs the engine scoped to exactly the rows
 * eligibleForRuleReapply resolved for this one rule. Reuses runEngine wholesale rather than
 * writing a second categorization loop -- the "never overwrite a human decision" invariant lives
 * in ELIGIBLE/eligibleForRerun once, and every caller of runEngine inherits it for free.
 */
export function applyRuleNow(ruleId: number, scope: RuleScope = {}): EngineResult {
  const rule = listRules().find((r) => r.id === ruleId);
  if (!rule) return { processed: 0, categorized: 0, transfers: 0, skipped: 0, changed: 0 };
  if (rule.ruleKind === 'attribution') return applyAttributionRule(rule, scope);
  return runEngine(eligibleForRuleReapply(rule, scope));
}

/**
 * 2026-09-13. The second of the THREE deliberate points at which an attribution rule applies
 * (ruling P10): the rules page's "Apply now". The other two are the import commit and the
 * authoring dialog's own pass.
 *
 * DELIBERATELY NOT runEngine, and this is the crux of the whole kind. runEngine's safety rests on
 * ELIGIBLE, which protects a human decision through categorization_source. attributed_user_id has
 * no source column, so a re-run could not tell a person somebody chose by hand from the account
 * owner the importer fell back to -- it would overwrite both. Routing this through runEngine would
 * therefore make every "Run rules" click silently re-decide who every charge belongs to, which is
 * the opposite of the reported these need not apply automatically.
 *
 * This pass DOES overwrite a hand-set person, and that is correct here rather than inconsistent:
 * somebody pressed a button next to a rule that names a person, having been shown the count first.
 * applyCategoryToMatching has the same shape and the same justification.
 */
function applyAttributionRule(rule: MerchantRuleRecord, scope: RuleScope): EngineResult {
  const ids = eligibleForRuleReapply(rule, scope);
  if (ids.length === 0) return { processed: 0, categorized: 0, transfers: 0, skipped: 0, changed: 0 };
  const at = nowIso(new Date());
  let changed = 0;
  getDb().transaction((tx) => {
    for (let offset = 0; offset < ids.length; offset += ID_CHUNK) {
      // Chunked for SQLite's bound-parameter ceiling, the same way every other bulk write here is.
      const chunk = ids.slice(offset, offset + ID_CHUNK);
      changed += tx
        .update(transactions)
        .set({ attributedUserId: rule.attributedUserId, updatedAt: at })
        .where(inArray(transactions.id, chunk))
        .run().changes;
    }
  });
  return { processed: ids.length, categorized: 0, transfers: 0, skipped: 0, changed };
}

/**
 * v1.21.0 (item 11): "disable, not delete". The composed, retroactive-aware version of
 * setRuleDisabledFlag (src/lib/categorize/rules.ts), which is the raw column write and nothing
 * else. This is the version every caller (the merchant-rules page's action) should use.
 *
 * Disabling a RENAME rule must revert its rows exactly as deleteRenameRule does, or a display
 * name is left behind with no rule to explain it -- so this reapplies the rename pass immediately
 * afterward, which naturally clears every row the now-invisible rule used to set (matchRule skips
 * a disabled row, so resolveRename returns null for it, and applyRenameRules already clears
 * anything a rule no longer resolves). Re-enabling is the same call in reverse and just as
 * symmetric: the rule becomes visible to matchRule again and the very same reapply pass restores
 * whatever it used to set.
 *
 * Every other rule kind (category, transfer, not_transfer) reports rowsChanged: 0 here on
 * purpose. Disabling one of those changes nothing retroactively by itself -- matchRule simply
 * stops offering it to the NEXT match, whether that is the next import or an explicit "Apply
 * now"/"Re-run rules" click. Making a category disable ALSO silently revert already-categorized
 * rows would be the opposite of item 11's own invariant: a person's confirmed category is a human
 * decision, and disabling the rule that originally suggested it is not un-deciding anything.
 */
export function setRuleDisabled(input: { ruleId: number; disabled: boolean; at?: Date }): { rowsChanged: number } {
  const rule = listRules().find((r) => r.id === input.ruleId);
  if (!rule) return { rowsChanged: 0 };
  setRuleDisabledFlag(input.ruleId, input.disabled, input.at);
  if (rule.ruleKind !== 'rename') return { rowsChanged: 0 };
  return { rowsChanged: applyRenameRules(undefined, buildContext()) };
}

/**
 * "Currently affects N transactions" (item 12), computed on demand rather than stored.
 * `hit_count` is import-time history -- bumpRuleUsage's only caller is runEngine's tail
 * (fired during import-time categorization), and the retroactive rename-reapply pass
 * (applyRenameRules) sits outside that loop entirely and never touches it. So a rename rule
 * reads hit_count = 0 forever, however well it is matching, and the household cannot tell
 * "this rule matches nothing" (item 9's lowercase trap) from "this rule works but never bumped a
 * counter". Rather than bumping usage from a second call site (which would still only describe
 * PAST import events), this answers the question a person actually has: what is this rule doing
 * to my data RIGHT NOW. The honest definition of "affects" differs by kind:
 *
 *  - category: every non-manual, non-split transaction, re-simulated fresh through
 *    categorizeTransaction (the same function runEngine itself calls -- so this can never
 *    silently disagree with what a real run would do) and attributed to whichever rule wins.
 *    Deliberately WIDER than ELIGIBLE/eligibleForRerun (which excludes an already-'rule'-sourced
 *    row as "already settled", so an import does not reprocess it): a rule that already set 200
 *    rows is still affecting all 200 of them right now, and telling "matches nothing" from
 *    "works" needs exactly that number, not the (always smaller, often zero) count of rows still
 *    waiting for a re-run.
 *  - transfer / not_transfer: the same simulation, through attributedRuleId, counted against the
 *    transaction's CURRENT stored is_transfer flag: 'transfer' counts currently-NOT-flagged rows
 *    this rule would flag (what applying it would change), 'not_transfer' counts currently-flagged
 *    rows it releases (what clearing the override would change back). v1.31.0 (R-01): this used to
 *    look rows up by exact merchant text, which read near-zero for the `contains` transfer rules
 *    the form and the pack importer have always been able to write.
 *  - rename: transactions currently carrying display_source = 'rename' whose normalized merchant
 *    this rule resolves -- always in sync already (every rename save/disable/delete reapplies),
 *    so this is the one kind that needs no re-run to become accurate; it just reads what already
 *    happened.
 *  - recurring / not_recurring: the non-transfer rows of every merchant the rule resolves.
 *  - always_ask (v1.56.1, review M-4): alwaysAskMatchCount, the dialog's own "Matches N" -- every
 *    non-transfer row the rule's text matches, overlap with another Always ask rule included.
 *
 * Read-only; never called from a path that writes.
 */
export function ruleImpactCounts(ctx: CategorizeContext = buildContext()): Map<number, number> {
  const db = getDb();
  const counts = new Map<number, number>();
  const bump = (ruleId: number | null, n: number) => {
    if (ruleId === null || n === 0) return;
    counts.set(ruleId, (counts.get(ruleId) ?? 0) + n);
  };

  /**
   * 2026-09-13 (migration 0024). Whether the grouping below has to keep amounts apart.
   *
   * Every `group by normalized_merchant` here rests on "one merchant, one verdict", which a
   * bounded rule falsifies -- two charges from one insurer resolve to two different rules. Adding
   * amount_cents to the grouping restores the invariant the queries were written under, at the
   * cost of more groups; doing it unconditionally would cost every household that groups-per-row
   * blow-up to fix a collision only a bounded rule can cause. So it is conditional, computed once,
   * and a household with no bounded rule runs the byte-identical query it always ran.
   *
   * MEASURED, not asserted (the discipline the rename-pass note at the bottom of this file keeps).
   * 20,000 transactions over 200 merchants and 200 rules: 33.4 ms with no bounded rule, 42.8 ms
   * once one exists -- the whole table is already read either way, and the extra cost is finer
   * grouping plus one attribution verdict per distinct amount rather than per merchant. A
   * household that never writes a bounded rule pays the first number for ever.
   */
  const amountMatters = contextHasBoundedRules(ctx);
  const amountColumn = amountMatters ? transactions.amountCents : sql<number | null>`null`;

  // category: every row a human has not decided, re-simulated fresh (see docblock above for why
  // this is wider than ELIGIBLE).
  const categoryMatters = hasArchivedCategoryRule(ctx);
  const reachable = db
    .select({
      normalizedMerchant: transactions.normalizedMerchant,
      amountCents: amountColumn,
      categoryId: categoryMatters ? transactions.categoryId : sql<number | null>`null`,
      c: sql<number>`count(*)`,
    })
    .from(transactions)
    .where(
      and(
        ne(transactions.categorizationSource, 'manual'),
        sql`not exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id})`,
      ),
    )
    .groupBy(
      ...(amountMatters ? [transactions.normalizedMerchant, transactions.amountCents] : [transactions.normalizedMerchant]),
      ...(categoryMatters ? [transactions.categoryId] : []),
    )
    .all();
  const attributedCategory = ruleAttributor('category', ctx);
  for (const row of reachable) bump(attributedCategory(row.normalizedMerchant, row.amountCents, row.categoryId), row.c);

  // transfer / not_transfer: the same simulation, read against the CURRENT stored flag. Grouping by
  // (merchant, is_transfer) already collapses the table to one row per distinct merchant per flag
  // value, so this is one attribution verdict per group and NOT one per rule per merchant -- the
  // rule list is walked inside matchRule, where a kind that does not match costs one comparison.
  //
  // No amount in THIS grouping, and that is not an oversight: AMOUNT_BOUND_KINDS (rules.ts) refuses
  // a window on either transfer kind, and matchRule skips one that reached the table anyway, so a
  // transfer verdict genuinely cannot depend on the amount. The null below is what it is asking.
  const byMerchantAndFlag = db
    .select({ normalizedMerchant: transactions.normalizedMerchant, isTransfer: transactions.isTransfer, c: sql<number>`count(*)` })
    .from(transactions)
    .groupBy(transactions.normalizedMerchant, transactions.isTransfer)
    .all();
  const attributedTransfer = ruleAttributor('transfer', ctx);
  const attributedNotTransfer = ruleAttributor('not_transfer', ctx);
  for (const row of byMerchantAndFlag) {
    const attributed = row.isTransfer ? attributedNotTransfer : attributedTransfer;
    bump(attributed(row.normalizedMerchant, null), row.c);
  }

  // attribution: non-transfer rows whose STORED person differs from what the matching rule would
  // set -- the forward-looking set, exactly as for the transfer kind, and for the same reason (see
  // ruleImpactIds). Grouped by (merchant, person) so one verdict answers a whole group, plus the
  // amount when any bounded rule exists. Skipped entirely when the household has no attribution
  // rule at all, so nothing new is read on the overwhelmingly common path.
  const attributionRules = ctx.rules.filter((r) => r.ruleKind === 'attribution');
  if (attributionRules.length > 0) {
    const byPerson = db
      .select({
        normalizedMerchant: transactions.normalizedMerchant,
        amountCents: amountColumn,
        attributedUserId: transactions.attributedUserId,
        c: sql<number>`count(*)`,
      })
      .from(transactions)
      .where(eq(transactions.isTransfer, false))
      .groupBy(
        ...(amountMatters
          ? [transactions.normalizedMerchant, transactions.amountCents, transactions.attributedUserId]
          : [transactions.normalizedMerchant, transactions.attributedUserId]),
      )
      .all();
    const attributedPerson = ruleAttributor('attribution', ctx);
    const targetOf = new Map(attributionRules.map((r) => [r.id, r.attributedUserId]));
    for (const row of byPerson) {
      const ruleId = attributedPerson(row.normalizedMerchant, row.amountCents);
      if (ruleId === null) continue;
      if (targetOf.get(ruleId) === row.attributedUserId) continue;
      bump(ruleId, row.c);
    }
  }

  // Spec 2026-10-05 §2.2, 2026-10-21 §2.1: a merchant mark's "Affects" counts the non-transfer rows of every merchant it
  // resolves (refunds, any date, every person included). Skipped when the household has no merchant mark, like attribution above.
  if (ctx.rules.some((rule) => isMerchantMarkKind(rule.ruleKind))) {
    const marked = merchantMarkCandidates();
    for (const kind of RECURRING_MARK_KINDS) {
      const attributed = ruleAttributor(kind, ctx);
      for (const row of marked) bump(attributed(row.normalizedMerchant, null), row.c);
    }
    // Not attributed to one winner: two Always ask rules never disagree, so overlap is counted for
    // each, exactly as the dialog counts it (alwaysAskMatchCount's docblock).
    for (const rule of ctx.rules) {
      if (alwaysAskRuleOn(rule)) bump(rule.id, alwaysAskMatchCount(rule, marked, ctx));
    }
  }

  // rename: rows already carrying display_source = 'rename', attributed to whichever rename rule
  // currently resolves for their merchant. A rename cannot carry a window either.
  const renamed = db
    .select({ normalizedMerchant: transactions.normalizedMerchant, c: sql<number>`count(*)` })
    .from(transactions)
    .where(eq(transactions.displaySource, 'rename'))
    .groupBy(transactions.normalizedMerchant)
    .all();
  const attributedRename = ruleAttributor('rename', ctx);
  for (const row of renamed) bump(attributedRename(row.normalizedMerchant, null), row.c);

  return counts;
}

/**
 * v1.24.0 (the ask: deleting a rule left its transactions unfixed; deleting should also remove
 * the rule's effect from them). The IDS behind ruleImpactCounts' figure for ONE rule, optionally bounded to
 * a date range. Not a second definition of "affects": each branch below is the same predicate
 * ruleImpactCounts' own branch for that kind uses, narrowed from `count(*)` to a list of ids and
 * from every rule to this one. That sameness is the whole point -- the dialog that says "41
 * transactions were categorized by this rule" reads its 41 from here, and the rules table's
 * "Affects" column reads its 41 from ruleImpactCounts, so a divergence between the two functions
 * would be a number on screen that the button underneath it does not honour.
 * tests/lib/categorize/engine.test.ts pins the equality directly for exactly that reason.
 *
 * v1.31.0 (R-01) collapsed what were three near-identical branches into ONE shape: a per-kind
 * candidate-row query, then attributedRuleId over its distinct merchants. The kind now decides
 * only WHICH ROWS ARE CANDIDATES; who a candidate belongs to is one definition for everybody.
 * Before, the transfer kinds skipped attribution entirely and matched exact merchant text, which
 * is the P1 this release fixes -- see attributedRuleId's docblock for what that cost.
 *
 *  - category: non-manual, non-split rows. Deliberately WIDER than ELIGIBLE (which treats an
 *    already-'rule'-sourced row as settled) -- see ruleImpactCounts' own docblock: a rule that
 *    already set 200 rows is affecting all 200 right now, and a 'rule'-sourced row is precisely
 *    what somebody clearing this rule wants cleared.
 *  - transfer: rows whose stored is_transfer is currently FALSE -- what applying the rule would
 *    change. Note this is the FORWARD-looking set, which is what "Affects" means for this kind and
 *    is NOT the set a clear writes to; ruleClearIds (below) explains that polarity flip at length.
 *  - not_transfer: rows currently flagged TRUE.
 *  - rename: rows currently carrying display_source = 'rename'.
 *
 * One attribution verdict per DISTINCT merchant (ruleAttributor), which is what keeps this cheap
 * on a whole-table scan: attribution reads nothing but the merchant text and `ctx`, exactly as
 * ruleImpactCounts' `group by normalized_merchant` already assumes.
 *
 * The splits check stays inside `.where()`, never the select list -- a drizzle column reference
 * interpolated into a raw `sql` fragment used as a SELECT-list value is not table-qualified, so
 * the correlated subquery's bare `id` would resolve against transaction_splits' OWN id column and
 * match every row the moment ANY split exists anywhere. transactionHasSplits' docblock (below)
 * carries the long version of this warning; selectRowsByIds carries the version for the same trap
 * hit from the other direction.
 *
 * Read-only; never called from a path that writes (clearRuleFromTransactions calls it BEFORE
 * opening its transaction, and passes the resulting ids in).
 */
export function ruleImpactIds(ruleId: number, scope: RuleScope = {}, ctx: CategorizeContext = buildContext()): number[] {
  const db = getDb();
  const rule = ctx.rules.find((r) => r.id === ruleId);
  if (!rule) return [];
  const bounds = dateBounds(scope);

  return db
    .select({
      id: transactions.id,
      normalizedMerchant: transactions.normalizedMerchant,
      // 2026-09-13 (migration 0024): selected so attributedToRule can ask the amount question off
      // a fetched row, rather than this list disagreeing with what an import would really do.
      amountCents: transactions.amountCents,
      /** The category the row holds, so an archived category rule can be credited with what it filed. */
      categoryId: transactions.categoryId,
      /** 2026-09-13: what the row's person IS, so the attribution branch below can report what
       *  applying the rule would CHANGE rather than every row it merely reaches. */
      attributedUserId: transactions.attributedUserId,
    })
    .from(transactions)
    .where(and(candidateRowsFor(rule.ruleKind), ...bounds))
    .orderBy(asc(transactions.id))
    .all()
    // v1.56.1: an Always ask rule's rows are the rows its text matches, the same set ruleImpactCounts
    // counts through alwaysAskMatchCount; every other kind goes to the one rule that wins the row.
    .filter(rule.ruleKind === 'always_ask' ? (row) => alwaysAskRowMatches(rule, row.normalizedMerchant, ctx) : attributedToRule(rule, ctx))
    // 2026-09-13. FORWARD-LOOKING, the transfer kind's own definition of "Affects": the rows this
    // rule would change if applied. A row already on the rule's person is not affected by it --
    // counting it would make "Apply now" promise N and change fewer, and would leave the column
    // unable to tell "this rule is doing something" from "this rule agrees with what is already
    // there", which is the one question that column exists to answer.
    .filter((row) => rule.ruleKind !== 'attribution' || row.attributedUserId !== rule.attributedUserId)
    .map((row) => row.id);
}

/**
 * Which rows are even CANDIDATES for a rule of this kind -- the only thing the kind decides now
 * that attribution is shared (attributedRuleId). Written as one expression per kind rather than a
 * chain of early returns so ruleImpactIds and ruleClearIds cannot drift on the candidate set the
 * way they once drifted on attribution.
 *
 * The splits check stays inside `.where()`, never a select-list field -- a drizzle column
 * reference interpolated into a raw `sql` fragment used as a SELECT-list value is not
 * table-qualified, so the correlated subquery's bare `id` would resolve against
 * transaction_splits' OWN id column and match every row the moment ANY split exists anywhere.
 * transactionHasSplits' docblock carries the long version of this warning.
 */
function candidateRowsFor(kind: RuleKind) {
  // Spec 2026-10-05 §2.2, 2026-10-21 §2.1: a merchant mark's candidates are the merchant's non-transfer rows.
  if (isMerchantMarkKind(kind)) return eq(transactions.isTransfer, false);
  // 2026-09-13: a transfer belongs to nobody in particular -- it is money moving between the
  // household's own accounts, excluded from every report and budget -- so naming a person on one
  // would be a claim no screen reads. Every other row is a candidate; whether the rule would
  // actually CHANGE it is attributedToRule's question, not this one's.
  if (kind === 'attribution') return eq(transactions.isTransfer, false);
  if (kind === 'transfer') return eq(transactions.isTransfer, false);
  if (kind === 'not_transfer') return eq(transactions.isTransfer, true);
  if (kind === 'rename') return eq(transactions.displaySource, 'rename');
  return and(
    ne(transactions.categorizationSource, 'manual'),
    sql`not exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id})`,
  );
}

/** attributedRuleId as a row predicate, memoized per distinct merchant -- and, once any bounded
 *  rule exists, per (merchant, amount) -- across the whole scan. */
function attributedToRule(rule: MerchantRuleRecord, ctx: CategorizeContext) {
  const attributedTo = ruleAttributor(rule.ruleKind, ctx);
  return (row: { normalizedMerchant: string; amountCents: number | null; categoryId?: number | null }) =>
    attributedTo(row.normalizedMerchant, row.amountCents, row.categoryId ?? null) === rule.id;
}

/**
 * The rows a CLEAR would actually write to -- which is ruleImpactIds for a category rule and
 * deliberately NOT ruleImpactIds for a transfer rule.
 *
 * v1.24.0 finding, worth spelling out because it looks like an inconsistency and is not: "affects"
 * and "clear" point in OPPOSITE directions for the transfer kind. ruleImpactCounts defines a
 * transfer rule's impact as the currently-UNFLAGGED rows it would flag -- what applying it would
 * change -- because that column exists to answer "is this rule doing anything?" for a rule whose
 * work is still ahead of it. Un-applying it is the mirror image: the rows it already flagged, i.e.
 * the currently-FLAGGED ones. Using the "affects" set to clear would set is_transfer = false on
 * rows where it is already false and leave every genuinely flagged row alone -- a button that
 * reports success and changes nothing. So the polarity flips here, and previewRuleClearAction
 * states THIS count rather than the "Affects" column's, so the dialog's number and the write agree.
 * For every other kind the two sets coincide and this is a pass-through.
 *
 * ONLY THE POLARITY FLIPS. v1.31.0 (R-01): the transfer branch below is the same attribution
 * everything else here uses (attributedRuleId, via attributedToRule), against the flagged rows
 * instead of the unflagged ones. It used to match exact merchant text, which is what made
 * "Delete rule and clear from transactions" preview N rows, un-flag those N, and strand every
 * substring-matched row still flagged as a transfer -- out of every report and budget -- with the
 * rule deleted and nothing left to attribute it to. That was the P1.
 *
 * ONE RESIDUAL CASE, stated rather than hidden: attribution requires detectTransfer to be true, so
 * if somebody adds a not_transfer override for a merchant this rule already flagged, clearing this
 * rule no longer reaches those rows. They are not this rule's any more -- the override, not this
 * rule, now decides that merchant -- and "Re-run rules" un-flags them, because a flagged row has
 * category_id NULL and so ELIGIBLE reaches it. Deliberately NOT special-cased: a second definition
 * of attribution living in the clear path is exactly the drift this release removed.
 *
 * `rename` drops the scope on the floor (see clearRuleFromTransactions for why a bounded rename
 * revert is not a thing this codebase offers), so the preview count and the write agree there too.
 * `not_transfer` is empty because clearing it is refused outright.
 */
export function ruleClearIds(ruleId: number, scope: RuleScope = {}, ctx: CategorizeContext = buildContext()): number[] {
  const rule = ctx.rules.find((r) => r.id === ruleId);
  if (!rule) return [];
  if (rule.ruleKind === 'not_transfer') return [];
  // Spec 2026-10-05 §2.2, 2026-10-21 §2.1: nothing on a row carries a merchant mark. Delete-only.
  if (isMerchantMarkKind(rule.ruleKind)) return [];
  // 2026-09-13 (ruling P12). For a category rule "clear" means UNCATEGORIZED -- a real undecided
  // state Needs review picks back up. NULL attribution is not undecided; it IS Household, so
  // clearing would not revert anything, it would assert something. And nothing records what the
  // row carried before (the same schema fact clearRuleFromTransactions states about categories),
  // so "put it back" is not information this application has. Delete-only for this kind.
  if (rule.ruleKind === 'attribution') return [];
  // v1.31.0 (R-08). THIS LINE is where "a rename revert ignores the date range" is decided, and as
  // of this release it is the only place that decides it. previewRuleClearAction and
  // deleteRuleAndClearAction each used to drop the scope themselves before calling in here, so one
  // decision was written in four places and a future "bounded rename revert is supported now"
  // change would have had to find all four. Both actions now pass their scope through unchanged.
  // The WRITE side agrees by construction rather than by a second copy: clearRuleFromTransactions
  // hands a rename to deleteRenameRule, which has no range parameter to ignore.
  if (rule.ruleKind === 'rename') return ruleImpactIds(ruleId, {}, ctx);
  if (rule.ruleKind === 'category') return ruleImpactIds(ruleId, scope, ctx);
  return getDb()
    .select({
      id: transactions.id,
      normalizedMerchant: transactions.normalizedMerchant,
      // Selected only so attributedToRule can be handed a whole row. A transfer rule can never
      // carry a window (AMOUNT_BOUND_KINDS), so this column changes nothing about the verdict.
      amountCents: transactions.amountCents,
    })
    .from(transactions)
    .where(and(eq(transactions.isTransfer, true), ...dateBounds(scope)))
    .orderBy(asc(transactions.id))
    .all()
    .filter(attributedToRule(rule, ctx))
    .map((row) => row.id);
}

/**
 * v1.24.0, the reported actual ask: when a merchant rule is added and re-applied, and the user
 * gets it wrong, the transactions are updated, and deleting the rule fixed nothing; deleting should
 * also remove the rule from transactions, for all dates or a date range.
 *
 * THERE IS NO UNDO, and that is a fact about the schema, not a choice: nothing anywhere records a
 * transaction's category from BEFORE a rule touched it (categorization_source is only
 * 'rule' | 'bayes' | 'manual' | 'none' and no rule id is ever stored -- schema.ts's transactions
 * table), so "put it back the way it was" is not information this application has. Clearing
 * therefore means UNCATEGORIZED: category_id = NULL, source = 'none', confidence = NULL, which is
 * exactly the state REVIEW_WHERE (below) selects, so every cleared row reappears in Needs review
 * for a person to decide deliberately. The dialogs say all of this in plain words before the click
 * -- that is the only "safety" available here, and pretending otherwise would be worse.
 *
 * Nothing is re-run afterward. Asked for literally (set those transactions as
 * uncategorized), and right on its own terms: re-running the remaining rules would let a broader
 * rule immediately re-categorize the very rows just cleared, so the button would look like it had
 * done nothing at all. A person who wants the other rules applied presses Run rules, deliberately,
 * and can see what that will do first.
 *
 * By kind:
 *  - category: clears the ruleClearIds/ruleImpactIds rows. Does NOT untrain: every row in scope is
 *    non-manual by construction, and the Bayes training set is only ever fed by a MANUAL decision
 *    (confirmCategory's train() call is its only writer), so there is nothing of this rule's doing
 *    in it to remove -- untraining here would corrupt counts that some human's confirmation, not
 *    this rule, put there.
 *  - transfer: writes is_transfer = false directly, on the currently-flagged rows (ruleClearIds'
 *    polarity note). Deliberately NOT routed through setTransferFlag: that function does RULE
 *    HOUSEKEEPING as part of its job (it creates the opposite-kind 'not_transfer' override, or
 *    deletes the 'transfer' rule, per merchant), which is exactly right for one person un-flagging
 *    one row and exactly wrong for a bulk revert whose whole purpose is to remove ONE rule and
 *    leave the rest of the rule set untouched -- it would invent a brand-new override rule as a
 *    side effect of deleting one.
 *  - not_transfer: NOT SUPPORTED, returns 0 and writes nothing. "Clearing" a not_transfer override
 *    would mean re-flagging its rows AS transfers, which is not a revert but a stronger positive
 *    claim -- and transfers are excluded from every report and budget, so it would silently move
 *    money out of every total. Delete-only for this kind; the UI does not offer the option, and
 *    this guard is here so a stale form or a second session cannot reach it anyway.
 *  - rename: the scope is IGNORED, always all rows, delegating to the deleteRenameRule flow (delete
 *    the rule, then applyRenameRules over everything). A rename is stored as display_description +
 *    display_source = 'rename' and applyRenameRules recomputes that from the rule set on every
 *    pass, clearing any row whose rule no longer resolves. So a "bounded" rename revert would
 *    leave the out-of-range rows carrying a display name whose rule is gone, and the NEXT rename
 *    pass -- triggered by saving, disabling or deleting any other rename rule -- would clear them
 *    too, silently, days later. All-or-nothing is the only stable answer, so the rename dialog
 *    shows no date fields at all. It is also the one kind that is genuinely reversible in fact:
 *    the bank's own text lives untouched in transactions.raw_description and a rename
 *    only ever wrote the display columns, which is why that dialog's copy promises the original
 *    descriptions back instead of warning about a category that cannot be recovered.
 */
export function clearRuleFromTransactions(input: { ruleId: number; scope?: RuleScope; at?: Date }): { rowsCleared: number } {
  const ctx = buildContext();
  const rule = ctx.rules.find((r) => r.id === input.ruleId);
  if (!rule) return { rowsCleared: 0 };
  if (rule.ruleKind === 'not_transfer') return { rowsCleared: 0 };
  // Ruling P12 again, guarded here as well as in ruleClearIds -- a stale form or a second session
  // must not reach a write this kind does not have.
  if (rule.ruleKind === 'attribution') return { rowsCleared: 0 };
  // Spec 2026-10-05 §2.2, 2026-10-21 §2.1: nothing on a row carries a merchant mark. Delete-only.
  if (isMerchantMarkKind(rule.ruleKind)) return { rowsCleared: 0 };
  if (rule.ruleKind === 'rename') {
    return { rowsCleared: deleteRenameRule({ pattern: rule.pattern, matchType: rule.matchType }).rowsCleared };
  }

  const ids = ruleClearIds(input.ruleId, input.scope ?? {}, ctx);
  if (ids.length === 0) return { rowsCleared: 0 };

  const at = nowIso(input.at ?? new Date());
  let rowsCleared = 0;
  // One unit of work: a crash midway through a 4000-row clear must not leave half the range
  // uncategorized and half still carrying the rule's category, which is a state no screen in the
  // app would explain.
  getDb().transaction((tx) => {
    for (let offset = 0; offset < ids.length; offset += ID_CHUNK) {
      const chunk = ids.slice(offset, offset + ID_CHUNK);
      // Chunked because SQLite has a bound-parameter ceiling and an unchunked id list has already
      // bitten this codebase once (see the note in dedup.ts that ID_CHUNK itself points at).
      rowsCleared +=
        rule.ruleKind === 'category'
          ? tx
              .update(transactions)
              .set({ categoryId: null, categorizationSource: 'none', confidence: null, newStore: false, updatedAt: at })
              .where(
                and(
                  inArray(transactions.id, chunk),
                  // Only rows that actually still carry something to clear, so the count returned
                  // is the honest "N transactions changed" the result message states. The id set
                  // is deliberately wider than this (it is the "Affects" set -- see
                  // ruleImpactIds): a row this rule WOULD categorize but has not yet, because
                  // nobody has re-run since the rule was written, is genuinely affected by the
                  // rule and genuinely has nothing to clear.
                  or(isNotNull(transactions.categoryId), ne(transactions.categorizationSource, 'none')),
                ),
              )
              .run().changes
          : tx
              .update(transactions)
              .set({ isTransfer: false, updatedAt: at })
              .where(and(inArray(transactions.id, chunk), eq(transactions.isTransfer, true)))
              .run().changes;
    }
  });

  return { rowsCleared };
}

/**
 * E3 (review): the predicate moved to src/lib/splits.ts, beside the table it asks about, because
 * the delete path in transactions.ts needs the same answer for the same reason. Its docblock there
 * carries the correlated-subquery warning this comment used to.
 */
/**
 * The confirmed state. Sets source = 'manual' (the Bayes training set),
 * upserts an exact merchant rule, and updates token counts, decrementing the
 * previous category on a recategorization.
 *
 * Returns `{ ok: false, reason: 'has_splits' }`, and does NOTHING (no category write, no rule, no
 * Bayes training), for a transaction that has splits. Spec ruling 2a: a split row is categorized
 * BY ITS PARTS (transaction_splits, see src/lib/splits.ts), never by the parent's own category_id,
 * so overwriting that column here would misrepresent what the transaction "is" AND poison the
 * categorizer -- this function trains Bayes and writes an exact merchant rule from whatever ONE
 * category it is given, which would then mis-categorize every OTHER, unsplit transaction from
 * this merchant on a signal that was only ever true for one arbitrarily-chosen part of this one.
 * Task 2b (v1.7.0) closed this same hole for the AUTOMATIC engine path (ELIGIBLE/REVIEW_WHERE,
 * below); this closes it for the MANUAL confirm path -- the per-row and bulk "Categorize" actions
 * -- which those predicates never touched. Callers must check this return value and report the skip.
 *
 * v1.13.0 ruling R4, fix round 1 (item AH / SEC-6). Returns `{ ok: false, reason:
 * 'owned_by_another', ownerName }`, and does NOTHING (same "nothing written" guarantee as the
 * has_splits case above), when `actorRole` is `'member'` and this merchant's exact category rule
 * was created by somebody else. The ownership check runs BEFORE the transaction row is touched at
 * all -- untraining the old category, writing the new one and training it are all downstream of a
 * successful rule write, never upstream of it -- so a refusal can never leave a half-applied
 * category sitting on a rule nobody agreed to.
 */
/**
 * 2026-09-15. WHICH RULE A CORRECTION EDITS -- task T10 / open question Q3 of
 * docs/superpowers/specs/2026-09-13-vendor-amount-person-rules-design.md.
 *
 * v1.39.0 shipped the gap knowingly and the help text had to say so out loud: correcting a row
 * always wrote the MERCHANT-WIDE exact rule, so once an amount rule existed under that merchant
 * the two could disagree. A household corrected a $130 insurance charge, watched the correction
 * take on the row, and the next import filed it the old way -- because the bounded rule still won
 * and still held its own answer. Nothing on screen explained it, and there was no reason to
 * suspect the rule you just edited was not the one deciding.
 *
 * So the correction now edits the rule that ACTUALLY decides this row: if exactly one bounded
 * exact rule covers the row's amount, that one; otherwise the merchant-wide rule, as before.
 *
 * EXACTLY ONE, and the strictness is the point. Two overlapping windows have no single obvious
 * target, and silently picking one -- the narrower, the older, whichever -- would be a guess that
 * edits a rule the person was not looking at. That is a worse failure than the one this closes,
 * because it is invisible in the same way and also destroys a rule that was doing its job. With
 * two candidates the merchant-wide rule stays the honest default, and matchRule's own precedence
 * (bounded beats unbounded) means the household sees the bounded answer keep winning, which is at
 * least a visible disagreement rather than a silent rewrite.
 *
 * Asked of the row's own text and of its store (v2.0.0), the two texts a store's rules are written
 * on. Null means the store's plain rule is the one to write.
 */
function teachTarget(normalizedMerchant: string, amountCents: number | null, ctx: CategorizeContext): MerchantRuleRecord | null {
  if (amountCents === null) return null;
  const texts = [normalizedMerchant, storeKey(normalizedMerchant, ctx)];
  const covering = ctx.rules.filter(
    (rule) =>
      rule.ruleKind === 'category' &&
      rule.matchType === 'exact' &&
      texts.includes(rule.pattern) &&
      rule.disabledAt === null &&
      // Skipped by matchRule, so it does not decide this row -- and is left untouched for when the
      // category is restored.
      !ruleCategoryArchived(rule) &&
      isBounded(rule) &&
      amountWithinBounds(amountCents, rule.amountMinCents, rule.amountMaxCents),
  );
  return covering.length === 1 ? (covering[0] as MerchantRuleRecord) : null;
}

/**
 * One wording, one place (MUST-19.11): what a person is told when they picked an archived category
 * somewhere that would normally also teach a rule. The pick is saved; the rule is not.
 */
export const ARCHIVED_CATEGORY_NO_RULE = 'No category rule was saved, because that category is archived.';

/** One wording, one place (MUST-19.11): the pick is saved; an Always ask row teaches no rule. */
export const ALWAYS_ASK_NO_RULE = 'No category rule was saved, because rows like this are set to Always ask.';

/** One wording, one place: accepting a stored guess whose category was archived after the guess. */
export const ARCHIVED_GUESS_ERROR =
  'That suggestion is an archived category, so it cannot be accepted. Choose a category for this one instead.';

/**
 * Archiving a category re-files the guesses already sitting in it: every Bayes-sourced row on that
 * category goes back through the engine, which can no longer pick it (classify) and so files the
 * row elsewhere or leaves it uncategorized. A subset of ELIGIBLE (source = 'bayes'), so rule rows
 * and hand picks are untouched -- the eligibility rule itself is not widened.
 */
export function refileGuessesInCategory(categoryId: number): EngineResult {
  const ids = getDb()
    .select({ id: transactions.id })
    .from(transactions)
    .where(and(eq(transactions.categoryId, categoryId), eq(transactions.categorizationSource, 'bayes')))
    .all()
    .map((row) => row.id);
  return runEngine(ids);
}

/**
 * A rule that would file rows into an archived category would never fire (ruleCategoryArchived),
 * so the learning paths below do not write one: a person may still pick an archived category for a
 * row by hand, but that pick teaches nothing. Checked by every writer of a category rule that
 * learns from a pick -- confirmCategory, createRulesFromRow and applyCategoryToMatching. The same
 * three writers also skip a store set to Always ask (askRuleFor), and write what they do learn as
 * the one rule on the store's key (writeStoreRule), whatever text the bank printed this time.
 */
function mayLearnCategoryRule(categoryId: number): boolean {
  return !isCategoryArchived(categoryId);
}

/**
 * Takes back what a purchase taught the guess and teaches it `categoryId` instead, or nothing.
 * The caller stores the same category in trained_category_id: what the purchase taught is read from
 * there, never worked out from what its store does now.
 */
function retrain(row: { normalizedMerchant: string; trainedCategoryId: number | null }, categoryId: number | null): void {
  if (row.trainedCategoryId === categoryId) return;
  const tokens = tokenize(row.normalizedMerchant);
  if (row.trainedCategoryId !== null) untrain(tokens, row.trainedCategoryId);
  if (categoryId !== null) train(tokens, categoryId);
}

export function confirmCategory(input: {
  transactionId: number;
  categoryId: number;
  userId: number;
  createRule?: boolean;
  /**
   * v1.57.1. The person chose to file this merchant this way from now on (setCategoryAction's
   * teach), so an exact rule the teach updates is turned back on if it was disabled. Every other
   * caller leaves it off: quick add and Mark paid teach with no rule choice on screen, and the
   * bulk and accept paths do not say so to the person.
   */
  enableDisabledRule?: boolean;
  /** The ACTOR's role, not the rule's. An admin may write over anyone's rule. */
  actorRole: 'admin' | 'member';
  at?: Date;
}): RuleGuardedWriteResult {
  const db = getDb();
  const at = input.at ?? new Date();
  const row = db
    .select({
      normalizedMerchant: transactions.normalizedMerchant,
      categoryId: transactions.categoryId,
      source: transactions.categorizationSource,
      trainedCategoryId: transactions.trainedCategoryId,
      // 2026-09-15 (T10): the teach path has to know which rule actually decides this row, and
      // that question is about the amount as much as the merchant.
      amountCents: transactions.amountCents,
    })
    .from(transactions)
    .where(eq(transactions.id, input.transactionId))
    .get();
  if (!row) throw new Error(`No transaction ${input.transactionId}`);
  if (transactionHasSplits(input.transactionId)) return { ok: false, reason: 'has_splits' };

  // Spec 2026-10-21 §2.1: a purchase that asks is saved and teaches nothing -- no rule, no training.
  // One that asks only because its store sells a bit of everything still learns when the person
  // said "from now on" in so many words (enableDisabledRule), which is how such a store stops asking.
  const ctx = buildContext();
  const asks = purchaseAsks(row.normalizedMerchant, row.amountCents, ctx);
  const teaches =
    input.createRule !== false &&
    row.normalizedMerchant.length > 0 &&
    mayLearnCategoryRule(input.categoryId) &&
    (!asks || (input.enableDisabledRule === true && askRuleFor(row.normalizedMerchant, row.amountCents, ctx) === null));
  const trainedCategoryId = !asks || teaches ? input.categoryId : null;

  if (row.source === 'manual' && row.categoryId !== null && row.categoryId === input.categoryId) {
    // Already confirmed to the same category: nothing to retrain, and nothing about the rule
    // changes either, so there is nothing for R4 to check.
    //
    // MUST-13.8: the matcher call sits on THIS path too. A transaction confirmed before a
    // loan rule existed could otherwise never be picked up by re-confirming it -- which is
    // exactly what a person does when they notice a payment did not get assigned. It is
    // cheap: applyPaymentMatchers bails on its first query when no loan rules exist.
    //
    // The cost is worth stating rather than hiding: bulkCategorizeAction loops
    // confirmCategory, so a 50-row bulk confirm makes 50 applyPaymentMatchers calls and, on a
    // household with no loans, 50 single-row indexed reads against an empty join. That is
    // a bounded, sub-millisecond cost on a user-initiated action, and it buys the property
    // that a person can always fix a missed assignment by re-confirming the row. Batching
    // it into the action layer would put a fifth caller in a sixth place and is the change
    // to make if that cost ever shows up in a profile.
    applyPaymentMatchers([input.transactionId], at);
    return { ok: true };
  }

  // R4 ownership check FIRST: resolved (and can refuse) before anything else below is touched.
  let ruleEnabledAgain = false;
  if (teaches) {
    const window = teachTarget(row.normalizedMerchant, row.amountCents, ctx);
    if (window !== null) {
      const upserted = upsertRuleFromCorrection({
        pattern: window.pattern,
        matchType: 'exact',
        ruleKind: 'category',
        categoryId: input.categoryId,
        amountMinCents: window.amountMinCents,
        amountMaxCents: window.amountMaxCents,
        createdBy: input.userId,
        actorRole: input.actorRole,
        at,
      });
      if (!upserted.ok) return { ok: false, reason: 'owned_by_another', ownerName: upserted.ownerName };
    } else {
      // v1.57.1: a rule somebody switched off is turned back on only when the person asked to file
      // the store this way from now on; every other teach changes its category and leaves it off.
      const written = writeStoreRule(
        {
          key: storeKey(row.normalizedMerchant, ctx),
          texts: [row.normalizedMerchant],
          decision: { kind: 'category', categoryId: input.categoryId },
          userId: input.userId,
          actorRole: input.actorRole,
          enableDisabled: input.enableDisabledRule === true,
          at,
        },
        ctx,
      );
      if (!written.ok) return { ok: false, reason: 'owned_by_another', ownerName: written.ownerName };
      ruleEnabledAgain = written.enabledAgain;
    }
  }

  retrain(row, trainedCategoryId);
  db.update(transactions)
    .set({
      categoryId: input.categoryId,
      categorizationSource: 'manual',
      confidence: null,
      newStore: false,
      selfFiled: false,
      trainedCategoryId,
      updatedAt: nowIso(at),
    })
    .where(eq(transactions.id, input.transactionId))
    .run();

  applyPaymentMatchers([input.transactionId], at);
  return ruleEnabledAgain ? { ok: true, ruleEnabledAgain: true } : { ok: true };
}

/**
 * Returns false, and does NOTHING (no category write, no rule deletion, no untraining), for a
 * transaction that has splits. Final pre-release review finding (2026-08-22): this is the
 * third sibling of confirmCategory/setTransferFlag above, and the one Task 2b's guard missed --
 * it is reached through the OTHER half of setCategoryAction's if/else (the empty-selection
 * branch), the same action confirmCategory's guard already protects the other half of.
 *
 * Why this one is dangerous rather than merely inconsistent: setTransactionSplits (see
 * src/lib/splits.ts) stamps categorization_source = 'manual' on the parent when splitting --
 * that is what pulls an auto-assigned Bayes row out of the review queue -- but, per design
 * ruling 2, it NEVER calls train(). So a split parent that a rule or Bayes had already
 * categorized before being split ends up 'manual' with a real category_id and NO training
 * behind it, breaking the one invariant this function's untrain() call relied on (that
 * 'manual' + a non-null category_id means THIS row's own tokens were the ones trained -- true
 * before splits existed, when confirmCategory was the only writer of 'manual' and always
 * paired it with a real train()). Left unguarded, clearing such a row untrains whatever OTHER,
 * unsplit transaction at the same merchant actually earned that training, and -- unconditionally,
 * regardless of category_id -- deletes that merchant's exact category rule too, poisoning the
 * categorizer for every future transaction from that merchant. Reproduced: confirm a control
 * transaction to a category (real training), then confirm/split a second transaction at the
 * SAME merchant and clear its category -- the control's own training and rule are erased even
 * though it was never touched.
 *
 * The blast radius stops at the categorizer, not the ledger: every split-aware aggregate reads
 * EFFECTIVE_CATEGORY (src/lib/splits.ts), which ignores the parent's own category_id entirely,
 * so a stray write here would not corrupt any total. But it WOULD leave category_id null on a
 * row whose split parts still carry real categories -- an inconsistent record for a column a
 * person was never shown a way to edit in the first place (the transactions page hides this
 * form for a split row; only a stale resubmit or a second household member's unrefreshed
 * session can still reach it). Refusing outright, like confirmCategory/setTransferFlag, avoids
 * both problems at once. Callers must check this return value; see setCategoryAction in
 * src/app/(app)/transactions/actions.ts, its only caller.
 */
export function clearCategory(input: {
  transactionId: number;
  userId: number;
  /**
   * v1.12.1 (item U / UX-2, rulings R4 and P5). REQUIRED, with no default, so the compiler makes
   * every call site say what it means. Picking "Uncategorized" from the row select on
   * /transactions used to delete that merchant's household-wide exact rule -- a change to how
   * everyone's future statements are filed, made by a mis-scroll over a <select> on a phone, with
   * nothing on screen to say it had happened. The deliberate control for deleting a rule is the
   * one that already exists: Settings -> Rules (deleteRuleAction, admin-only).
   */
  deleteRule: boolean;
  at?: Date;
}): boolean {
  const db = getDb();
  const row = db
    .select({
      normalizedMerchant: transactions.normalizedMerchant,
      trainedCategoryId: transactions.trainedCategoryId,
    })
    .from(transactions)
    .where(eq(transactions.id, input.transactionId))
    .get();
  if (!row) throw new Error(`No transaction ${input.transactionId}`);
  if (transactionHasSplits(input.transactionId)) return false;

  retrain(row, null);
  if (input.deleteRule) deleteExactRule(row.normalizedMerchant, 'category');

  db.update(transactions)
    .set({
      categoryId: null,
      categorizationSource: 'none',
      confidence: null,
      newStore: false,
      selfFiled: false,
      trainedCategoryId: null,
      updatedAt: nowIso(input.at ?? new Date()),
    })
    .where(eq(transactions.id, input.transactionId))
    .run();
  return true;
}

/**
 * Files purchases by hand under one category, or takes their category away (null) so they wait in
 * Review again. Rows only: no rule is written, which is what sets it apart from confirmCategory and
 * is why the caller settles what the store does next time first and passes a context read after it.
 *
 * Split rows and transfers have no category of their own to set, so they are skipped and returned.
 * A purchase from a store that asks teaches the guess nothing.
 */
export function fileRowsByHand(
  input: {
    rowIds: readonly number[];
    categoryId: number | null;
    /** Let loan and bill rules look at them. */
    matchPayments: boolean;
    /** A member who sees only their own files these: the household has still not seen their stores. */
    selfOnly?: boolean;
    at: Date;
  },
  ctx: CategorizeContext = buildContext(),
): { filed: number[]; skipped: number[] } {
  const { categoryId } = input;
  const ids = [...new Set(input.rowIds)];
  const rows = new Map(selectRowsByIds(ids).map((row) => [row.id, row]));
  const filed: number[] = [];
  const skipped: number[] = [];
  const groups = new Map<string, { selfFiled: boolean; trainedCategoryId: number | null; ids: number[] }>();
  getDb().transaction((tx) => {
    for (const id of ids) {
      const row = rows.get(id);
      if (row === undefined || row.hasSplits !== 0 || row.isTransfer) {
        skipped.push(id);
        continue;
      }
      filed.push(id);
      // The same answer again teaches nothing more.
      const same = row.source === 'manual' && row.categoryId === categoryId;
      const trainedCategoryId = same ? row.trainedCategoryId : purchaseAsks(row.normalizedMerchant, row.amountCents, ctx) ? null : categoryId;
      retrain(row, trainedCategoryId);
      const waited = row.categoryId === null || row.source === 'bayes' || row.newStore;
      const selfFiled = input.selfOnly === true && categoryId !== null && (row.selfFiled || waited);
      const group = groups.get(`${selfFiled}:${trainedCategoryId}`) ?? { selfFiled, trainedCategoryId, ids: [] };
      group.ids.push(id);
      groups.set(`${selfFiled}:${trainedCategoryId}`, group);
    }
    for (const { selfFiled, trainedCategoryId, ids: same } of groups.values()) {
      for (let offset = 0; offset < same.length; offset += ID_CHUNK) {
        tx.update(transactions)
          .set({
            categoryId,
            categorizationSource: categoryId === null ? 'none' : 'manual',
            confidence: null,
            newStore: false,
            selfFiled,
            trainedCategoryId,
            updatedAt: nowIso(input.at),
          })
          .where(inArray(transactions.id, same.slice(offset, offset + ID_CHUNK)))
          .run();
      }
    }
  });
  if (input.matchPayments && categoryId !== null) applyPaymentMatchers(filed, input.at);
  return { filed, skipped };
}

/**
 * E4. Would a transfer rule OTHER than this merchant's own exact one still claim this row?
 *
 * setTransferFlag deletes the exact rule when somebody un-flags a transfer, which is right as far
 * as it goes. It is not far enough: a `contains` transfer rule (the rules form writes them, and so
 * does a pack) goes on matching afterwards, so the next re-run re-flags the row and the person's
 * decision lasts until they next look. Asking matchRule with the exact rule removed from the set is
 * the only honest way to answer this -- the matcher owns what "matches" means, and a second copy of
 * that logic here is how the two would drift.
 */
function otherTransferRuleMatches(normalizedMerchant: string, ctx: CategorizeContext = buildContext()): boolean {
  const others = ctx.rules.filter(
    (rule) => !(rule.ruleKind === 'transfer' && rule.matchType === 'exact' && rule.pattern === normalizedMerchant),
  );
  return matchRule(normalizedMerchant, 'transfer', others) !== null;
}

/**
 * Returns `{ ok: false, reason: 'has_splits' }`, and does NOTHING (no is_transfer write, no rule
 * created or removed), for a transaction that has splits. Spec ruling 2a: a split's parts ARE its
 * categorization, and setTransactionSplits already refuses to split a transfer in the first place
 * (a transfer has no "category" to divide) -- so a split row should never legitimately reach
 * is_transfer = 1. Without this guard, flagging one a transfer anyway silently drops every one of
 * its split parts out of every report and budget (all of which exclude transfers, per
 * categoryBreakdown/categorySpend and friends), while the row keeps displaying its own
 * "Split - N parts" badge -- the money is gone with no visible sign why. Worse, marking it also
 * upserts a merchant rule, so the NEXT unsplit transaction from the same merchant would be
 * auto-flagged a transfer on the next import too. Task 2b (v1.7.0) closed the automatic-engine
 * side of this (ELIGIBLE/REVIEW_WHERE, above); this closes the manual "Mark transfer" side, which
 * those predicates never touched. Callers must check this return value and report the skip.
 *
 * v1.13.0 ruling R4, fix round 1 (item AH / SEC-6). Returns `{ ok: false, reason:
 * 'owned_by_another', ownerName }`, and does NOTHING (is_transfer untouched), when `actorRole` is
 * `'member'` and the transfer/not_transfer rule this flip would learn was created by somebody
 * else. Whichever rule the flip needs is resolved -- and can refuse -- BEFORE is_transfer is ever
 * written, so a refusal never leaves the flag flipped alongside a rule nobody agreed to.
 *
 * v1.13.1 ruling R4, fix round 2 (item BJ). The check above gates the rule this action WRITES;
 * the OPPOSITE-kind rule it removes as housekeeping (the two deleteExactRule calls below) was
 * deleted unconditionally, so a member re-flagging one transaction could delete an
 * admin-authored not_transfer or transfer rule with no ownership check at all. That rule is
 * now resolved HERE, in the same block and before is_transfer is written, and a member who
 * does not own it gets the whole action refused -- no row touched, no rule deleted -- exactly
 * as confirmCategory and upsertRuleFromCorrection already refuse for the rule they write.
 *
 * v1.27.0 item 1 (reported: adding items to a loan marked them
 * as transfers by default but also added a rule, so the next purchase from the same store would
 * be categorized as a transfer automatically, which was not wanted). `learnRule` splits the two things
 * this function used to do as one -- see its own docblock just below.
 */
export function setTransferFlag(input: {
  transactionId: number;
  isTransfer: boolean;
  userId: number;
  /** The ACTOR's role, not the rule's. An admin may write over anyone's rule. */
  actorRole: 'admin' | 'member';
  /**
   * v1.27.0 item 1 (the reported report). REQUIRED, with no default, so the compiler makes every
   * call site say what it means -- the same shape, for the same bug class, as clearCategory's
   * `deleteRule` above: a per-row UI action silently rewriting household-wide rules.
   *
   * Assigning one transaction to a loan used to arrive here with the assign editor's "Also mark
   * as a transfer" checkbox pre-armed ON, and this function does not only set `is_transfer` -- it
   * upserts an EXACT transfer rule for the merchant. So filing one reimbursement against a work
   * loan permanently taught the household that everything from that shop is a transfer, and the
   * next unrelated purchase there was auto-flagged out of spending on import. Nothing on screen
   * said a rule had been written.
   *
   * The distinction the flag encodes: a transfer rule is MERCHANT-driven -- a payroll deposit or
   * a credit-card payment is a transfer every single time, so learning the merchant is exactly
   * right. A loan payment is LINK-driven -- what makes it not-spending is the loan link, and the
   * merchant is incidental. Only the merchant-driven case may author a rule.
   *
   * `false` does NO rule work whatsoever: no upsert of a transfer/not_transfer rule, and no
   * housekeeping delete of the opposite-kind rule either. Both halves matter. Leaving only the
   * delete active would still mutate household rules from a loan assignment -- quietly removing
   * somebody's deliberate "not a transfer" override -- which is the same defect wearing the other
   * sign. Nothing being read or written about rules also means there is nothing to OWN, so the
   * `owned_by_another` refusal cannot arise on this path; the split refusal still does, and
   * `is_transfer` is still written exactly as before.
   *
   * `true` is today's behaviour, byte for byte, ownership refusals included.
   */
  learnRule: boolean;
  at?: Date;
}): RuleGuardedWriteResult {
  const db = getDb();
  const at = input.at ?? new Date();
  const row = db
    .select({ normalizedMerchant: transactions.normalizedMerchant })
    .from(transactions)
    .where(eq(transactions.id, input.transactionId))
    .get();
  if (!row) throw new Error(`No transaction ${input.transactionId}`);
  if (transactionHasSplits(input.transactionId)) return { ok: false, reason: 'has_splits' };

  // R-07: one definition of "the card-payment list matched this text", shared with
  // detectTransfer -- the not_transfer branch below only reaches the right conclusion while both
  // sides agree on what a match is.
  const matchesCardPattern = matchesCardPaymentPattern(row.normalizedMerchant);

  // v1.13.1 ruling R4, fix round 2 (item BJ): the OPPOSITE-kind rule this flip would remove as
  // housekeeping below (deleteExactRule at the end of this function) -- 'not_transfer' when
  // re-flagging as a transfer, 'transfer' when un-flagging -- is resolved and can refuse FIRST,
  // before the rule this flip WRITES (the block below) or is_transfer itself is ever touched. It
  // has to run before the write-side upsertRuleFromCorrection call, not after: that call both
  // checks AND WRITES the rule it owns in one step, so checking housekeeping ownership only
  // after it ran could refuse the whole action while still leaving a freshly-created rule behind
  // -- the "optional owner check that still deletes on a refusal" this fix explicitly rejects,
  // applied to a create instead of a delete.
  const housekeepingKind: RuleKind = input.isTransfer ? 'not_transfer' : 'transfer';
  if (input.learnRule && input.actorRole !== 'admin') {
    const owner = exactRuleOwner(row.normalizedMerchant, housekeepingKind);
    if (owner !== null && owner.createdBy !== null && owner.createdBy !== input.userId) {
      return { ok: false, reason: 'owned_by_another', ownerName: owner.ownerName };
    }
  }

  // R4 ownership check: whichever rule this flip would learn is resolved -- and can
  // refuse -- before is_transfer itself is ever written.
  //
  // v1.27.0 item 1: `learnRule` gates BOTH rule halves, and this is the write half. It is the
  // OUTERMOST condition on purpose rather than an `&& input.learnRule` bolted onto each branch --
  // the card-payment branch below is easy to read as "not really a rule write, just an override"
  // and would be exactly the kind of half-suppressed case this parameter exists to make
  // impossible. The housekeeping delete half is gated the same way, after the is_transfer write.
  if (input.learnRule && input.isTransfer) {
    // EXACT match only: a contains rule learned from an e-transfer description
    // would over-match every unrelated e-transfer.
    const upserted = upsertRuleFromCorrection({
      pattern: row.normalizedMerchant,
      matchType: 'exact',
      ruleKind: 'transfer',
      categoryId: null,
      createdBy: input.userId,
      actorRole: input.actorRole,
      at,
    });
    if (!upserted.ok) return { ok: false, reason: 'owned_by_another', ownerName: upserted.ownerName };
  } else if (input.learnRule && (matchesCardPattern || otherTransferRuleMatches(row.normalizedMerchant))) {
    /*
      Anything that would RE-CLAIM this row after the exact rule goes needs an override, not a
      deletion (review E4).

      The card-payment pattern list was the only such thing this branch knew about, because it is
      the only one with no rule behind it. But a `contains` transfer rule does exactly the same
      thing: deleting the exact rule for this merchant leaves the contains rule matching, and the
      next re-run puts the flag straight back over the person's decision. otherTransferRuleMatches
      asks the engine's own matcher, so this cannot drift from what the matcher actually does.
    */
    const upserted = upsertRuleFromCorrection({
      pattern: row.normalizedMerchant,
      matchType: 'exact',
      ruleKind: 'not_transfer',
      categoryId: null,
      createdBy: input.userId,
      actorRole: input.actorRole,
      at,
    });
    if (!upserted.ok) return { ok: false, reason: 'owned_by_another', ownerName: upserted.ownerName };
  }

  db.update(transactions)
    .set({ isTransfer: input.isTransfer, newStore: false, updatedAt: nowIso(at) })
    .where(eq(transactions.id, input.transactionId))
    .run();

  // v1.27.0 item 1: the housekeeping DELETE half, gated by the same `learnRule` as the write half
  // above. `learnRule: false` reaches here having touched no rule at all and leaves with the same
  // guarantee -- see the parameter's own docblock for why suppressing only the upsert would still
  // let a loan assignment delete a rule the household deliberately made.
  if (!input.learnRule) {
    return { ok: true };
  }
  if (input.isTransfer) {
    // Re-flagging as a transfer must undo any earlier "not a transfer" override
    // on this exact merchant, or detectTransfer's not_transfer check (which runs
    // first) would keep silently vetoing this very rule on every future re-run.
    // Ownership of this rule was already settled above (item BJ) -- a refusal never reaches here.
    deleteExactRule(row.normalizedMerchant, 'not_transfer');
  } else if (!matchesCardPattern) {
    // E4: the exact rule still goes -- an override plus the rule it overrides is two rules saying
    // opposite things about one merchant, and the household would have to read both to predict
    // either. The override above is what holds the line against everything else that matches.
    // Only a learned transfer rule (or a purely manual flag) could have flagged
    // this row — today's behaviour is unchanged: remove that rule.
    // Ownership of this rule was already settled above (item BJ) -- a refusal never reaches here.
    deleteExactRule(row.normalizedMerchant, 'transfer');
  }
  return { ok: true };
}

/**
 * 2026-09-13. The one engine function behind the kebab's "Create a rule…" dialog.
 *
 * Two reports. First: two insurance policies from one company were imported under whichever
 * category was corrected last, so everything went to home or auto; a rule needed to match vendor
 * plus amount, created from the kebab menu rather than automatically. Second: a rule should be
 * able to name a person too, not only a vendor, and even set household or an individual person.
 *
 * So it writes UP TO TWO RULES -- a category rule and an attribution rule, both carrying the same
 * amount window -- and then applies them to the merchant's own rows. Two rules rather than one
 * because a person is a separate rule KIND (ruling P8: a person column on a category row would
 * make a person-only rule a category rule with no category, which is the R-02 defect
 * ruleOutcomeMissing exists to refuse). The dialog says "Create 2 rules" in as many words.
 *
 * OWNERSHIP IS SETTLED BEFORE ANY ROW IS TOUCHED, which ruling R4 has required since v1.13.0 --
 * and it now spans TWO upserts, which is the new part. A member owning neither rule is refused
 * before anything is written. A member owning ONE of the two is the case that needs the
 * transaction: without it the first rule would be written, the second refused, and the household
 * left with half of what the dialog promised -- one new rule, no rows changed, and an error
 * message. So both upserts and every row write run inside one db.transaction, and a refusal on the
 * second throws a sentinel that the outer catch turns back into the ordinary refusal result, with
 * the first rule rolled back by the throw itself.
 *
 * IT DOES NOT INHERIT applyCategoryToMatching'S OVER-COUNT. That function discards
 * confirmCategory's `has_splits` refusal and reports every id it looked at, so a household with
 * split rows is told more was filed than was. Here the refusal is checked and the skipped rows are
 * counted and returned, so the result sentence is true.
 *
 * Spec: docs/superpowers/specs/2026-09-13-vendor-amount-person-rules-design.md, ruling P16.
 */
export interface RulesFromRowInput {
  normalizedMerchant: string;
  /** The window both rules carry; both null writes merchant-wide rules. */
  amountMinCents: number | null;
  amountMaxCents: number | null;
  /** The category to file matching rows as, or undefined for "leave the category as it is". */
  categoryId?: number;
  /**
   * The person to put matching rows on: a user id, or null for HOUSEHOLD. `undefined` -- a
   * distinct third value on purpose -- is "leave the person as it is", which is why this cannot
   * simply be `number | null`: null already means something.
   */
  attributedUserId?: number | null;
  userId: number;
  /** The ACTOR's role, not the rule's. An admin may write over anyone's rule. */
  actorRole: 'admin' | 'member';
  at?: Date;
}

export interface RulesFromRowPreview {
  /** Every non-transfer row from this merchant, window or no window. */
  merchantRows: number;
  /** Of those, the ones inside the window -- the rows the rules would actually reach. */
  matchingRows: number;
  categoryChanges: number;
  personChanges: number;
}

export type RulesFromRowResult =
  | { ok: true; rulesCreated: number; categoryChanged: number; personChanged: number; splitsSkipped: number }
  | { ok: false; reason: 'owned_by_another'; ownerName: string };

/** One wording, one place (MUST-19.11). */
export const RULE_FROM_ROW_NEEDS_AN_OUTCOME = 'Pick a category, a person, or both.';

/**
 * The rows a dialog's choices would reach: this merchant, not a transfer, inside the window.
 *
 * ONE indexed select (transactions_normalized_merchant_idx), bounded by the merchant -- not a
 * full-table pass. R-10's finding was about bulk rule operations each paying a whole scan; nothing
 * here scans past the merchant the person is looking at.
 *
 * The window is compared in JavaScript rather than in SQL, deliberately: `abs(amount_cents)
 * between ? and ?` written here would be a SECOND copy of amountWithinBounds, which
 * tests/ops/amount-bounds.test.ts refuses and src/lib/display-source.ts is the cautionary tale
 * for. One merchant's rows is a small enough set that the difference is not measurable.
 */
function rowsForRuleAuthoring(input: {
  normalizedMerchant: string;
  amountMinCents: number | null;
  amountMaxCents: number | null;
}) {
  return getDb()
    .select({
      id: transactions.id,
      amountCents: transactions.amountCents,
      categoryId: transactions.categoryId,
      attributedUserId: transactions.attributedUserId,
    })
    .from(transactions)
    .where(and(eq(transactions.normalizedMerchant, input.normalizedMerchant), eq(transactions.isTransfer, false)))
    .orderBy(asc(transactions.id))
    .all();
}

export function previewRulesFromRow(input: RulesFromRowInput): RulesFromRowPreview {
  const all = rowsForRuleAuthoring(input);
  const matching = all.filter((row) => amountWithinBounds(row.amountCents, input.amountMinCents, input.amountMaxCents));
  return {
    merchantRows: all.length,
    matchingRows: matching.length,
    categoryChanges:
      input.categoryId === undefined ? 0 : matching.filter((row) => row.categoryId !== input.categoryId).length,
    personChanges:
      input.attributedUserId === undefined
        ? 0
        : matching.filter((row) => row.attributedUserId !== input.attributedUserId).length,
  };
}

/** Thrown by the second upsert so the first one's write is rolled back with it. Never escapes. */
class RuleOwnedRefusal extends Error {
  constructor(readonly ownerName: string) {
    super('rule owned by another member');
  }
}

export function createRulesFromRow(input: RulesFromRowInput): RulesFromRowResult {
  if (input.categoryId === undefined && input.attributedUserId === undefined) {
    // A programmer error, thrown rather than returned, the same shape and for the same reason as
    // the refusals in upsertRuleFromCorrection: the dialog refuses this combination in words a
    // person can act on, so reaching here means a caller was written that did not.
    throw new Error(RULE_FROM_ROW_NEEDS_AN_OUTCOME);
  }

  const db = getDb();
  const at = input.at ?? new Date();
  const ctx = buildContext();
  const rows = rowsForRuleAuthoring(input).filter((row) =>
    amountWithinBounds(row.amountCents, input.amountMinCents, input.amountMaxCents),
  );

  try {
    return db.transaction((tx) => {
      let rulesCreated = 0;

      // BOTH rules first, before any row is touched -- ruling R4's invariant, now spanning two
      // writes. upsertRuleFromCorrection goes through getDb(), which inside a better-sqlite3
      // transaction resolves to this same connection, so its writes are part of this unit of work
      // and a throw below rolls them back.
      if (
        input.categoryId !== undefined &&
        mayLearnCategoryRule(input.categoryId) &&
        askRuleFor(input.normalizedMerchant, null, ctx) === null
      ) {
        const windowed = input.amountMinCents !== null || input.amountMaxCents !== null;
        const upserted = windowed
          ? upsertRuleFromCorrection({
              pattern: input.normalizedMerchant,
              matchType: 'exact',
              ruleKind: 'category',
              categoryId: input.categoryId,
              amountMinCents: input.amountMinCents,
              amountMaxCents: input.amountMaxCents,
              createdBy: input.userId,
              actorRole: input.actorRole,
              at,
            })
          : writeStoreRule(
              {
                key: storeKey(input.normalizedMerchant, ctx),
                texts: [input.normalizedMerchant],
                decision: { kind: 'category', categoryId: input.categoryId },
                userId: input.userId,
                actorRole: input.actorRole,
                enableDisabled: false,
                at,
              },
              ctx,
            );
        if (!upserted.ok) throw new RuleOwnedRefusal(upserted.ownerName);
        rulesCreated += 1;
      }

      if (input.attributedUserId !== undefined) {
        const upserted = upsertRuleFromCorrection({
          pattern: input.normalizedMerchant,
          matchType: 'exact',
          ruleKind: 'attribution',
          categoryId: null,
          attributedUserId: input.attributedUserId,
          amountMinCents: input.amountMinCents,
          amountMaxCents: input.amountMaxCents,
          createdBy: input.userId,
          actorRole: input.actorRole,
          at,
        });
        if (!upserted.ok) throw new RuleOwnedRefusal(upserted.ownerName);
        rulesCreated += 1;
      }

      let categoryChanged = 0;
      let splitsSkipped = 0;
      if (input.categoryId !== undefined) {
        for (const row of rows) {
          // createRule: false -- the rule was resolved once above, for the whole batch, and
          // re-checking ownership per row would ask the same question N times.
          const written = confirmCategory({
            transactionId: row.id,
            categoryId: input.categoryId,
            userId: input.userId,
            createRule: false,
            actorRole: input.actorRole,
            at,
          });
          // A split row's parts ARE its categorization (spec ruling 2a), so it is skipped -- and,
          // unlike applyCategoryToMatching, SAID to be skipped.
          if (!written.ok) splitsSkipped += 1;
          else if (row.categoryId !== input.categoryId) categoryChanged += 1;
        }
      }

      let personChanged = 0;
      if (input.attributedUserId !== undefined) {
        const target = input.attributedUserId;
        const ids = rows.filter((row) => row.attributedUserId !== target).map((row) => row.id);
        for (let offset = 0; offset < ids.length; offset += ID_CHUNK) {
          // Chunked for SQLite's bound-parameter ceiling, the same way every other bulk write here
          // is -- see the note ID_CHUNK itself points at in dedup.ts.
          const chunk = ids.slice(offset, offset + ID_CHUNK);
          personChanged += tx
            .update(transactions)
            .set({ attributedUserId: target, updatedAt: nowIso(at) })
            .where(inArray(transactions.id, chunk))
            .run().changes;
        }
      }

      return { ok: true as const, rulesCreated, categoryChanged, personChanged, splitsSkipped };
    });
  } catch (error) {
    if (error instanceof RuleOwnedRefusal) {
      return { ok: false, reason: 'owned_by_another', ownerName: error.ownerName };
    }
    throw error;
  }
}

/**
 * "Apply category to all N matching transactions + create rule" (bulk action).
 *
 * v1.13.0 ruling R4, fix round 1 (item AH / SEC-6). Returns `{ ok: false, reason:
 * 'owned_by_another', ownerName }` and touches NO row at all when `actorRole` is `'member'` and
 * this merchant's exact category rule was created by somebody else. The rule is resolved -- and
 * can refuse -- BEFORE the loop over matching transaction ids even starts, so a refusal can never
 * leave some rows categorized against a rule the household never agreed to and others not (a
 * half-applied bulk action would be worse than an all-or-nothing refusal).
 */
export function applyCategoryToMatching(input: {
  normalizedMerchant: string;
  categoryId: number;
  userId: number;
  /** The ACTOR's role, not the rule's. An admin may write over anyone's rule. */
  actorRole: 'admin' | 'member';
  at?: Date;
}): CategoryMatchResult {
  const ids = getDb()
    .select({ id: transactions.id })
    .from(transactions)
    .where(
      and(
        eq(transactions.normalizedMerchant, input.normalizedMerchant),
        eq(transactions.isTransfer, false),
        or(ne(transactions.categoryId, input.categoryId), isNull(transactions.categoryId)),
      ),
    )
    .all()
    .map((row) => row.id);

  if (ids.length === 0) return { ok: true, count: 0 };

  // R4 ownership check FIRST: resolved -- and can refuse -- before any of the matching rows
  // below are touched. No rule at all for an archived category (mayLearnCategoryRule), nor for a
  // merchant set to Always ask (spec 2026-10-21 §2.1).
  const ctx = buildContext();
  if (mayLearnCategoryRule(input.categoryId) && askRuleFor(input.normalizedMerchant, null, ctx) === null) {
    const upserted = writeStoreRule(
      {
        key: storeKey(input.normalizedMerchant, ctx),
        texts: [input.normalizedMerchant],
        decision: { kind: 'category', categoryId: input.categoryId },
        userId: input.userId,
        actorRole: input.actorRole,
        enableDisabled: false,
        at: input.at ?? new Date(),
      },
      ctx,
    );
    if (!upserted.ok) return { ok: false, reason: 'owned_by_another', ownerName: upserted.ownerName };
  }

  for (const id of ids) {
    // createRule: false -- the rule for this merchant was just resolved above, once, for the
    // whole batch; confirmCategory must not attempt (and re-check ownership on) it again per row.
    confirmCategory({
      transactionId: id,
      categoryId: input.categoryId,
      userId: input.userId,
      createRule: false,
      actorRole: input.actorRole,
      at: input.at,
    });
  }
  return { ok: true, count: ids.length };
}

/** A merchant mark's candidate rows (candidateRowsFor), counted per merchant. */
function merchantMarkCandidates(): { normalizedMerchant: string; c: number }[] {
  return getDb()
    .select({ normalizedMerchant: transactions.normalizedMerchant, c: sql<number>`count(*)` })
    .from(transactions)
    .where(candidateRowsFor('always_ask'))
    .groupBy(transactions.normalizedMerchant)
    .all();
}

/**
 * Spec 2026-10-21 §2.1, and decision 8 of that plan: "Matches N transactions" -- one count, read by
 * the Always ask dialog (for text not saved yet) and by an Always ask rule's Affects column on the
 * Rules page (ruleImpactCounts, ruleImpactIds). v1.56.1 (review M-4) fixed what it means in both:
 * every non-transfer row whose merchant the text matches, WHETHER OR NOT another Always ask rule
 * matches that row too. Overlap is not handed to one winner because two Always ask rules never
 * disagree -- whichever wins, the row is asked about -- and a winner-only figure is not one the
 * dialog can state for text nobody has saved. The pattern is trimmed and uppercased the way
 * upsertRuleFromCorrection stores it. `groups` lets ruleImpactCounts pass rows it already counted.
 *
 * Send back (below) offers only the rows REVIEW_WHERE would show once cleared: filed by a rule or a
 * guess, with a category, not a transfer, no split parts and no loan link, so a person's own
 * decision never goes back. The two `not exists` clauses stay inside `.where()`, never the select
 * list (transactionHasSplits' docblock says why).
 */
export function alwaysAskMatchCount(
  input: { pattern: string; matchType: MatchType },
  groups: readonly { normalizedMerchant: string; c: number }[] = merchantMarkCandidates(),
  ctx: CategorizeContext = buildContext(),
): number {
  const pattern = input.pattern.trim().toUpperCase();
  if (pattern.length === 0) return 0;
  let total = 0;
  for (const group of groups) {
    if (askPatternMatches(pattern, input.matchType, group.normalizedMerchant, ctx)) total += group.c;
  }
  return total;
}

/** An exact Always ask text also speaks for the store of that name, whatever the bank printed (v2.0.0). */
function askPatternMatches(pattern: string, matchType: MatchType, normalizedMerchant: string, ctx: CategorizeContext): boolean {
  if (patternMatches(pattern, matchType, normalizedMerchant)) return true;
  return matchType === 'exact' && normalizedMerchant !== '' && storeKey(normalizedMerchant, ctx) === pattern;
}

/** An Always ask rule that can fire: on, and of a shape matchRule accepts (no word match, no window). */
function alwaysAskRuleOn(rule: MerchantRuleRecord): boolean {
  return rule.ruleKind === 'always_ask' && rule.disabledAt === null && matchTypeAllowedForKind(rule.matchType, rule.ruleKind) && !isBounded(rule);
}

/** The row-level half of alwaysAskMatchCount, for the paths that need ids rather than a count. */
function alwaysAskRowMatches(rule: MerchantRuleRecord, normalizedMerchant: string, ctx: CategorizeContext): boolean {
  return alwaysAskRuleOn(rule) && askPatternMatches(rule.pattern.trim().toUpperCase(), rule.matchType, normalizedMerchant, ctx);
}

export function alwaysAskSendBackIds(ruleId: number): number[] {
  const ctx = buildContext();
  const rule = ctx.rules.find((candidate) => candidate.id === ruleId);
  if (!rule || !alwaysAskRuleOn(rule)) return [];
  const candidates = getDb()
    .select({ id: transactions.id, merchant: transactions.normalizedMerchant })
    .from(transactions)
    .where(
      and(
        inArray(transactions.categorizationSource, ['rule', 'bayes']),
        isNotNull(transactions.categoryId),
        eq(transactions.isTransfer, false),
        sql`not exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id})`,
      ),
    )
    .orderBy(asc(transactions.id))
    .all()
    .filter((row) => alwaysAskRowMatches(rule, row.merchant, ctx))
    .map((row) => row.id);
  // The link table is consulted through loans.ts here, not named in this file (MUST-13.2 guard).
  const linked = loanLinksForTransactions(candidates);
  return candidates.filter((id) => !linked.has(id));
}

export function sendAlwaysAskRowsToReview(input: { ruleId: number; at?: Date }): { sent: number } {
  const ids = alwaysAskSendBackIds(input.ruleId);
  if (ids.length === 0) return { sent: 0 };
  const updatedAt = nowIso(input.at);
  // No untrain: a rule-filed row and a guess on an Always ask merchant were never trained.
  getDb().transaction((tx) => {
    for (let offset = 0; offset < ids.length; offset += ID_CHUNK) {
      tx.update(transactions)
        .set({ categoryId: null, categorizationSource: 'none', confidence: null, newStore: false, updatedAt })
        .where(inArray(transactions.id, ids.slice(offset, offset + ID_CHUNK)))
        .run();
    }
  });
  return { sent: ids.length };
}

/**
 * Review queue = uncategorized rows, auto-assigned-but-unconfirmed Bayes rows, and rows a broad or
 * preset rule filed for a store nobody has seen before (new_store, v2.0.0; see runEngine).
 * Transfers are excluded: spec section 3 removes them from all spend/income
 * reporting, so they never need a category. Split rows are excluded too (spec ruling 2a,
 * v1.7.0): a split row is categorized by its parts (see the comment on ELIGIBLE above, and
 * src/lib/splits.ts), so a transaction that was genuinely uncategorized before being split --
 * category_id stays NULL, since a split never invents or overwrites the parent's own category
 * -- must not nag here forever just because that column is still empty. Served by
 * transaction_splits_txn_idx (migration 0009).
 *
 * A row with any loan_payments link is excluded too (2026-08-30 fix). Assigning a transaction to
 * a loan writes a loan_payments row and, by design (MUST-13.2, src/lib/loans.ts), never touches
 * category_id or categorization_source -- a loan payment stays in its spending category and in
 * every budget. Without this clause a loan-linked row a person had already dealt with kept
 * coming back to this queue forever, because nothing about ITS category ever changed even
 * though a decision about the row plainly had been made. A loan link IS that decision, the same
 * way confirming a category or splitting a row already is one -- so it takes the row out of the
 * queue for the same reason those do. Unassigning the link (unassignTransactionFromLoan,
 * src/lib/loans.ts) undoes the decision, so a row with no link left is undecided again and comes
 * right back. This is like the not-a-split-row clause immediately above -- a correlated `not
 * exists` in a `.where()` predicate, never a computed `.select()` field: the same warning
 * applies (see transactionHasSplits' own docblock, below) -- a bare `txn_id` interpolated into a
 * raw `sql` fragment used as a SELECT-list value is not table-qualified the way it is inside a
 * `.where()` condition, so putting this in a select list would let the correlated subquery's
 * `txn_id` resolve against loan_payments' OWN row instead of this outer transactions row,
 * matching every transaction the moment ANY loan link exists anywhere. Served by
 * loan_payments_txn_idx (migration 0007) -- no new index, no migration needed.
 *
 * v1.60.0: the first two terms are literal SQL, word for word the predicate of the partial index
 * transactions_review_idx (drizzle/0035), so the count the layout runs on every page reads that
 * index. With the values bound as parameters SQLite could match the index only by planning the
 * statement a second time once the values were bound, on every call. Same meaning as the
 * eq/isNull/or form they replace.
 */
export const REVIEW_WHERE = and(
  sql`${transactions.isTransfer} = 0`,
  sql`(${transactions.categoryId} is null or ${transactions.categorizationSource} = 'bayes' or ${transactions.newStore} = 1)`,
  sql`not exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id})`,
  sql`not exists (select 1 from ${loanPayments} where ${loanPayments.txnId} = ${transactions.id})`,
);

/**
 * The half of the review queue that already carries a category for a person to accept or change: a
 * guess, or a rule's answer for a new store. The other half (REVIEW_UNCATEGORIZED_WHERE) has none.
 * Within REVIEW_WHERE the two are exclusive and cover everything, because every writer that clears
 * category_id also clears the source and new_store in the same write.
 *
 * Both narrow REVIEW_WHERE (`and(REVIEW_WHERE, REVIEW_SUGGESTED_WHERE)`, buildWhere in
 * src/lib/transactions.ts) and are never used alone. The category is checked as well as the source,
 * so a writer that broke that pairing would drop out of both chips rather than be miscounted here.
 */
export const REVIEW_SUGGESTED_WHERE = and(
  isNotNull(transactions.categoryId),
  or(eq(transactions.categorizationSource, 'bayes'), eq(transactions.newStore, true)),
);

/**
 * What "uncategorized" means, as a filter: no category of its own AND no split parts. A split
 * row's categories live in transaction_splits and its own category_id stays null (setTransactionSplits
 * never invents one), so a bare `category_id is null` listed every split row as uncategorized
 * while the split-aware reports counted it under its parts -- a
 * cluster header and its drill-down list that disagreed. Every "uncategorized" filter uses this.
 *
 * A `.where()` predicate, never a select field, for the reason transactionHasSplits gives
 * (src/lib/splits.ts): only in a condition is the correlated subquery's column table-qualified.
 */
export const UNCATEGORIZED_WHERE: SQL = sql`(${transactions.categoryId} is null and not exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id}))`;

/** The review queue's uncategorized tab. REVIEW_WHERE already excludes split rows; this is the
 *  same definition every other "uncategorized" filter uses, so the two can never drift. */
export const REVIEW_UNCATEGORIZED_WHERE = UNCATEGORIZED_WHERE;

export function reviewQueueIds(limit = 100, offset = 0): number[] {
  return getDb()
    .select({ id: transactions.id })
    .from(transactions)
    .where(REVIEW_WHERE)
    .orderBy(asc(transactions.date), asc(transactions.id))
    .limit(limit)
    .offset(offset)
    .all()
    .map((row) => row.id);
}

/**
 * Wrapped in React `cache`, so the app layout and the page under it share one count per server
 * request. Outside a server render `cache` holds nothing and every call counts afresh.
 */
export const reviewQueueCount = cache((): number => {
  const row = getDb()
    .select({ c: sql<number>`count(*)` })
    .from(transactions)
    .where(REVIEW_WHERE)
    .get();
  return row?.c ?? 0;
});

// ------------------------------------------------- merchant renames (v1.4)

/**
 * The rename text a merchant resolves to, or null when no rename rule matches.
 *
 * v1.31.0 R-02: a rename rule with no target text is skipped by matchRule itself now
 * (ruleOutcomeMissing, rules.ts) rather than winning here and resolving to null -- so a merchant
 * covered by both an empty rename rule and a shorter real one gets the real one's text. The
 * emptiness test below is kept for the narrowing, and says the same thing as the skip.
 */
export function resolveRename(normalizedMerchant: string, ctx: CategorizeContext): string | null {
  return resolveRenameRule(normalizedMerchant, ctx)?.renameTo ?? null;
}

/**
 * WHICH rename rule a merchant resolves to -- resolveRename's own answer, before it is narrowed to
 * the text. The two are one function with two projections, which is the point.
 *
 * v1.31.0 (review finding R-09, P3). Three surfaces asked "does this merchant have a rename?" and
 * three answered it differently: this file treated `null` and `''` alike, /transactions' page
 * tested `rule.renameTo !== null` only (so an empty target would have rendered an attribution card
 * for a rename of ""), and reports.ts's topMerchants wrote `rule?.renameTo ?? row.normalizedMerchant`
 * (so an empty target would have folded a whole merchant bucket under the display name ""). All
 * three are latent today -- every writer refuses an empty target, and as of R-02 matchRule skips
 * such a row at the choke point (ruleOutcomeMissing, rules.ts) -- which is exactly why they are
 * P3 and exactly why they are worth collapsing now rather than after somebody relaxes a writer.
 *
 * So this is the shared definition the other two now call, rather than a fourth writing of it.
 * The emptiness test is kept here even though matchRule can no longer hand back such a row: it is
 * what gives the `string` return type its narrowing, and it says the same thing ruleOutcomeMissing
 * says, in the one place a caller that needs the RULE (its pattern, its id -- rename attribution
 * on the transactions row) can get it without asking a second question.
 */
export function resolveRenameRule(normalizedMerchant: string, ctx: CategorizeContext): MerchantRuleRecord | null {
  const rule = matchRule(normalizedMerchant, 'rename', ctx.rules);
  if (!rule || rule.renameTo === null || rule.renameTo.length === 0) return null;
  return rule;
}

/**
 * Applies rename rules to the given rows (all rows when txnIds is omitted).
 *
 * PRECEDENCE IS manual > loan > rename > unset, and it is NOT restated here -- it is
 * DISPLAY_SOURCE_PRECEDENCE (src/lib/display-source.ts), which this function reads through
 * `displaySourcesAbove('rename')` below. See that module for ruling R24's argument and for the
 * defect that made it necessary: this docblock used to say "manual > rename > unset", written
 * before display_source = 'loan' existed, and the SELECT below excluded only 'manual' -- so a
 * rename pass overwrote the loan label on a linked transaction, after which unlinking reverted
 * nothing and the loan pages showed the merchant name instead of "Loan to <name>".
 *
 *   - a row labelled by a source ABOVE 'rename' (manual, loan) is never read or written here.
 *   - a matching rule sets display_description + display_source = 'rename'.
 *   - a row previously set by a rule that no longer matches is cleared back to raw.
 *
 * On unlink, the row is handed BACK to the rules: revertLoanDescription clears the 'loan' label
 * and unassignFromLoanAction (src/app/(app)/transactions/actions.ts) then calls this function for
 * that one id, so the rename reappears immediately rather than at the next unrelated pass. That
 * call lives in the action rather than in src/lib/loans.ts to respect the MUST-13.2 boundary that
 * file's own header describes.
 *
 * raw_description and normalized_merchant are never written, so the frozen dedup
 * hash and every categorizer input are untouched by anything in this function.
 */
export function applyRenameRules(txnIds?: number[], ctx: CategorizeContext = buildContext()): number {
  const db = getDb();
  const scope = txnIds === undefined ? undefined : txnIds;
  if (scope !== undefined && scope.length === 0) return 0;

  const columns = {
    id: transactions.id,
    normalizedMerchant: transactions.normalizedMerchant,
    displayDescription: transactions.displayDescription,
    displaySource: transactions.displaySource,
  } as const;

  const rows: {
    id: number;
    normalizedMerchant: string;
    displayDescription: string | null;
    displaySource: DisplaySource | null;
  }[] = [];

  // Ruling R24: every source ABOVE 'rename' is out of scope for this pass -- not a hard-coded
  // 'manual', which is what let a rename overwrite a loan label. notInArray() rather than ne() so
  // adding a fourth source to DISPLAY_SOURCE_PRECEDENCE needs no edit here.
  const outranksRename = notInArray(transactions.displaySource, displaySourcesAbove('rename'));

  if (scope === undefined) {
    rows.push(...db.select(columns).from(transactions).where(outranksRename).all());
    // notInArray() drops NULLs in SQL three-valued logic, so fetch NULL display_source rows too.
    rows.push(...db.select(columns).from(transactions).where(isNull(transactions.displaySource)).all());
  } else {
    for (let offset = 0; offset < scope.length; offset += ID_CHUNK) {
      const chunk = scope.slice(offset, offset + ID_CHUNK);
      rows.push(
        ...db
          .select(columns)
          .from(transactions)
          .where(and(inArray(transactions.id, chunk), outranksRename))
          .all(),
      );
      // notInArray() drops NULLs in SQL three-valued logic, so fetch NULL display_source rows too.
      rows.push(
        ...db
          .select(columns)
          .from(transactions)
          .where(and(inArray(transactions.id, chunk), isNull(transactions.displaySource)))
          .all(),
      );
    }
  }

  const at = nowIso();
  let changed = 0;

  /*
    E5 (review). ONE RESOLUTION PER MERCHANT, not per row.

    resolveRename walks the rename rules; this loop called it once for every row, so a table of
    5,000 rows against 300 rules walked that list 5,000 times to produce at most a few hundred
    distinct answers. Every other table walker in this file already memoizes per merchant through
    ruleAttributor -- this pass was the one that did not.
  */
  const renames = new Map<string, string | null>();
  const renameFor = (merchant: string): string | null => {
    const seen = renames.get(merchant);
    if (seen !== undefined) return seen;
    const resolved = resolveRename(merchant, ctx);
    renames.set(merchant, resolved);
    return resolved;
  };

  db.transaction((tx) => {
    for (const row of rows) {
      const rename = renameFor(row.normalizedMerchant);

      if (rename === null) {
        // Only clear what a rule set; a NULL display_source row has nothing to clear.
        if (row.displaySource === 'rename') {
          tx.update(transactions)
            .set({ displayDescription: null, displaySource: null, updatedAt: at })
            .where(eq(transactions.id, row.id))
            .run();
          changed += 1;
        }
        continue;
      }

      if (row.displaySource === 'rename' && row.displayDescription === rename) continue;

      tx.update(transactions)
        .set({ displayDescription: rename, displaySource: 'rename', updatedAt: at })
        .where(eq(transactions.id, row.id))
        .run();
      changed += 1;
    }
  });

  return changed;
}

/**
 * "This transaction only": manual outranks every rule, and is never overwritten by one.
 *
 * PRECEDENCE IS READ, NOT ASSUMED (ruling R24, finding B-1). This is the THIRD writer of
 * display_description, and the ruling that declared the order enumerated only the other two --
 * applyRenameRules above and applyLoanDescription (src/lib/loans.ts). It consulted
 * src/lib/display-source.ts on neither of its two paths, and its CLEAR path nulled both columns
 * unconditionally: renaming a loan-linked row to nothing (the dialog invites it -- "Leave it empty
 * to go back to the bank's wording") destroyed the loan label, applyRenameRules then stamped the
 * merchant's name over it, and unlinking repaired nothing because revertLoanDescription only
 * clears a row still labelled 'loan'. A live car payment read as an ordinary purchase on the loan
 * pages, and the only way back was to unlink and re-link.
 *
 * So both paths now go through displaySourceMayWrite. With 'manual' at the top of
 * DISPLAY_SOURCE_PRECEDENCE the gate refuses nothing today, and that is deliberate rather than
 * decorative: the alternative -- leaving the top-ranked writer to KNOW it is top-ranked -- is
 * precisely the assumption that broke here, and it would break again the moment a source is added
 * above 'manual'. tests/ops/display-source-writers.test.ts is what makes it stay true.
 *
 * CLEARING HANDS THE ROW DOWN THE ORDER, not to the rules. The step below 'manual' is 'loan', so
 * restoreLoanDescription (src/lib/loans.ts) gets the row first and relabels it when a manual loan
 * link is still there; applyRenameRules then leaves that label alone by the same precedence, and
 * takes the row only when no link claims it. Asking loans.ts rather than rebuilding the label here
 * keeps the loan wording, its direction rule and its own gate in the one file that owns them.
 */
export function setTransactionDisplayName(input: {
  transactionId: number;
  displayDescription: string | null;
  userId: number;
  at?: Date;
}): void {
  const trimmed = input.displayDescription === null ? null : input.displayDescription.trim();
  const db = getDb();
  const at = nowIso(input.at);

  const row = db
    .select({ displaySource: transactions.displaySource })
    .from(transactions)
    .where(eq(transactions.id, input.transactionId))
    .get();
  if (row === undefined || !displaySourceMayWrite('manual', row.displaySource)) return;

  if (trimmed === null || trimmed.length === 0) {
    db.update(transactions)
      .set({ displayDescription: null, displaySource: null, updatedAt: at })
      .where(eq(transactions.id, input.transactionId))
      .run();
    // Down the precedence order, one step at a time: the loan link first, then the rules.
    restoreLoanDescription(input.transactionId, input.at);
    applyRenameRules([input.transactionId]);
    return;
  }

  db.update(transactions)
    .set({ displayDescription: trimmed, displaySource: 'manual', updatedAt: at })
    .where(eq(transactions.id, input.transactionId))
    .run();
}

/**
 * "All matching + future": create/update the rule, then bulk-apply it retroactively.
 *
 * v1.13.0 ruling R4 (item AH / SEC-6). Now threads `actorRole` through to `upsertRuleFromCorrection`
 * and can refuse. A refused upsert must not bulk-apply anything: the rule the household has is
 * unchanged, so a retroactive pass would rewrite rows to a name nobody agreed on.
 */
export function upsertRenameRule(input: {
  pattern: string;
  matchType: MatchType;
  renameTo: string;
  userId: number;
  /** The ACTOR's role, not the rule's. An admin may write over anyone's rule. */
  actorRole: 'admin' | 'member';
  at?: Date;
}): { ok: true; ruleId: number; rowsUpdated: number } | { ok: false; reason: 'owned_by_another'; ownerName: string } {
  const renameTo = input.renameTo.trim();
  if (renameTo.length === 0) throw new Error('A rename rule needs a non-empty display name');
  if (input.pattern.trim().length === 0) throw new Error('A rename rule needs a pattern');

  const result = upsertRuleFromCorrection({
    pattern: input.pattern,
    matchType: input.matchType,
    ruleKind: 'rename',
    categoryId: null,
    renameTo,
    createdBy: input.userId,
    actorRole: input.actorRole,
    at: input.at,
  });
  if (!result.ok) return result;
  const rowsUpdated = applyRenameRules(undefined, buildContext());
  return { ok: true, ruleId: result.ruleId, rowsUpdated };
}

export function deleteRenameRule(input: { pattern: string; matchType: MatchType }): {
  ruleId: number | null;
  rowsCleared: number;
} {
  const existing = listRules('rename').find((rule) => rule.pattern === input.pattern && rule.matchType === input.matchType);
  if (!existing) return { ruleId: null, rowsCleared: 0 };
  deleteRule(existing.id);
  const rowsCleared = applyRenameRules(undefined, buildContext());
  return { ruleId: existing.id, rowsCleared };
}

// ------------------------------------------- many rules at once (v1.31.0 R-10)

/**
 * v1.31.0 (review finding R-10, P3). MANY RULES, ONE RENAME PASS.
 *
 * THE DEFECT. `importRulesPack` batches this on purpose and says so -- "a pack with many renames
 * pays for one full pass instead of one per rule" (src/lib/packs.ts) -- and every path that
 * DELETES or DISABLES rules in bulk did the opposite: bulkDeleteRulesAction called
 * deleteRenameRule per rule, bulkSetDisabledAction called setRuleDisabled per rule,
 * removeCanadianPack deleted 18 stamped rename rules one at a time, and the pack update's removal
 * loop did the same and then paid for one MORE pass at the end. Each pass reads every non-manual
 * transaction twice (applyRenameRules, above) and writes inside its own transaction. Same idea as
 * the importer's, implemented twice, with the batched half the one nobody reached for.
 *
 * MEASURED, not asserted -- the precedent 43229e1 set in this release. 21,000 transactions, 18
 * stamped `contains` rename rules covering every row, `removeCanadianPack()`: BEFORE 1717 ms
 * (median of 1780 / 1620 / 1717), AFTER 749 ms (median of 744 / 874 / 749). 2.3x, saving ~970 ms.
 *
 * AND THE REASON IT IS 2.3x AND NOT 18x IS WORTH WRITING DOWN, because the naive prediction is
 * wrong in an instructive way: the WRITES do not go away. Every one of those 21,000 rows still
 * has its display columns cleared exactly once -- the old code just spread those writes across
 * eighteen passes instead of doing them in one. What the batch removes is seventeen redundant
 * full-table READS (applyRenameRules reads every non-manual row twice per pass) and seventeen
 * transaction commits. So the saving scales with the number of rules, not with the number of rows
 * changed, and a household whose renames cover only a slice of the table sees a bigger multiple
 * than this measurement does. That is also why "Remove all" on the shipped pack felt slow (the
 * sweep report's own improvement note 10).
 *
 * THE COUNT IS THE SINGLE PASS'S, and it is MORE honest than the sum it replaces, not merely
 * cheaper. Summing per-rule counts double-counts wherever two deleted rename rules overlap: with
 * rule A gone, rows it used to win are re-resolved to rule B and cleared again by B's own pass.
 * One pass over the final rule set answers the question the message actually asks -- how many
 * transactions went back to the bank's text.
 *
 * ONE UNIT OF WORK. Wrapped in a transaction, which the per-rule loops never were: a bulk delete
 * that stops halfway used to leave rules gone and their rows still carrying display names no rule
 * explains. applyRenameRules opening its own transaction inside this one is safe for the reason
 * runEngine already depends on -- better-sqlite3 nests via SAVEPOINT -- and deleteRule reaches for
 * getDb() itself, which hands back the same connection, so its writes are inside this transaction
 * and roll back with it.
 *
 * Ids that name no rule are skipped, not an error: a second session may have deleted one between
 * the page render and the click, and `deleted` reports what actually happened.
 */
export function deleteRules(ruleIds: number[]): { deleted: number; rowsCleared: number } {
  if (ruleIds.length === 0) return { deleted: 0, rowsCleared: 0 };
  return getDb().transaction(() => {
    const known = listRules();
    let deleted = 0;
    let renameDeleted = false;
    for (const id of ruleIds) {
      const rule = known.find((candidate) => candidate.id === id);
      if (!rule) continue;
      deleteRule(rule.id);
      if (rule.ruleKind === 'rename') renameDeleted = true;
      deleted += 1;
    }
    // Only when a rename actually went: for a batch of category/transfer rules there is nothing
    // retroactive to do, exactly as setRuleDisabled and clearRuleFromTransactions already argue.
    return { deleted, rowsCleared: renameDeleted ? applyRenameRules(undefined, buildContext()) : 0 };
  });
}
