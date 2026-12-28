import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { budgetRollover, budgets, transactions, transactionSplits } from '@/db/schema';
import { isSelfScoped, ownerScope, type Viewer } from '@/lib/auth/viewer';
import { listCategories, type CategoryRecord } from '@/lib/categories';
import { REVIEW_WHERE, UNCATEGORIZED_WHERE } from '@/lib/categorize/engine';
import { nowIso } from '@/lib/clock';
import { addMonths, isMonthKey, monthEnd, monthRange, monthStart } from '@/lib/dates';
import { netSpentCents, pctOf } from '@/lib/money';
import { EFFECTIVE_AMOUNT, EFFECTIVE_CATEGORY, partPersonClause, scopedAmountSql } from '@/lib/splits';
import { SPEND_ROW_WHERE, SPENDING_OUT_WHERE } from '@/lib/spend-where';
import { descriptionFor } from '@/lib/transactions';

export type BudgetScope = 'household' | 'personal';

/**
 * v1.32.0. THE one definition of "which set of budgets does this viewer's own screen or message
 * read": 'personal' for a self-scoped viewer, 'household' for everybody else. Pair it with
 * `ownerScope(viewer)` (src/lib/auth/viewer.ts) for the `userId` argument -- that function already
 * returns the viewer's id for exactly the same viewers this returns 'personal' for, and null for
 * the rest, which is precisely `budgetProgress`'s and `resolveBudget`'s calling convention. So
 * `budgetProgress(month, budgetScopeFor(viewer), ownerScope(viewer))` is the whole branch, with
 * nothing left over to write down twice.
 *
 * WHY IT LIVES HERE and not beside `isSelfScoped`: this is a statement about budgets, and its
 * return type is `BudgetScope`, which is declared two lines up. src/lib/auth/viewer.ts is
 * deliberately dependency-free and knows nothing about budgets (tests/ops/client-bundle.test.ts
 * depends on that); putting a BudgetScope-valued function there would either drag the type into
 * the auth module or duplicate the union a third time (`BudgetScopeKey` in
 * src/lib/notify/events.ts is already a second copy, kept only because that module must stay
 * import-free of @/db -- see MUST-2.1).
 *
 * WHAT IT IS NOT, and the reason this docblock is long: most `isSelfScoped(viewer)` calls in this
 * repo are NOT this branch. They are refusals ("Not available on this account."), redirects,
 * omissions (budgets/page.tsx computes no household tree at all for a self viewer -- ruling R2 --
 * rather than choosing a different scope for one), delivery decisions (enqueue's
 * `familyChannelOnly`) and view props (`showExport`). Those ask a different question that happens
 * to consult the same predicate, and rewriting one of them as a scope lookup would be a
 * regression, not a consolidation. Convert a call site only when the value it produces is a
 * `BudgetScope` handed to a function in this file.
 */
export function budgetScopeFor(viewer: Viewer): BudgetScope {
  return ownerScope(viewer) === null ? 'household' : 'personal';
}

export interface BudgetRow {
  categoryId: number;
  categoryName: string;
  parentId: number | null;
  isIncome: boolean;
  isArchived: boolean;
  /**
   * The EFFECTIVE limit -- base + carried rollover (spec 2026-08-22, v1.7.0, Task 10). Every
   * existing consumer (progress bars, budgetTotals, the dashboard, notification evaluators)
   * reads this field and needs no further changes to pick up rollover.
   */
  limitCents: number | null;
  /** The resolved limit BEFORE any rollover carry. Equal to limitCents whenever rollover is
   *  off, or on but carrying nothing yet. */
  baseLimitCents: number | null;
  /** Positive-only leftover carried in from prior months (ruling 4: overspend never carries
   *  a debt forward). Zero when rollover is off.
   *  v1.13.0 ruling R11: `sinkingFundsFor` in src/lib/bills.ts reads this figure to say what a
   *  category is accumulating toward. It writes nothing here. */
  carryCents: number;
  spentCents: number;
  remainingCents: number | null;
  pct: number | null;
  overBudget: boolean;
  children: BudgetRow[];
  /**
   * v1.21.0 item 2 (reported: a parent reading $412.30 over children totalling
   * $97.40). This category's OWN spend, before foldRollup adds any child's -- the exact same
   * figure foldRollup seeds `spentCents` with (src/lib/budgets.ts's own foldRollup, just below).
   * That seed was always arithmetically correct; the defect was that it had no ROW anywhere --
   * BudgetCategoryCard rendered only `children`, so a pharmacy run filed straight under "Health"
   * counted in the parent's headline total and then vanished from the breakdown underneath it.
   *
   * Populated for every row, leaf or parent (a leaf's own spend and its `spentCents` are the same
   * number, since it has no children to fold in) -- the CLIENT decides when it means anything: a
   * leaf never renders it as a separate row, and a parent renders it, labelled "Not in a
   * sub-category", only when it is non-zero. Deliberately NOT one of `children`: it carries no
   * limit of its own, so it must never be counted in a card's "N sub-categories" eyebrow or its
   * "M over" tally -- both read `children` alone, which this figure is not part of.
   */
  directSpentCents: number;
  /**
   * The "Everything else in {parent}" row: what the parent's own stored limit adds on top of its
   * children's, measured against what no child row covers (spending filed straight to the parent
   * and in children with no budget). Null on a child, on a category with no children, and when the
   * children's limits already reach the parent's.
   *
   * It is a full BudgetRow with the PARENT's categoryId, so it is kept out of `children`: every
   * map keyed by categoryId would otherwise hold two rows under one key. Read budgetLines() for
   * every row that carries a figure of its own; save it with saveBudgetRow() and the parent's id.
   */
  everythingElse: BudgetRow | null;
}

/** Is this an "Everything else" row? It alone carries its own id as its parent. */
export function isEverythingElse(row: Pick<BudgetRow, 'categoryId' | 'parentId'>): boolean {
  return row.parentId === row.categoryId;
}

/** The one spelling of that row's name. */
export function everythingElseName(parentName: string): string {
  return `Everything else in ${parentName}`;
}

function assertMonth(month: string): void {
  if (!isMonthKey(month)) throw new Error(`Month must be YYYY-MM, got "${month}"`);
}

function scopeCondition(scope: BudgetScope, userId: number | null) {
  return scope === 'personal'
    ? and(eq(budgets.scope, 'personal'), eq(budgets.userId, userId as number))
    : and(eq(budgets.scope, 'household'), isNull(budgets.userId));
}

/**
 * The newest row at or before `month` for this (scope, user, category).
 * A row with amount_cents = NULL means "cleared from here forward" and resolves to null.
 */
export function resolveBudget(scope: BudgetScope, userId: number | null, categoryId: number, month: string): number | null {
  assertMonth(month);
  const row = getDb()
    .select({ amountCents: budgets.amountCents })
    .from(budgets)
    .where(and(scopeCondition(scope, userId), eq(budgets.categoryId, categoryId), lte(budgets.effectiveMonth, month)))
    .orderBy(sql`${budgets.effectiveMonth} desc`)
    .limit(1)
    .get();
  if (!row) return null;
  return row.amountCents;
}

export function upsertBudget(input: {
  scope: BudgetScope;
  userId: number | null;
  categoryId: number;
  month: string;
  amountCents: number | null;
}): void {
  assertMonth(input.month);
  if (input.scope === 'personal' && input.userId === null) throw new Error('Personal budgets require a user');
  if (input.scope === 'household' && input.userId !== null) throw new Error('Household budgets must not have a user');

  const db = getDb();
  const existing = db
    .select({ id: budgets.id })
    .from(budgets)
    .where(
      and(scopeCondition(input.scope, input.userId), eq(budgets.categoryId, input.categoryId), eq(budgets.effectiveMonth, input.month)),
    )
    .get();

  if (existing) {
    db.update(budgets).set({ amountCents: input.amountCents }).where(eq(budgets.id, existing.id)).run();
    return;
  }

  db.insert(budgets)
    .values({
      scope: input.scope,
      userId: input.userId,
      categoryId: input.categoryId,
      amountCents: input.amountCents,
      effectiveMonth: input.month,
      createdAt: nowIso(),
    })
    .run();
}

export function clearBudget(input: { scope: BudgetScope; userId: number | null; categoryId: number; month: string }): void {
  upsertBudget({ ...input, amountCents: null });
}

interface FamilySplit {
  /** The sum of the children's own limits; null when no child has one. */
  childrenCents: number | null;
  /** The "Everything else" row's limit; null when there is no such row. */
  restCents: number | null;
  /** What the parent reads: the sum of the two; null when neither exists. */
  totalCents: number | null;
}

/**
 * THE one rule for what a parent's stored limit means beside its children's. The stored figure is
 * the whole family's: whatever it leaves above the children's sum is the "Everything else" row,
 * and children that already reach it speak for themselves. A parent whose children have no budget
 * keeps its whole limit through that row. A total therefore never falls below either level.
 */
function splitFamily(parentLimit: number | null, childLimits: readonly (number | null)[]): FamilySplit {
  const budgeted = childLimits.filter((limit): limit is number => limit !== null);
  if (budgeted.length === 0) return { childrenCents: null, restCents: parentLimit, totalCents: parentLimit };
  const childrenCents = budgeted.reduce((sum, limit) => sum + limit, 0);
  const restCents = parentLimit !== null && parentLimit > childrenCents ? parentLimit - childrenCents : null;
  return { childrenCents, restCents, totalCents: childrenCents + (restCents ?? 0) };
}

/** The spending children of a category, archived included; empty for a child. */
function spendingChildIds(categoryId: number): number[] {
  return listCategories({ includeArchived: true })
    .filter((category) => category.parentId === categoryId && !category.isIncome)
    .map((category) => category.id);
}

/**
 * The parent whose family a category's limit belongs to, or null when it stands alone. A spending
 * category under an income parent stands alone, as it does in budgetProgress.
 */
function familyParentOf(categoryId: number): number | null {
  const all = listCategories({ includeArchived: true });
  const parentId = all.find((category) => category.id === categoryId)?.parentId ?? null;
  if (parentId === null) return null;
  const parent = all.find((category) => category.id === parentId);
  return parent === undefined || parent.isIncome ? null : parentId;
}

/** One category's stored limits by effective month, newest rule applied by `at`. */
class StoredLimits {
  private readonly byCategory = new Map<number, Map<string, number | null>>();

  constructor(scope: BudgetScope, userId: number | null, categoryIds: number[]) {
    for (const row of getDb()
      .select({ categoryId: budgets.categoryId, month: budgets.effectiveMonth, amountCents: budgets.amountCents })
      .from(budgets)
      .where(and(scopeCondition(scope, userId), inArray(budgets.categoryId, categoryIds)))
      .all()) {
      this.set(row.categoryId, row.month, row.amountCents);
    }
  }

  set(categoryId: number, month: string, amountCents: number | null): void {
    const rows = this.byCategory.get(categoryId) ?? new Map<string, number | null>();
    rows.set(month, amountCents);
    this.byCategory.set(categoryId, rows);
  }

  has(categoryId: number, month: string): boolean {
    return this.byCategory.get(categoryId)?.has(month) ?? false;
  }

  at(categoryId: number, month: string): number | null {
    let newest: string | null = null;
    for (const key of this.byCategory.get(categoryId)?.keys() ?? []) {
      if (key <= month && (newest === null || key > newest)) newest = key;
    }
    return newest === null ? null : (this.byCategory.get(categoryId)?.get(newest) ?? null);
  }

  /** Every month after `month` at which any limit here changes, ascending. */
  changesAfter(month: string): string[] {
    const months = new Set<string>();
    for (const rows of this.byCategory.values()) for (const key of rows.keys()) if (key > month) months.add(key);
    return [...months].sort();
  }
}

/**
 * Save the figure somebody typed in ONE budget row, from `month` on. Null clears it.
 *
 *   - a child: that child's own limit;
 *   - a parent: its "Everything else" row (budgetProgress gives that row the parent's id);
 *   - a category with no children: its own limit.
 *
 * Typing in one row never changes another. The parent's stored limit is the whole family's figure,
 * so a child's new limit moves it by the same amount, and typing $100 for everything else over
 * children that sum to $1,000 stores $1,100. A family row already stored for a later month keeps
 * its meaning too: each later month in which a limit changes is rewritten to hold the same
 * "Everything else" figure it held before.
 */
export function saveBudgetRow(input: {
  scope: BudgetScope;
  userId: number | null;
  categoryId: number;
  month: string;
  amountCents: number | null;
}): void {
  assertMonth(input.month);
  const { scope, userId, month } = input;
  if (scope === 'personal' && userId === null) throw new Error('Personal budgets require a user');

  const parentId = familyParentOf(input.categoryId);
  const isChild = parentId !== null;
  const familyId = parentId ?? input.categoryId;
  const childIds = spendingChildIds(familyId);

  getDb().transaction(() => {
    if (childIds.length === 0) {
      upsertBudget(input);
      return;
    }

    const stored = new StoredLimits(scope, userId, [familyId, ...childIds]);
    const splitAt = (at: string) =>
      splitFamily(stored.at(familyId, at), childIds.map((id) => stored.at(id, at)));
    const writeFamily = (at: string, amountCents: number | null) => {
      if (stored.at(familyId, at) === amountCents) return;
      stored.set(familyId, at, amountCents);
      upsertBudget({ scope, userId, categoryId: familyId, month: at, amountCents });
    };
    const later = stored.changesAfter(month);

    if (isChild) {
      const restBefore = new Map([month, ...later].map((at) => [at, splitAt(at).restCents]));
      stored.set(input.categoryId, month, input.amountCents);
      upsertBudget(input);
      for (const [at, restCents] of restBefore) {
        const now = splitAt(at);
        if (now.restCents === restCents) continue;
        writeFamily(at, restCents === null ? null : (now.childrenCents ?? 0) + restCents);
      }
      return;
    }

    // $0 beside budgeted children is no row at all; on its own it is a real $0 limit.
    const restCents = input.amountCents === 0 && splitAt(month).childrenCents !== null ? null : input.amountCents;
    // A later month in which the parent was stored on purpose keeps its own figure.
    const nextOwn = later.find((at) => stored.has(familyId, at));
    for (const at of [month, ...later]) {
      if (nextOwn !== undefined && at >= nextOwn) break;
      const amountCents = restCents === null ? null : (splitAt(at).childrenCents ?? 0) + restCents;
      if (at === month) upsertBudget({ scope, userId, categoryId: familyId, month, amountCents });
      else writeFamily(at, amountCents);
      stored.set(familyId, at, amountCents);
    }
  });
}

/**
 * What a category's own line reads for each month, before any rollover: a parent's is the sum of
 * the rows under it (splitFamily), anything else its own stored limit. Batched, for a six-month
 * strip or a month's comparison.
 */
export function budgetFigureSeries(
  scope: BudgetScope,
  userId: number | null,
  categoryId: number,
  months: string[],
): Map<string, number | null> {
  for (const month of months) assertMonth(month);
  const childIds = familyParentOf(categoryId) === null ? spendingChildIds(categoryId) : [];
  const stored = new StoredLimits(scope, userId, [categoryId, ...childIds]);
  return new Map(
    months.map((month) => [
      month,
      splitFamily(stored.at(categoryId, month), childIds.map((id) => stored.at(id, month))).totalCents,
    ]),
  );
}

/**
 * Net spend per category for one month. Refunds net against spend, transfers are
 * excluded, and the result is keyed by the transaction's own category (rollup is
 * applied later, in budgetProgress).
 *
 * `scope` governs attribution: 'personal' filters to `attributedUserId` (required —
 * a missing user here is the same silent-wrong-number trap as an unguarded
 * `resolveBudget('personal', null, ...)`), 'household' always counts every row
 * regardless of attribution, and omitting `scope` falls back to filtering on
 * `attributedUserId` when one is given (back-compat for direct callers).
 *
 * Split-aware (spec 2026-08-22, v1.7.0, Task 3): LEFT JOIN transaction_splits and read
 * EFFECTIVE_CATEGORY/EFFECTIVE_AMOUNT (src/lib/splits.ts) instead of the transaction's own
 * columns, so a split transaction is counted once, at its parts, never at its own lump
 * category/amount and never at both. The date and transfer predicates below deliberately keep
 * reading the PARENT's columns -- a split has no date of its own. The person is the part's
 * (v1.63.0, partPersonClause): a part set to someone else counts in their personal budget.
 *
 * C-02 fix: `SPEND_ROW_WHERE` (src/lib/spend-where.ts) is both halves of "a row that counts as
 * spend" -- transfers AND loan-principal movements (lending out, being repaid on a loan we
 * lent, borrowing on a loan we owe) are excluded, the same rule reports.ts's rangeClauses
 * applies. Before this, a loan-linked row that had already picked up a category from an import
 * rule counted here even though reports.ts correctly read it as $0 -- see NOT_PRINCIPAL_
 * MOVEMENT's own docblock for exactly which movement stays spend (repaying a debt we owe,
 * MUST-13.2) and why.
 */
export function categorySpend(
  month: string,
  opts: { attributedUserId?: number | null; scope?: BudgetScope } = {},
): Map<number, number> {
  assertMonth(month);
  if (opts.scope === 'personal' && (opts.attributedUserId === undefined || opts.attributedUserId === null)) {
    throw new Error('Personal category spend requires a user');
  }
  const clauses = [
    gte(transactions.date, monthStart(month)),
    lte(transactions.date, monthEnd(month)),
    ...SPEND_ROW_WHERE,
    sql`${EFFECTIVE_CATEGORY} is not null`,
  ];
  if (opts.scope !== 'household' && opts.attributedUserId !== undefined && opts.attributedUserId !== null) {
    clauses.push(partPersonClause(opts.attributedUserId));
  }

  const rows = getDb()
    .select({ categoryId: EFFECTIVE_CATEGORY, total: sql<number>`sum(${EFFECTIVE_AMOUNT})` })
    .from(transactions)
    .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
    .where(and(...clauses))
    .groupBy(EFFECTIVE_CATEGORY)
    .all();

  const result = new Map<number, number>();
  for (const row of rows) {
    if (row.categoryId === null) continue;
    result.set(row.categoryId, netSpentCents(row.total ?? 0));
  }
  return result;
}

export interface CategoryTransactionRow {
  id: number;
  date: string;
  merchant: string;
  amountCents: number;
  /** The text rules match on: names the filing rule and prefills Always ask. */
  normalizedMerchant: string;
  /** The transaction's own source; 'rule' is what the card calls out. A split part's parent is always 'manual'. */
  source: 'rule' | 'bayes' | 'manual' | 'none';
  /** transaction_splits.id for a part, null for an unsplit row. A part's parts are its categorization: the card offers Edit split, not Change category. */
  splitId: number | null;
  /** The whole transaction's amount, what a split divides. Equals amountCents on an unsplit row. */
  parentAmountCents: number;
}

/**
 * One category's own transactions for one month -- the read the 2026-08-30 plan's Budgets card
 * "View breakdown" drill-down needs (a card names a total; a person still wants to see what made
 * it up). Nothing existing served this: listTransactions (src/lib/transactions.ts) scopes to the
 * REQUESTING viewer's own attribution (ownerScope), which is the wrong axis here -- an admin
 * viewing a household card must see every member's rows, and viewing a NAMED person's personal
 * card must see exactly that person's, regardless of who is looking. That is categorySpend's own
 * scope/attributedUserId shape, not listTransactions', so this reuses categorySpend's exactly --
 * same options, same "personal requires a user" guard, same split-awareness -- rather than
 * inventing a third scoping rule next to the two this file already has.
 *
 * Deliberately the smallest useful shape: id/date/merchant/amountCents. No account, no source, no
 * attribution -- a card's breakdown says what was spent and when, not a second transactions
 * table's worth of columns. A split transaction contributes its OWN part's category and amount
 * (EFFECTIVE_CATEGORY/EFFECTIVE_AMOUNT, src/lib/splits.ts), the same rule categorySpend already
 * folds every total through, so a row returned here is exactly one of the rows that total summed.
 *
 * `viewer` is REQUIRED (controller ruling R11), for the same reason listTransactions' is
 * (src/lib/transactions.ts): an optional parameter lets a forgotten call site compile into a
 * silent leak. `opts.attributedUserId`/`opts.scope` answer "whose card is this a breakdown of"
 * (household, or one NAMED person, regardless of who is asking); `viewer` answers a different
 * question, "who is asking", and narrows the result to what THEY may see -- see the appended
 * clause below for how the two combine.
 */
export function categoryTransactions(
  month: string,
  categoryId: number,
  opts: { attributedUserId?: number | null; scope?: BudgetScope },
  viewer: Viewer,
): CategoryTransactionRow[] {
  assertMonth(month);
  if (opts.scope === 'personal' && (opts.attributedUserId === undefined || opts.attributedUserId === null)) {
    throw new Error('Personal category transactions requires a user');
  }
  const clauses = [
    gte(transactions.date, monthStart(month)),
    lte(transactions.date, monthEnd(month)),
    ...SPEND_ROW_WHERE,
    sql`${EFFECTIVE_CATEGORY} = ${categoryId}`,
  ];
  if (opts.scope !== 'household' && opts.attributedUserId !== undefined && opts.attributedUserId !== null) {
    clauses.push(partPersonClause(opts.attributedUserId));
  }
  // v1.13.0 ruling R2, applied here the same way src/lib/transactions.ts:343-348 applies it to
  // listTransactions. Appended AFTER the caller's own attributedUserId clause above, never instead
  // of it: a self viewer who asks for `scope: 'household'` (or for another named person) must get
  // an unsatisfiable AND -- their own rows only, or zero rows -- not a filter silently rewritten to
  // themselves. A rewrite would show them their own spending under another person's name (or under
  // "household"), which is a worse answer than the true, narrower one. ownerScope returns null for
  // a household-visibility viewer or an admin (micro-ruling M1: admin + self is unrestricted), so
  // neither is affected.
  //
  // v1.63.0: both clauses read the PART's person (partPersonClause), so a person's card lists the
  // parts that are theirs, and a self viewer asking for someone else's card meets two different
  // EFFECTIVE_PERSON values on every joined row: zero rows, as before. A self viewer's
  // parentAmountCents is their own share of the charge (the whole amount when every part is
  // theirs, which is the only case the split editor lets them change), never the whole of a charge
  // shared with someone else.
  const viewerScope = ownerScope(viewer);
  if (viewerScope !== null) clauses.push(partPersonClause(viewerScope));

  return getDb()
    .select({
      id: transactions.id,
      date: transactions.date,
      // v1.64.1: the shared description fragment, so a self viewer's row reached only through a
      // part reads as its bank text (displayDescriptionFor, src/lib/transactions.ts).
      merchant: descriptionFor(viewerScope),
      amountCents: EFFECTIVE_AMOUNT,
      normalizedMerchant: transactions.normalizedMerchant,
      source: transactions.categorizationSource,
      splitId: transactionSplits.id,
      parentAmountCents: viewerScope === null ? transactions.amountCents : scopedAmountSql(viewerScope),
    })
    .from(transactions)
    .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
    .where(and(...clauses))
    .orderBy(desc(transactions.date), desc(transactions.id))
    .all();
}

export interface UncategorizedSpend {
  /** Positive: money out. */
  totalCents: number;
  count: number;
  /**
   * Spec 2026-10-21 (fix from Budgets) §2.7. True only when the review queue's Uncategorized tab,
   * for this month and person, lists exactly the rows counted here: no counted row is one the queue
   * hides, and the queue shows no row the card leaves out. Equal counts would not prove equal sets.
   */
  queueShowsSameRows: boolean;
}

/**
 * Spec 2026-10-21 §2.2. What Budgets says is not categorized yet: the month's spending rows with
 * no category and no split parts (UNCATEGORIZED_WHERE, the one definition the review queue's
 * Uncategorized tab uses too).
 *
 * Money OUT only (decision 9): with no category, a refund cannot be told from income, so counting
 * money in would net a deposit against real spending. Everything else that is not spending
 * (transfers, loan principal) is left out by SPEND_ROW_WHERE, as in categorySpend; SPENDING_OUT_WHERE
 * is the two together.
 *
 * v1.56.1: a repayment on a loan the household owes stays counted even though the review queue
 * hides every loan-linked row (REVIEW_WHERE). It is spending (MUST-13.2), and with no category it is
 * in no category's figure, so leaving it out would hide real money from the page. The Categorize
 * link therefore opens Transactions with this same filter (`category=uncategorized&spending=1`),
 * unless `queueShowsSameRows` says the queue would list exactly these rows.
 *
 * `queueShowsSameRows` (spec 2026-10-21 (fix from Budgets) §2.7) compares the two predicates. They
 * share not-a-transfer, no category, no split parts, the month, the person and the viewer. They
 * differ in three ways, each counted with a positive clause (never a negated compound predicate):
 * `hidden` is a counted row that has a loan link, which the queue hides; `extra` is a row the queue
 * lists that this card does not count, an uncategorized row of zero or positive amount with no loan
 * link; and a self viewer, for whom the Transactions page ignores review mode, never gets the queue.
 *
 * `opts` answers "whose card is this" and `viewer` answers "who is asking"; the viewer's owner
 * scope is appended after the person clause for the reason categoryTransactions gives. One query
 * over `transactions` alone: a row with no split parts needs no split join.
 *
 * v1.63.0: the person clauses stay on transactions.attributed_user_id, deliberately. A split part
 * is the one place a person can differ from the transaction's, and UNCATEGORIZED_WHERE already
 * leaves every split row out, so the transaction's own person is exact for every row counted here
 * (the written exemption in tests/ops/split-person.test.ts).
 */
export function uncategorizedSpend(
  month: string,
  opts: {
    scope: BudgetScope;
    attributedUserId: number | null;
    /**
     * v1.60.0 item 3. The last day counted, when the month is still running: the Dashboard's tiles
     * stop at today, so the Spent tile's "not categorized yet" line does too. Defaults to month end.
     */
    through?: string;
  },
  viewer: Viewer,
): UncategorizedSpend {
  assertMonth(month);
  if (opts.scope === 'personal' && opts.attributedUserId === null) {
    throw new Error('Personal uncategorized spend requires a user');
  }
  const scoped = [gte(transactions.date, monthStart(month)), lte(transactions.date, opts.through ?? monthEnd(month))];
  if (opts.scope !== 'household' && opts.attributedUserId !== null) {
    scoped.push(eq(transactions.attributedUserId, opts.attributedUserId));
  }
  const viewerScope = ownerScope(viewer);
  if (viewerScope !== null) scoped.push(eq(transactions.attributedUserId, viewerScope));
  const clauses = [...scoped, ...SPENDING_OUT_WHERE, UNCATEGORIZED_WHERE];

  const row = getDb()
    .select({
      totalCents: sql<number>`coalesce(sum(-${transactions.amountCents}), 0)`,
      count: sql<number>`count(*)`,
    })
    .from(transactions)
    .where(and(...clauses))
    .get();

  // Every counted row already meets REVIEW_WHERE's other clauses, so the card rows that pass it are
  // exactly the ones with no loan link; the rest are hidden from the queue.
  const inQueueRow = getDb()
    .select({ n: sql<number>`count(*)` })
    .from(transactions)
    .where(and(...clauses, REVIEW_WHERE))
    .get();
  const hidden = Number(row?.count ?? 0) - Number(inQueueRow?.n ?? 0);
  const extraRow = getDb()
    .select({ n: sql<number>`count(*)` })
    .from(transactions)
    .where(and(...scoped, REVIEW_WHERE, UNCATEGORIZED_WHERE, gte(transactions.amountCents, 0)))
    .get();
  const queueShowsSameRows = !isSelfScoped(viewer) && hidden === 0 && Number(extraRow?.n ?? 0) === 0;
  return { totalCents: Number(row?.totalCents ?? 0), count: Number(row?.count ?? 0), queueShowsSameRows };
}

/**
 * The rollup rule, in exactly one place (spec 2026-08-22, v1.7.0, Task 10): a category's own
 * spend plus every id in `childIds` -- archived children included, because callers pass the
 * archived-inclusive list, never the render-only one, so an archived child's spend is never
 * silently dropped. buildRow is this function's only caller now; categorySpendWithRollupSeries
 * below applies the identical rule independently, in its own batched form, rather than calling
 * this function (see its own doc comment) -- so this rule itself can only drift by editing
 * foldRollup directly.
 */
function foldRollup(categoryId: number, childIds: number[], spendByCategory: Map<number, number>): number {
  return childIds.reduce((sum, id) => sum + (spendByCategory.get(id) ?? 0), spendByCategory.get(categoryId) ?? 0);
}

/**
 * Same rule as foldRollup, applied independently and batched over many months in ONE query
 * instead of one call per month. Without this, effectiveBudget's up-to-24-month lookback
 * would be a query per category per month. Same batch-then-fold-over-the-month-axis shape as
 * debtOverTime in src/lib/loans.ts: two queries (the category tree, and the transactions
 * grouped by month), then a fold over the requested month keys -- no per-month query.
 *
 * Exported for F-06 (2026-09-02 review, v1.31.0): budgets/category-history-action.ts is now a
 * SECOND caller, alongside effectiveBudget, for the budget card's six-month spend strip -- the
 * same one-query series this function already computed for rollover's lookback is exactly the
 * per-category, per-month, child-rolled spend that strip needs, so it reuses this rather than
 * writing the rollup rule a third time. Still takes no viewer, same as budgetProgress
 * (HOUSEHOLD_ONLY_AT_PAGE, tests/ops/visibility-invariants.test.ts) -- category-history-action.ts
 * carries the narrowing itself, the way every caller in that list does.
 */
export function categorySpendWithRollupSeries(
  scope: BudgetScope,
  userId: number | null,
  categoryId: number,
  months: string[],
): Map<string, number> {
  const result = new Map<string, number>();
  if (months.length === 0) return result;
  for (const m of months) result.set(m, 0);

  const childIds = listCategories({ includeArchived: true })
    .filter((category) => category.parentId === categoryId)
    .map((category) => category.id);
  const includedIds = new Set([categoryId, ...childIds]);

  const clauses = [
    gte(transactions.date, monthStart(months[0] as string)),
    lte(transactions.date, monthEnd(months[months.length - 1] as string)),
    ...SPEND_ROW_WHERE,
    sql`${EFFECTIVE_CATEGORY} is not null`,
  ];
  if (scope === 'personal' && userId !== null) clauses.push(partPersonClause(userId));

  const rows = getDb()
    .select({
      month: sql<string>`substr(${transactions.date}, 1, 7)`,
      categoryId: EFFECTIVE_CATEGORY,
      total: sql<number>`sum(${EFFECTIVE_AMOUNT})`,
    })
    .from(transactions)
    .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
    .where(and(...clauses))
    .groupBy(sql`substr(${transactions.date}, 1, 7)`, EFFECTIVE_CATEGORY)
    .all();

  for (const row of rows) {
    if (row.categoryId === null || !includedIds.has(row.categoryId)) continue;
    result.set(row.month, (result.get(row.month) ?? 0) + netSpentCents(row.total ?? 0));
  }
  return result;
}

function rolloverCondition(scope: BudgetScope, userId: number | null, categoryId: number) {
  return scope === 'personal'
    ? and(eq(budgetRollover.scope, 'personal'), eq(budgetRollover.userId, userId as number), eq(budgetRollover.categoryId, categoryId))
    : and(eq(budgetRollover.scope, 'household'), isNull(budgetRollover.userId), eq(budgetRollover.categoryId, categoryId));
}

/**
 * A row's EXISTENCE means rollover is ON for this (scope, user, category); deleting it turns
 * rollover off again (src/db/schema.ts's doc comment on budgetRollover -- no `enabled` column
 * to drift out of sync with). Re-enabling an already-on rollover is a no-op that leaves the
 * original startMonth untouched: silently moving when the carry began would be a worse
 * surprise than doing nothing.
 */
export function setRollover(input: {
  scope: BudgetScope;
  userId: number | null;
  categoryId: number;
  enabled: boolean;
  startMonth: string;
}): void {
  assertMonth(input.startMonth);
  if (input.scope === 'personal' && input.userId === null) throw new Error('Personal rollover requires a user');
  if (input.scope === 'household' && input.userId !== null) throw new Error('Household rollover must not have a user');

  const db = getDb();
  const existing = db
    .select({ id: budgetRollover.id })
    .from(budgetRollover)
    .where(rolloverCondition(input.scope, input.userId, input.categoryId))
    .get();

  if (!input.enabled) {
    if (existing) db.delete(budgetRollover).where(eq(budgetRollover.id, existing.id)).run();
    return;
  }
  if (existing) return; // already on -- leave its startMonth exactly as it was

  db.insert(budgetRollover)
    .values({
      scope: input.scope,
      userId: input.userId,
      categoryId: input.categoryId,
      startMonth: input.startMonth,
      createdAt: nowIso(),
    })
    .run();
}

/** Null means rollover is off for this (scope, user, category). */
export function rolloverStartMonth(scope: BudgetScope, userId: number | null, categoryId: number): string | null {
  const row = getDb()
    .select({ startMonth: budgetRollover.startMonth })
    .from(budgetRollover)
    .where(rolloverCondition(scope, userId, categoryId))
    .get();
  return row ? row.startMonth : null;
}

/**
 * resolveBudget's own "newest row at or before" rule (see its doc comment above), batched
 * over many months in ONE query -- same reasoning as categorySpendWithRollupSeries above.
 */
function resolveBudgetSeries(
  scope: BudgetScope,
  userId: number | null,
  categoryId: number,
  months: string[],
): Map<string, number | null> {
  const result = new Map<string, number | null>();
  if (months.length === 0) return result;

  const rows = getDb()
    .select({ effectiveMonth: budgets.effectiveMonth, amountCents: budgets.amountCents })
    .from(budgets)
    .where(
      and(
        scopeCondition(scope, userId),
        eq(budgets.categoryId, categoryId),
        lte(budgets.effectiveMonth, months[months.length - 1] as string),
      ),
    )
    .orderBy(asc(budgets.effectiveMonth))
    .all();

  let idx = 0;
  let current: number | null = null;
  for (const m of months) {
    while (idx < rows.length && rows[idx].effectiveMonth <= m) {
      current = rows[idx].amountCents;
      idx += 1;
    }
    result.set(m, current);
  }
  return result;
}

/**
 * Base limit + carried leftover for `month` (spec 2026-08-22, v1.7.0, Task 10). Pure over db
 * reads and the `month` argument -- no clock access.
 *
 * No rollover row, or `month` at or before the row's startMonth: carryCents is 0 and
 * effectiveCents is exactly baseCents, so a category with rollover off (or not yet at its
 * start month) is indistinguishable from before this feature existed -- every existing
 * consumer of limitCents keeps seeing the same number it always did.
 *
 * Otherwise, walk every month from max(startMonth, month-24) to month-1 inclusive:
 *   carry = max(0, carry + resolveBudget(m) - spentRollup(m))
 * A month with no resolved base contributes 0 (never null) to that sum. The max(0, ...) is
 * applied EVERY month, not once at the end -- ruling 4 (positive leftovers only; overspend
 * never creates a carried debt) -- so one very bad month can zero out the carry, but can
 * never push a later month's effective limit below its own base. 24 months is a hard cap on
 * the look-back regardless of how much earlier startMonth is.
 *
 * PERFORMANCE: the walk reads the whole window's base values and the whole window's
 * rolled-up spend in one query each (resolveBudgetSeries / categorySpendWithRollupSeries), so
 * this function costs a small, constant number of queries no matter how many months it
 * walks -- never a query per month.
 */
/**
 * C3 (review). Everything budgetProgress needs about EVERY category, in two queries plus one.
 *
 * The page walks forty categories. Each one used to ask resolveBudget and rolloverStartMonth for
 * itself -- two queries a category, eighty a call -- and each rollover category then re-ran a
 * 24-month GROUP BY that had already computed every other category's answer in the same pass and
 * thrown it away. The dashboard calls budgetProgress three times, so that was the cost three times
 * over on the most-visited page in the app.
 *
 * Nothing about WHAT is computed changes: the batched reads answer the same questions the
 * per-category ones did, in the same order of precedence, and the carry walk below is untouched.
 * The heavy series is built lazily, so a household with no rollover category never pays for it.
 */
interface BudgetLookups {
  limits: Map<number, number | null>;
  rolloverStarts: Map<number, string | null>;
  /** Spend by category by month across the whole lookback, folded to include children. */
  spendSeries: () => Map<number, Map<string, number>>;
  /** The budget in force for a category in each month of the lookback. */
  baseSeries: () => Map<number, Map<string, number | null>>;
}

function budgetLookups(scope: BudgetScope, userId: number | null, month: string): BudgetLookups {
  const limits = new Map<number, number | null>();
  // resolveBudget's own rule -- the NEWEST row at or before the month -- asked for every category
  // at once. Ordered ascending so a later row simply overwrites an earlier one.
  for (const row of getDb()
    .select({ categoryId: budgets.categoryId, amountCents: budgets.amountCents })
    .from(budgets)
    .where(and(scopeCondition(scope, userId), lte(budgets.effectiveMonth, month)))
    .orderBy(asc(budgets.effectiveMonth))
    .all()) {
    limits.set(row.categoryId, row.amountCents);
  }

  const rolloverStarts = new Map<number, string | null>();
  for (const row of getDb()
    .select({ categoryId: budgetRollover.categoryId, startMonth: budgetRollover.startMonth })
    .from(budgetRollover)
    .where(
      scope === 'personal'
        ? and(eq(budgetRollover.scope, 'personal'), eq(budgetRollover.userId, userId as number))
        : and(eq(budgetRollover.scope, 'household'), isNull(budgetRollover.userId)),
    )
    .all()) {
    rolloverStarts.set(row.categoryId, row.startMonth);
  }

  const lookback = monthRange(addMonths(month, -24), addMonths(month, -1));
  let spend: Map<number, Map<string, number>> | null = null;
  let base: Map<number, Map<string, number | null>> | null = null;

  return {
    limits,
    rolloverStarts,
    spendSeries: () => {
      if (spend !== null) return spend;
      spend = spendSeriesByCategory(scope, userId, lookback);
      return spend;
    },
    baseSeries: () => {
      if (base !== null) return base;
      base = baseSeriesByCategory(scope, userId, lookback);
      return base;
    },
  };
}

/**
 * The same grouped query categorySpendWithRollupSeries already ran, kept whole.
 *
 * That function computed every category's monthly totals and then discarded all but one subtree's,
 * once per rollover category. This keeps the lot and folds each parent's children in afterwards --
 * the rollup rule foldRollup owns, applied per month.
 */
function spendSeriesByCategory(
  scope: BudgetScope,
  userId: number | null,
  months: string[],
): Map<number, Map<string, number>> {
  const byCategory = new Map<number, Map<string, number>>();
  if (months.length === 0) return byCategory;

  const clauses = [
    gte(transactions.date, monthStart(months[0] as string)),
    lte(transactions.date, monthEnd(months[months.length - 1] as string)),
    ...SPEND_ROW_WHERE,
    sql`${EFFECTIVE_CATEGORY} is not null`,
  ];
  if (scope === 'personal' && userId !== null) clauses.push(partPersonClause(userId));

  const rows = getDb()
    .select({
      month: sql<string>`substr(${transactions.date}, 1, 7)`,
      categoryId: EFFECTIVE_CATEGORY,
      total: sql<number>`sum(${EFFECTIVE_AMOUNT})`,
    })
    .from(transactions)
    .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
    .where(and(...clauses))
    .groupBy(sql`substr(${transactions.date}, 1, 7)`, EFFECTIVE_CATEGORY)
    .all();

  const direct = new Map<number, Map<string, number>>();
  for (const row of rows) {
    if (row.categoryId === null) continue;
    const forCategory = direct.get(row.categoryId) ?? new Map<string, number>();
    forCategory.set(row.month, (forCategory.get(row.month) ?? 0) + netSpentCents(row.total ?? 0));
    direct.set(row.categoryId, forCategory);
  }

  const categories = listCategories({ includeArchived: true });
  for (const category of categories) {
    const folded = new Map<string, number>();
    for (const m of months) folded.set(m, 0);
    const ids = [category.id, ...categories.filter((child) => child.parentId === category.id).map((child) => child.id)];
    for (const id of ids) {
      for (const [m, cents] of direct.get(id) ?? []) {
        if (folded.has(m)) folded.set(m, (folded.get(m) ?? 0) + cents);
      }
    }
    byCategory.set(category.id, folded);
  }
  return byCategory;
}

/** resolveBudgetSeries for every category at once, same "newest row at or before" walk. */
function baseSeriesByCategory(
  scope: BudgetScope,
  userId: number | null,
  months: string[],
): Map<number, Map<string, number | null>> {
  const byCategory = new Map<number, Map<string, number | null>>();
  if (months.length === 0) return byCategory;

  const rows = getDb()
    .select({ categoryId: budgets.categoryId, effectiveMonth: budgets.effectiveMonth, amountCents: budgets.amountCents })
    .from(budgets)
    .where(and(scopeCondition(scope, userId), lte(budgets.effectiveMonth, months[months.length - 1] as string)))
    .orderBy(asc(budgets.effectiveMonth))
    .all();

  const perCategory = new Map<number, { effectiveMonth: string; amountCents: number | null }[]>();
  for (const row of rows) {
    const list = perCategory.get(row.categoryId) ?? [];
    list.push({ effectiveMonth: row.effectiveMonth, amountCents: row.amountCents });
    perCategory.set(row.categoryId, list);
  }

  for (const [categoryId, list] of perCategory) {
    const series = new Map<string, number | null>();
    let index = 0;
    let current: number | null = null;
    for (const m of months) {
      while (index < list.length && list[index]!.effectiveMonth <= m) {
        current = list[index]!.amountCents;
        index += 1;
      }
      series.set(m, current);
    }
    byCategory.set(categoryId, series);
  }
  return byCategory;
}

export function effectiveBudget(
  scope: BudgetScope,
  userId: number | null,
  categoryId: number,
  month: string,
  /** C3: the batched reads, when a caller has already made them. */
  lookups?: BudgetLookups,
): { baseCents: number | null; carryCents: number; effectiveCents: number | null } {
  assertMonth(month);
  if (scope === 'personal' && userId === null) throw new Error('Personal effective budget requires a user');

  const baseCents =
    lookups === undefined ? resolveBudget(scope, userId, categoryId, month) : (lookups.limits.get(categoryId) ?? null);
  const startMonth =
    lookups === undefined ? rolloverStartMonth(scope, userId, categoryId) : (lookups.rolloverStarts.get(categoryId) ?? null);

  if (startMonth === null || month <= startMonth) {
    return { baseCents, carryCents: 0, effectiveCents: baseCents };
  }

  const lookbackFloor = addMonths(month, -24);
  const windowStart = startMonth > lookbackFloor ? startMonth : lookbackFloor;
  const months = monthRange(windowStart, addMonths(month, -1));

  const baseByMonth =
    lookups === undefined
      ? resolveBudgetSeries(scope, userId, categoryId, months)
      : (lookups.baseSeries().get(categoryId) ?? new Map<string, number | null>());
  const spentByMonth =
    lookups === undefined
      ? categorySpendWithRollupSeries(scope, userId, categoryId, months)
      : (lookups.spendSeries().get(categoryId) ?? new Map<string, number>());

  let carry = 0;
  for (const m of months) {
    const base = baseByMonth.get(m) ?? 0;
    const spent = spentByMonth.get(m) ?? 0;
    carry = Math.max(0, carry + base - spent);
  }

  return { baseCents, carryCents: carry, effectiveCents: baseCents === null ? null : baseCents + carry };
}

/**
 * `pctOf` (money.ts) returns null for a zero limit, which is correct for "no limit"
 * but wrong for a real, explicit $0 limit: a $0 budget with any spend against it is
 * not "no data", it's maximally over. money.ts is not touched — this local branch
 * is the fix: a $0 limit with spend reports 100%, a $0 limit with no spend reports 0%.
 */
function computePct(limitCents: number | null, spentCents: number): number | null {
  if (limitCents === null) return null;
  if (limitCents === 0) return spentCents > 0 ? 100 : 0;
  return pctOf(spentCents, limitCents);
}

type RowFigures = Pick<
  BudgetRow,
  'limitCents' | 'baseLimitCents' | 'carryCents' | 'spentCents' | 'remainingCents' | 'pct' | 'overBudget'
>;

function rowFigures(baseLimitCents: number | null, carryCents: number, limitCents: number | null, spentCents: number): RowFigures {
  return {
    limitCents,
    baseLimitCents,
    carryCents,
    spentCents,
    remainingCents: limitCents === null ? null : limitCents - spentCents,
    pct: computePct(limitCents, spentCents),
    overBudget: limitCents !== null && spentCents > limitCents,
  };
}

/** A row that carries its own limit: a child, or a category with no children. */
function buildRow(
  category: CategoryRecord,
  spendByCategory: Map<number, number>,
  scope: BudgetScope,
  userId: number | null,
  month: string,
  rollupChildren: CategoryRecord[],
  lookups: BudgetLookups,
): BudgetRow {
  // foldRollup counts an archived child's spend even when that child has no row of its own.
  const spentCents = foldRollup(category.id, rollupChildren.map((child) => child.id), spendByCategory);
  const { baseCents, carryCents, effectiveCents } = effectiveBudget(scope, userId, category.id, month, lookups);
  return {
    categoryId: category.id,
    categoryName: category.name,
    parentId: category.parentId,
    isIncome: category.isIncome,
    isArchived: category.isArchived,
    ...rowFigures(baseCents, carryCents, effectiveCents, spentCents),
    children: [],
    // The foldRollup seed above, read back rather than recomputed.
    directSpentCents: spendByCategory.get(category.id) ?? 0,
    everythingElse: null,
  };
}

/**
 * What rollover on a parent has saved up for its "Everything else" row: effectiveBudget's own walk,
 * over what that row was given and what it measured in each month. Walking the whole family instead
 * would hand the parent the leftovers its children's rows already keep.
 */
function everythingElseCarry(
  parentId: number,
  childIds: number[],
  month: string,
  lookups: BudgetLookups,
): number {
  const startMonth = lookups.rolloverStarts.get(parentId) ?? null;
  if (startMonth === null || month <= startMonth) return 0;
  const lookbackFloor = addMonths(month, -24);
  const base = lookups.baseSeries();
  const spend = lookups.spendSeries();
  let carry = 0;
  for (const at of monthRange(startMonth > lookbackFloor ? startMonth : lookbackFloor, addMonths(month, -1))) {
    const limits = childIds.map((id) => base.get(id)?.get(at) ?? null);
    const { restCents } = splitFamily(base.get(parentId)?.get(at) ?? null, limits);
    const own = childIds.reduce(
      (sum, id, index) => (limits[index] === null ? sum : sum - (spend.get(id)?.get(at) ?? 0)),
      spend.get(parentId)?.get(at) ?? 0,
    );
    carry = Math.max(0, carry + (restCents ?? 0) - own);
  }
  return carry;
}

/** A parent with child rows: its figures are the sum of the rows under it, never typed. */
function buildParentRow(
  parent: CategoryRecord,
  spendByCategory: Map<number, number>,
  scope: BudgetScope,
  userId: number | null,
  month: string,
  renderChildren: CategoryRecord[],
  allChildren: CategoryRecord[],
  lookups: BudgetLookups,
): BudgetRow {
  const children = renderChildren.map((child) => buildRow(child, spendByCategory, scope, userId, month, [], lookups));
  const childIds = allChildren.map((child) => child.id);
  const spentCents = foldRollup(parent.id, childIds, spendByCategory);
  // A child with a limit always has a row, so `children` holds every one of them.
  const budgeted = children.filter((child) => child.limitCents !== null);
  const { restCents } = splitFamily(lookups.limits.get(parent.id) ?? null, children.map((child) => child.baseLimitCents));

  const row = {
    categoryId: parent.id,
    categoryName: parent.name,
    parentId: parent.parentId,
    isIncome: parent.isIncome,
    isArchived: parent.isArchived,
    directSpentCents: spendByCategory.get(parent.id) ?? 0,
  };
  let everythingElse: BudgetRow | null = null;
  if (restCents !== null) {
    const carryCents = everythingElseCarry(parent.id, childIds, month, lookups);
    everythingElse = {
      ...row,
      categoryName: everythingElseName(parent.name),
      parentId: parent.id,
      ...rowFigures(
        restCents,
        carryCents,
        restCents + carryCents,
        spentCents - budgeted.reduce((sum, child) => sum + child.spentCents, 0),
      ),
      children: [],
      everythingElse: null,
    };
  }

  const lines = everythingElse === null ? budgeted : [...budgeted, everythingElse];
  const sum = (pick: (line: BudgetRow) => number) => lines.reduce((total, line) => total + pick(line), 0);
  return {
    ...row,
    ...rowFigures(
      lines.length === 0 ? null : sum((line) => line.baseLimitCents ?? 0),
      sum((line) => line.carryCents),
      lines.length === 0 ? null : sum((line) => line.limitCents ?? 0),
      spentCents,
    ),
    children,
    everythingElse,
  };
}

export function budgetProgress(month: string, scope: BudgetScope = 'household', userId: number | null = null): BudgetRow[] {
  assertMonth(month);
  if (scope === 'personal' && userId === null) throw new Error('Personal budget progress requires a user');

  // Archived-inclusive so an archived category's spend is never silently dropped from
  // the rollup; income categories are excluded entirely (finding 7 — not budgetable rows).
  const all = listCategories({ includeArchived: true }).filter((category) => !category.isIncome);
  const spendByCategory = categorySpend(month, {
    scope,
    attributedUserId: scope === 'personal' ? userId : undefined,
  });

  // C-05 half 1: an income category never reaches `all` above, so a non-income category
  // whose PARENT happens to be an income category (e.g. a spend category filed directly
  // under "Salary") has no surviving parent row in `all` at all -- its parentId names
  // nobody `all` still contains. Treat that as top-level rather than silently dropping it:
  // the walk below already relies on an absent parent id matching no row's parentId (see
  // the `allChildren` line), so widening the top-level test to "parentId is null OR its
  // parent isn't present" is tolerant of existing data with no migration. Half 2
  // (src/lib/categories.ts createCategory) stops any NEW ones from being made -- item M-5 deleted
  // half 2's flip-time twin, setCategoryIncome, which guarded a path no caller ever took.
  const presentIds = new Set(all.map((category) => category.id));
  const isTopLevel = (category: CategoryRecord) => category.parentId === null || !presentIds.has(category.parentId);

  // C3: two queries for every category's limit and rollover start, in place of two per category.
  const lookups = budgetLookups(scope, userId, month);
  const limitOf = (categoryId: number): number | null => lookups.limits.get(categoryId) ?? null;

  return all
    .filter((category) => isTopLevel(category))
    .map((parent) => {
      const allChildren = all.filter((row) => row.parentId === parent.id);
      // v1.12.1 (item S / MON-1). This used to be a blanket `!row.isArchived`, while allChildren
      // (the rollup) kept archived rows -- so archiving a child made its LIMIT disappear from
      // every number while its SPEND went on counting against the parent, and the parent flipped
      // to over budget for no visible reason anybody could see on the page. The rule is now the
      // archived-TOP-LEVEL rule below, applied one level down: an archived child
      // surfaces when it still carries a resolved limit or real spend this month, and is dropped
      // when it carries neither.
      const renderChildren = allChildren.filter(
        (row) =>
          !row.isArchived ||
          (spendByCategory.get(row.id) ?? 0) !== 0 ||
          limitOf(row.id) !== null,
      );
      return { parent, allChildren, renderChildren };
    })
    // C-01. `spendByCategory` is each category's OWN direct spend, never the rollup (see
    // foldRollup above) -- a parent whose spending sits entirely in its children reads 0
    // there, so the naive "archived + no direct spend" test used to drop the parent AND,
    // since the walk only ever iterates top-level rows, every live child underneath it too:
    // one click on Settings -> Managers zeroed budgetedLimitCents/budgetedSpentCents/
    // totalSpentCents for the whole subtree and silenced every budget_threshold alert for it.
    // This is the v1.12.1 / item S / MON-1 bug (archiving making a LIMIT vanish while SPEND
    // kept counting) one level up. The fix asks the child predicate's own question, over the
    // rollup rather than the direct map: keep an archived parent when it has direct spend of
    // its own, OR any child survives the predicate above, OR it carries a resolved limit of
    // its own -- an archived parent with a live limit and no spend yet is exactly as real as
    // an archived child in the same state (controller ruling).
    .filter(
      ({ parent, renderChildren }) =>
        !parent.isArchived ||
        (spendByCategory.get(parent.id) ?? 0) !== 0 ||
        renderChildren.length > 0 ||
        limitOf(parent.id) !== null,
    )
    .map(({ parent, allChildren, renderChildren }) =>
      renderChildren.length === 0
        ? buildRow(parent, spendByCategory, scope, userId, month, allChildren, lookups)
        : buildParentRow(parent, spendByCategory, scope, userId, month, renderChildren, allChildren, lookups),
    );
}

/**
 * Flatten budgetProgress()'s parent/child tree into one list, depth-first, parent before its own
 * children.
 *
 * v1.12.1 (ruling P2): this used to live in src/lib/notify/evaluate/pace.ts, which is where a
 * budget helper ended up because the notification evaluators needed it first. It moves here, beside
 * the function whose shape it knows, and pace.ts re-exports it -- so src/lib/budgets.ts never
 * imports from src/lib/notify/**, and monthly.ts and budgets/page.tsx keep working unedited.
 */
export function flattenBudgetRows(rows: BudgetRow[], acc: BudgetRow[] = []): BudgetRow[] {
  for (const row of rows) {
    acc.push(row);
    if (row.children.length > 0) flattenBudgetRows(row.children, acc);
  }
  return acc;
}

/**
 * Every row that carries a figure of its own, in display order: children with a limit, "Everything
 * else" rows, and categories with no children that have a limit. Never a parent, whose figures are
 * the sum of these. An "Everything else" row carries its parent's categoryId, and that id appears
 * once here, so a map or a key by categoryId is safe over THIS list.
 */
export function budgetLines(rows: BudgetRow[]): BudgetRow[] {
  return rows
    .filter((row) => !row.isIncome)
    .flatMap((row) => (row.children.length === 0 ? [row] : [...row.children, ...(row.everythingElse === null ? [] : [row.everythingElse])]))
    .filter((row) => row.limitCents !== null);
}

/**
 * THE one budget total. Three numbers, deliberately not one "spent of limit": all spending against
 * only the budgeted rows reads as a nonsense percentage ("$3,200 of $1,000").
 *   - budgetedLimitCents / budgetedSpentCents: budgetLines(), added up. Each dollar of limit and of
 *     spending is in exactly one line, so no level is counted twice and none is lost.
 *   - totalSpentCents: every top-level row's spend, budgeted or not (a parent's already includes
 *     its children's).
 */
export function budgetTotals(rows: BudgetRow[]): {
  budgetedLimitCents: number;
  budgetedSpentCents: number;
  totalSpentCents: number;
} {
  let budgetedLimitCents = 0;
  let budgetedSpentCents = 0;
  for (const line of budgetLines(rows)) {
    budgetedLimitCents += line.limitCents ?? 0;
    budgetedSpentCents += line.spentCents;
  }
  const totalSpentCents = rows.reduce((sum, row) => (row.isIncome ? sum : sum + row.spentCents), 0);
  return { budgetedLimitCents, budgetedSpentCents, totalSpentCents };
}

/**
 * Copies last month's budget ROWS onto `month`: each limit that was in force, and each "Everything
 * else" figure. Returns how many. Row by row through saveBudgetRow, because the parent's stored
 * limit is the family's sum: copied raw, it would swallow a child budgeted for the first time this
 * month.
 */
export function copyBudgetsFromPreviousMonth(month: string, scope: BudgetScope, userId: number | null): number {
  assertMonth(month);
  const previous = addMonths(month, -1);
  // Archived-inclusive, to match budgetProgress: an archived category can still surface as a
  // read-only row, and dropping its limit would turn "$200 of $300" into unbudgeted spend.
  const all = listCategories({ includeArchived: true });
  const byId = new Map(all.map((category) => [category.id, category]));
  const childrenOf = (id: number) => all.filter((row) => row.parentId === id && !row.isIncome);
  const standsAlone = (category: CategoryRecord) =>
    category.parentId === null || (byId.get(category.parentId)?.isIncome ?? true);
  const copies: { categoryId: number; amountCents: number }[] = [];
  const push = (categoryId: number, amountCents: number | null) => {
    if (amountCents !== null) copies.push({ categoryId, amountCents });
  };
  for (const category of all) {
    if (!standsAlone(category)) continue;
    const children = category.isIncome ? [] : childrenOf(category.id);
    const limits = children.map((child) => resolveBudget(scope, userId, child.id, previous));
    children.forEach((child, index) => push(child.id, limits[index]));
    push(category.id, splitFamily(resolveBudget(scope, userId, category.id, previous), limits).restCents);
  }
  getDb().transaction(() => {
    for (const copy of copies) saveBudgetRow({ scope, userId, month, ...copy });
  });
  return copies.length;
}
