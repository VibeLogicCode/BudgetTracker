import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { billInstallments, categories, loanPayments, transactions, transactionSplits, users, warrantyItems } from '@/db/schema';
import { ownerScope, type Viewer } from '@/lib/auth/viewer';
import { applyRenameRules, runEngine } from '@/lib/categorize/engine';
import { nowIso } from '@/lib/clock';
import { assignTransactionToLoan, settleLoans, syncLoanParts, visibleLoanLinksForTransactions, type MovedLoan } from '@/lib/loans';
import { formatCents, sumCents } from '@/lib/money';
import { OWN_CATEGORY_COUNTS, PART_COUNTS, PART_FOLLOWS } from '@/lib/spend-where';
import type { SplitPerson } from '@/lib/split-person';
import { countsInFullError, LOAN_PART_CATEGORY_ERROR, loanMoneyIsSpending, loanPartProblem, type LoanDirection } from '@/lib/warranty/constants';
import { getWarrantyItem } from '@/lib/warranty/items';

export type { SplitPerson } from '@/lib/split-person';

/**
 * Transaction splits (spec 2026-08-22, v1.7.0, Task 2). A split divides one transaction's
 * amount across more than one category; see the doc comment on `transactionSplits` in
 * src/db/schema.ts for the storage shape and why the sum-of-parts invariant is enforced
 * here rather than by a CHECK (SQLite cannot express a cross-row sum constraint).
 *
 * Design ruling 1 (spec), as amended by v1.63.0 (plan 2026-11-12, S1): a part carries a category,
 * an amount, a note and a person. The person FOLLOWS the transaction unless someone set it
 * (person_set = 1), so Set person, the attribution rules and bulk undo still write only the
 * transaction: the following parts move with it and a deliberately set part stays. Who may act on
 * the transaction (transactionOwners, canActOnOwner) is still the transaction's own person.
 *
 * Design ruling 2 (spec): splits do NOT train the categorizer. Nothing here calls
 * confirmCategory, teaches a Bayes token or writes a merchant rule -- a split is a fact
 * about THIS transaction, not a claim that this merchant always divides this way.
 *
 * transactions.amount_cents is IMMUTABLE after insert (see the comment on that column in
 * schema.ts, and the grep invariant in tests/lib/loans/invariants.test.ts): a split ADDS
 * rows to transaction_splits, it never rewrites the parent's own amount.
 *
 * v2.1.0: a part can be a payment on a loan, and a part can leave its category open. An open one
 * follows its transaction: it has whatever category the transaction has, now and later, and while
 * the transaction has none it waits in Review. A salary with a repayment in it is a part on the
 * loan and a following rest, and still reads as one purchase (asOnePurchase).
 */

export interface SplitPart {
  /** Null follows the transaction's own category. */
  categoryId: number | null;
  /** v2.1.0. The loan this part is a payment on. */
  loanItemId?: number | null;
  amountCents: number;
  note?: string | null;
  /** v1.63.0. Omitted is 'follow', so every caller from before 0032 writes what it always did. */
  person?: SplitPerson;
}

export interface SplitRow extends SplitPart {
  id: number;
  txnId: number;
  /**
   * v1.63.0. The stored pair (see effectivePartPerson, src/lib/split-person.ts). Optional in the
   * type so fixtures built before 0032 still compile; getSplits/splitsForTransactions always fill
   * both.
   */
  personSet?: boolean;
  attributedUserId?: number | null;
}

/** v1.63.0. setTransactionSplits' refusal for a part set to an id with no users row. */
export const UNKNOWN_SPLIT_PERSON_ERROR = 'That person is not in this household.';

/** Same chunking convention as loanLinksForTransactions (src/lib/loans.ts) / dedup.ts. */
const ID_CHUNK = 400;

const SPLIT_SELECTION = {
  id: transactionSplits.id,
  txnId: transactionSplits.txnId,
  categoryId: transactionSplits.categoryId,
  amountCents: transactionSplits.amountCents,
  note: transactionSplits.note,
  personSet: transactionSplits.personSet,
  attributedUserId: transactionSplits.attributedUserId,
  loanItemId: transactionSplits.loanItemId,
} as const;

/**
 * The split-aware row source (consumed by Task 3's aggregate rewrites). LEFT JOIN
 * transaction_splits onto transactions: a split part's own category/amount wins via
 * coalesce, and a transaction with no splits falls through to its own columns -- so a
 * caller that adds this join and swaps in these two fragments gets one row per split part
 * for a split transaction, and unchanged behavior for one that was never split.
 *
 * Consumers add the join themselves --
 *   .leftJoin(transactionSplits, eq(transactionSplits.txnId, transactions.id))
 * -- so this file exports the coalesce fragments only, not a join helper: the join belongs
 * next to whatever WHERE/GROUP BY each aggregate already has.
 *
 * v2.1.0: a part on a loan that is neither income nor spending has no category to read, so
 * EFFECTIVE_CATEGORY gives its transaction's. Every reader leaves such a part out (PART_COUNTS).
 */
export const EFFECTIVE_CATEGORY = sql<number | null>`coalesce(${transactionSplits.categoryId}, ${transactions.categoryId})`;
export const EFFECTIVE_AMOUNT = sql<number>`coalesce(${transactionSplits.amountCents}, ${transactions.amountCents})`;

/**
 * v1.63.0 (plan 2026-11-12, S2). The person a joined row's money belongs to: a set part's own
 * person, otherwise the transaction's. THE one definition of a part's person in SQL; every reader
 * that splits money by person filters and groups on this, never on transactions.attributed_user_id
 * (tests/ops/split-person.test.ts).
 *
 * An unsplit row has no joined part, so person_set is NULL and the transaction's person wins. Not
 * `coalesce`: a set part's NULL is a real answer (Household), not a missing one.
 *
 * Inside a correlated subquery over transaction_splits (the clause builders below), the same
 * fragment reads that subquery's part: SQLite resolves a qualified column against the innermost
 * FROM first, and the transactions reference reaches out to the enclosing row.
 */
export const EFFECTIVE_PERSON = sql<number | null>`(case when ${transactionSplits.personSet} = 1 then ${transactionSplits.attributedUserId} else ${transactions.attributedUserId} end)`;

/**
 * A person scope: a user id, or 'unattributed' for Household (the shape reports.ts and the
 * Transactions filter already use for a person filter).
 */
export type SplitPersonScope = number | 'unattributed';

/** EFFECTIVE_PERSON is this person. NULL-safe for Household; never matches NULL for an id. */
export function effectivePersonIs(person: SplitPersonScope): SQL {
  return person === 'unattributed' ? sql`(${EFFECTIVE_PERSON} is null)` : sql`(${EFFECTIVE_PERSON} = ${person})`;
}

/** EFFECTIVE_PERSON is anyone but this person, Household included. */
function effectivePersonIsNot(person: SplitPersonScope): SQL {
  return person === 'unattributed' ? sql`(${EFFECTIVE_PERSON} is not null)` : sql`(${EFFECTIVE_PERSON} is not ${person})`;
}

/**
 * v1.63.0 (S3, one row per transaction). A transaction is in `person`'s scope when it is theirs and
 * not wholly given away (it is unsplit, or at least one part follows it), or when any part is set
 * to them. A charge whose every part is set to someone else is no longer its own person's.
 *
 * Two arms, each with an index: the first is the transaction's person (transactions_attributed_
 * date_idx) plus one lookup on transaction_splits_txn_idx -- min(person_set) is NULL with no parts,
 * 0 with a following part and 1 when every part is set -- and the second is the partial
 * transaction_splits_person_idx (0032).
 */
export function personRowClause(person: SplitPersonScope): SQL {
  const own =
    person === 'unattributed' ? sql`${transactions.attributedUserId} is null` : sql`${transactions.attributedUserId} = ${person}`;
  const setTo =
    person === 'unattributed' ? sql`${transactionSplits.attributedUserId} is null` : sql`${transactionSplits.attributedUserId} = ${person}`;
  return sql`((${own} and coalesce((select min(${transactionSplits.personSet}) from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id}), 0) = 0) or ${transactions.id} in (select ${transactionSplits.txnId} from ${transactionSplits} where ${transactionSplits.personSet} = 1 and ${setTo}))`;
}

/**
 * v1.63.0 (S3, split-joined aggregates). Over `LEFT JOIN transaction_splits`: the joined rows whose
 * money is `person`'s. The row clause adds nothing to the result (a row holding the person's part is
 * always in their row scope); it is there so the read keeps its index access instead of evaluating
 * the CASE over every joined row.
 */
export function partPersonClause(person: SplitPersonScope): SQL {
  return sql`(${personRowClause(person)} and ${effectivePersonIs(person)})`;
}

/**
 * v1.63.0 (S3, whole-charge reads: insights, recurring charges). The transaction is `person`'s and
 * no part of it is set to anybody else, so the whole charge -- its merchant, its amount, its cadence
 * -- is theirs alone. A shared charge stays in household reads only; a part set to the person
 * themselves does not make it shared.
 */
export function soleOwnerClause(person: number): SQL {
  return sql`(${transactions.attributedUserId} = ${person} and not exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id} and ${transactionSplits.personSet} = 1 and ${transactionSplits.attributedUserId} is not ${person}))`;
}

/**
 * v2.1.0. Which of a transaction's money is meant: all of it, what is income or spending (without
 * the parts on loans that are neither), or only what its own category is about.
 */
export type RowMoney = 'all' | 'counted' | 'own';

const PARTS_MEANT: Record<RowMoney, SQL> = { all: sql`(1 = 1)`, counted: PART_COUNTS, own: PART_FOLLOWS };

/** v2.1.0. An unsplit row, or one with a part that is `person`'s and of the money meant. */
export function holdsMoneyClause(person: SplitPersonScope, money: RowMoney): SQL {
  const parts = sql`select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id}`;
  return sql`(not exists (${parts}) or exists (${parts} and ${PARTS_MEANT[money]} and ${effectivePersonIs(person)}))`;
}

/**
 * v1.63.0 (S3). A row's amount for `person` (null: for everyone): the whole amount when it is
 * unsplit, else the sum of the parts whose effective person is theirs (0 when none is). Over
 * transactions WITHOUT the split join; the parts are read in correlated subqueries. v2.1.0: `money`
 * narrows it to the parts meant.
 *
 * The columns sit inside a nested fragment on purpose: drizzle strips the table name from a column
 * at the TOP level of a select-list fragment when the query reads one table (see
 * transactionHasSplits below), and an unqualified `id` inside the subquery would resolve to
 * transaction_splits.id.
 */
export function scopedAmountSql(person: SplitPersonScope | null, money: RowMoney = 'all'): SQL<number> {
  if (person === null && money === 'all') return sql<number>`${transactions.amountCents}`;
  const theirs = person === null ? PARTS_MEANT[money] : sql`${PARTS_MEANT[money]} and ${effectivePersonIs(person)}`;
  const share = sql`(case when exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id}) then coalesce((select sum(${transactionSplits.amountCents}) from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id} and ${theirs}), 0) else ${transactions.amountCents} end)`;
  return sql<number>`${share}`;
}

/**
 * v2.1.0. How much of a whole transaction is income or spending, for the reads that take it whole
 * (insights, recurring charges, unusual charges). SPEND_ROW_WHERE leaves out a row with none.
 */
export const COUNTED_AMOUNT: SQL<number> = scopedAmountSql(null, 'counted');

/**
 * v1.63.0 (S3). True when the row is split and some part belongs to someone other than `person`, or
 * (v2.1.0) is not of the money meant: what is shown of this row is only part of the charge. Over
 * transactions without the split join, nested for the reason scopedAmountSql gives.
 */
export function hasPartOutsideSql(person: SplitPersonScope | null, money: RowMoney = 'all'): SQL<boolean> {
  const others = person === null ? sql`not ${PARTS_MEANT[money]}` : sql`(${effectivePersonIsNot(person)} or not ${PARTS_MEANT[money]})`;
  const outside = sql`exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id} and ${others})`;
  return sql<boolean>`${outside}`.mapWith((value: unknown) => Number(value) === 1);
}

/**
 * Does this transaction have splits?
 *
 * Lives here, beside the table it asks about, because two modules need the answer for the same
 * reason: a split row's category is not what its parts say it is, so anything that reads the
 * parent's own category as a fact about the household's spending is reading a placeholder. The
 * engine refuses to confirm, clear or flag such a row; the delete path had to stop UNTRAINING one
 * (review E3), and a second hand-written copy of the subquery is how those two would drift.
 *
 * Deliberately a `.where()` predicate rather than a computed `.select()` field: a drizzle column
 * reference interpolated into a raw `sql` fragment is not table-qualified in a SELECT list the way
 * it is in a condition, so as a select field the correlated subquery's bare `id` would resolve
 * against transaction_splits' OWN id and match every row the moment any split exists anywhere.
 * Served by transaction_splits_txn_idx (migration 0009).
 */
export function transactionHasSplits(transactionId: number): boolean {
  return (
    getDb()
      .select({ id: transactions.id })
      .from(transactions)
      .where(
        and(
          eq(transactions.id, transactionId),
          sql`exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id})`,
        ),
      )
      .get() !== undefined
  );
}

/** v2.1.0. Split, and every part has an answer of its own, so the transaction's own category is not one (OWN_CATEGORY_COUNTS). */
export function filedByItsParts(transactionId: number): boolean {
  return (
    getDb()
      .select({ id: transactions.id })
      .from(transactions)
      .where(and(eq(transactions.id, transactionId), sql`not ${OWN_CATEGORY_COUNTS}`))
      .get() !== undefined
  );
}

export function getSplits(txnId: number): SplitRow[] {
  return getDb().select(SPLIT_SELECTION).from(transactionSplits).where(eq(transactionSplits.txnId, txnId)).orderBy(asc(transactionSplits.id)).all();
}

/**
 * One query per chunk, same shape as loanLinksForTransactions: a txnId with no splits is
 * simply absent from the map (callers read it back with `.get(id) ?? []`), and an empty
 * input returns immediately without touching the db.
 */
export function splitsForTransactions(txnIds: number[]): Map<number, SplitRow[]> {
  const out = new Map<number, SplitRow[]>();
  if (txnIds.length === 0) return out;
  const db = getDb();
  for (let offset = 0; offset < txnIds.length; offset += ID_CHUNK) {
    const chunk = txnIds.slice(offset, offset + ID_CHUNK);
    const rows = db.select(SPLIT_SELECTION).from(transactionSplits).where(inArray(transactionSplits.txnId, chunk)).orderBy(asc(transactionSplits.id)).all();
    for (const row of rows) {
      const list = out.get(row.txnId) ?? [];
      list.push(row);
      out.set(row.txnId, list);
    }
  }
  return out;
}

/** v2.1.0. Of these transactions' parts, the ones that are the money meant, and `person`'s when one is named. */
export function partsMeant(txnIds: readonly number[], money: RowMoney, person: SplitPersonScope | null = null): Set<number> {
  const out = new Set<number>();
  for (let offset = 0; offset < txnIds.length; offset += ID_CHUNK) {
    const rows = getDb()
      .select({ id: transactionSplits.id })
      .from(transactionSplits)
      .innerJoin(transactions, eq(transactions.id, transactionSplits.txnId))
      .where(and(inArray(transactionSplits.txnId, txnIds.slice(offset, offset + ID_CHUNK)), PARTS_MEANT[money], person === null ? undefined : effectivePersonIs(person)))
      .all();
    for (const row of rows) out.add(row.id);
  }
  return out;
}

/** Blank becomes absent, the same idiom setTransactionDisplayName (engine.ts) uses for free text. */
function normalizeNote(note: string | null | undefined): string | null {
  if (note === null || note === undefined) return null;
  const trimmed = note.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** The stored pair for an editor choice: follow is (0, NULL), household (1, NULL), a person (1, id). */
function storedPerson(person: SplitPerson | undefined): { personSet: boolean; attributedUserId: number | null } {
  if (person === undefined || person === 'follow') return { personSet: false, attributedUserId: null };
  if (person === 'household') return { personSet: true, attributedUserId: null };
  return { personSet: true, attributedUserId: person };
}

/** A part with nothing of its own but its amount: it goes where its transaction goes. */
function isPlainRest(part: SplitRow): boolean {
  return part.categoryId === null && (part.loanItemId ?? null) === null && part.personSet !== true && (part.note ?? null) === null;
}

/**
 * v2.1.0. The one part on a loan and the rest, when that is all that divides a transaction: such a
 * one still looks and is answered like one purchase. Null for every other split.
 */
export function asOnePurchase(parts: readonly SplitRow[]): { loan: SplitRow; rest: SplitRow } | null {
  if (parts.length !== 2) return null;
  const rest = parts.find(isPlainRest);
  const loan = parts.find((part) => part !== rest);
  if (rest === undefined || loan === undefined || (loan.loanItemId ?? null) === null) return null;
  return loan.personSet === true || (loan.note ?? null) !== null ? null : { loan, rest };
}

/** v2.1.0. How a transaction with parts reads on a screen, for one viewer. */
export interface Shares {
  /** Divided by hand, so its parts are what is shown. False while it still reads as one purchase. */
  divided: boolean;
  /** How much the transaction's own category is about, signed; null when every part has its own answer. */
  restCents: number | null;
  /** What that leaves out: `$120.00 on Work expenses`. Null when there is no such rest. */
  partly: string | null;
}

/** Of these transactions, the ones with parts. A loan the viewer cannot see has no name here, and a part that is not theirs no amount. */
export function sharesOf(txnIds: readonly number[], viewer: Viewer): Map<number, Shares> {
  const own = ownerScope(viewer);
  const splits = splitsForTransactions([...txnIds]);
  const ids = [...splits.keys()];
  const follows = partsMeant(ids, 'own', own);
  const links = visibleLoanLinksForTransactions(ids, viewer);
  const out = new Map<number, Shares>();
  for (const [txnId, parts] of splits) {
    const one = asOnePurchase(parts);
    const rest = parts.filter((part) => follows.has(part.id));
    const total = (some: readonly SplitRow[]) => formatCents(Math.abs(sumCents(some.map((part) => part.amountCents))));
    const loan = links.get(txnId)?.find((link) => link.itemId === one?.loan.loanItemId)?.itemName ?? 'a loan';
    const partly = one !== null ? `${total([one.loan])} on ${loan}` : own === null ? `${total(parts.filter((part) => !rest.includes(part)))} in other parts` : null;
    out.set(txnId, {
      divided: one === null,
      restCents: rest.length === 0 ? null : sumCents(rest.map((part) => part.amountCents)),
      partly: rest.length === 0 ? null : partly,
    });
  }
  return out;
}

/** The loans a transaction's parts are on. */
function loansOfParts(txnId: number): number[] {
  return [...new Set(getSplits(txnId).map((part) => part.loanItemId ?? null).filter((itemId) => itemId !== null))];
}

/** A row whose parts are gone is as it was before it had any. */
function afterLastPart(txnId: number, row: { categoryId: number | null; source: string }): void {
  // Only a row split by a version before 2.0.0 carries a stamp with no category behind it: the engine looks at it anew.
  if (row.categoryId !== null || row.source !== 'manual') return;
  getDb().update(transactions).set({ categorizationSource: 'none' }).where(eq(transactions.id, txnId)).run();
  runEngine([txnId]);
}

/**
 * v2.1.0. Takes parts off a loan that is unlinked or about to be deleted. Each goes back to its
 * transaction's own category, except one that names another: that money was filed there by a person
 * and leaving the loan does not change what it was spent on. The loan's payment is the caller's to
 * remove. When nothing divides the transaction any more the split goes.
 */
export function releaseLoanParts(input: { itemId: number; txnId?: number; at: string }): void {
  const db = getDb();
  const rows = db
    .selectDistinct({ id: transactions.id, categoryId: transactions.categoryId, source: transactions.categorizationSource })
    .from(transactionSplits)
    .innerJoin(transactions, eq(transactions.id, transactionSplits.txnId))
    .where(and(eq(transactionSplits.loanItemId, input.itemId), input.txnId === undefined ? undefined : eq(transactionSplits.txnId, input.txnId)))
    .all();
  for (const row of rows) {
    const followsRow = (part: SplitRow): SplitRow => (part.categoryId === row.categoryId ? { ...part, categoryId: null } : part);
    const parts = getSplits(row.id).map((part) => (part.loanItemId === input.itemId ? followsRow({ ...part, loanItemId: null }) : part));
    const divided = parts.some((part) => !isPlainRest(followsRow(part)));
    const [first, ...others] = parts.filter(isPlainRest);
    for (const part of parts) {
      if (!divided || others.includes(part)) {
        db.delete(transactionSplits).where(eq(transactionSplits.id, part.id)).run();
        continue;
      }
      const amountCents = part === first ? sumCents([part, ...others].map((one) => one.amountCents)) : part.amountCents;
      db.update(transactionSplits)
        .set({ loanItemId: part.loanItemId, categoryId: part.categoryId, amountCents })
        .where(eq(transactionSplits.id, part.id))
        .run();
    }
    db.update(transactions).set({ updatedAt: input.at }).where(eq(transactions.id, row.id)).run();
    if (!divided) afterLastPart(row.id, row);
  }
}

/** Refuses parts on loans that cannot take them, and gives each loan's direction. */
function checkLoanParts(txnId: number, loanIds: readonly number[], viewer: Viewer): Map<number, LoanDirection> {
  const db = getDb();
  const directions = new Map<number, LoanDirection>();
  for (const itemId of loanIds) {
    const loan = getWarrantyItem(itemId, viewer);
    if (loan === null || loan.kind !== 'loan') throw new Error('That loan no longer exists.');
    directions.set(itemId, loan.loanDirection);
  }
  const bill = db
    .select({ name: warrantyItems.name })
    .from(billInstallments)
    .innerJoin(warrantyItems, eq(warrantyItems.id, billInstallments.itemId))
    .where(eq(billInstallments.paidTxnId, txnId))
    .get();
  if (bill !== undefined) throw new Error(countsInFullError(bill.name));
  if (loansOfParts(txnId).length > 0) return directions;
  // A link of the whole to a loan that gets a part now is replaced. One to any other loan would stay, so it has to go first.
  const other = db
    .select({ itemId: loanPayments.itemId, name: warrantyItems.name })
    .from(loanPayments)
    .innerJoin(warrantyItems, eq(warrantyItems.id, loanPayments.itemId))
    .where(eq(loanPayments.txnId, txnId))
    .orderBy(asc(loanPayments.id))
    .all()
    .find((link) => !directions.has(link.itemId));
  if (other !== undefined) throw new Error(countsInFullError(other.name));
  return directions;
}

/**
 * Replaces all splits for a txn in ONE db transaction. Empty array clears splits.
 *
 * v1.63.0: each part's `person` is stored as storedPerson says. An id with no users row is refused
 * (UNKNOWN_SPLIT_PERSON_ERROR) before anything is written. Who may set which person (plan S4) is
 * the calling action's decision, not this function's.
 *
 * v2.1.0: a part may name a loan, and every loan the old or the new parts name moves with them.
 * `viewer` is who asks, required for a part on a loan: a loan they cannot see reads as one that does
 * not exist. A loan part that is spending as well needs a category; on any other a category would
 * say nothing, so none is stored.
 */
export function setTransactionSplits(input: { txnId: number; parts: SplitPart[]; userId: number; viewer?: Viewer; at?: Date }): void {
  const { txnId, parts } = input;

  // "0 to clear" is a first-class shape, not a degenerate 1-part split: a single part is
  // just "recategorize this transaction", which confirmCategory already does -- splits
  // deliberately do not grow a second way to do the same thing.
  if (parts.length === 1) {
    throw new Error('A split needs at least 2 parts, or 0 to clear the existing split.');
  }

  const now = input.at ?? new Date();
  const at = nowIso(now);

  const moved = getDb().transaction((tx): MovedLoan[] => {
    const was = loansOfParts(txnId);
    const parent = tx
      .select({
        amountCents: transactions.amountCents,
        isTransfer: transactions.isTransfer,
        categoryId: transactions.categoryId,
        source: transactions.categorizationSource,
      })
      .from(transactions)
      .where(eq(transactions.id, txnId))
      .get();
    if (!parent) throw new Error(`No transaction ${txnId}`);

    if (parts.length === 0) {
      tx.delete(transactionSplits).where(eq(transactionSplits.txnId, txnId)).run();

      // This write must stay UNCONDITIONAL -- do not fold it back into the branch below. The
      // fingerprint consumer is evaluateBudgets() (src/lib/notify/evaluate/budget.ts), which short-circuits a whole tick when transactions(count, max(id),
      // max(updated_at)) + budgets(count, max(id)) are unchanged since the last evaluation.
      // Clearing a split on a row that already carried a category changes what every
      // aggregate reports for that category (its spend jumps from the split's own part back
      // up to the parent's full amount) without inserting or deleting a transaction row, and
      // -- in that case -- without touching categorization_source either, so updated_at is
      // the ONLY column left that can move the fingerprint and let the evaluator notice. It
      // is also the honest record: the transaction's effective categorization just changed.
      // Losing this (e.g. by "simplifying" it back inside the branch below) lets a split that
      // was keeping a category under budget get cleared, silently overshoot, and never alert
      // until some unrelated transaction happens to change the fingerprint first.
      tx.update(transactions).set({ updatedAt: at }).where(eq(transactions.id, txnId)).run();

      const loans = syncLoanParts({ txnId, was, at });
      afterLastPart(txnId, parent);
      return loans;
    }

    // A transfer is excluded from every spend/income aggregate (Global Constraints) and has
    // no "category" to divide among parts in the first place.
    if (parent.isTransfer) throw new Error('Transfers cannot be split.');

    const parentSign = Math.sign(parent.amountCents);
    for (const part of parts) {
      if (part.amountCents === 0 || Math.sign(part.amountCents) !== parentSign) {
        throw new Error(
          `Each split amount must be nonzero and match the transaction's sign (transaction is ${formatCents(parent.amountCents)}; got ${formatCents(part.amountCents)}).`,
        );
      }
    }

    const total = sumCents(parts.map((part) => part.amountCents));
    if (total !== parent.amountCents) {
      throw new Error(
        `Split parts total ${formatCents(total)} but the transaction is ${formatCents(parent.amountCents)} (difference ${formatCents(total - parent.amountCents)}).`,
      );
    }

    const loanIds = [...new Set(parts.map((part) => part.loanItemId ?? null).filter((itemId) => itemId !== null))];
    if (loanIds.length > 0 && input.viewer === undefined) throw new Error('A part on a loan needs to know who asks.');
    const directions = input.viewer === undefined || loanIds.length === 0 ? new Map<number, LoanDirection>() : checkLoanParts(txnId, loanIds, input.viewer);
    /** Lent, paid back to the household or borrowed: neither income nor spending, so no category. */
    const onlyMoves = (part: SplitPart): boolean => {
      const direction = directions.get(part.loanItemId ?? 0);
      return direction !== undefined && !loanMoneyIsSpending(direction, part.amountCents);
    };
    if (parts.some((part) => (part.loanItemId ?? null) !== null && part.categoryId === null && !onlyMoves(part))) throw new Error(LOAN_PART_CATEGORY_ERROR);

    // Existence + archived-status checked together, one query for every distinct category
    // in the split rather than one query per part.
    const categoryIds = [...new Set(parts.map((part) => (onlyMoves(part) ? null : part.categoryId)).filter((categoryId) => categoryId !== null))];
    const categoryRows = tx
      .select({ id: categories.id, name: categories.name, isArchived: categories.isArchived })
      .from(categories)
      .where(inArray(categories.id, categoryIds))
      .all();
    const byId = new Map(categoryRows.map((row) => [row.id, row]));
    for (const categoryId of categoryIds) {
      const category = byId.get(categoryId);
      if (!category) throw new Error(`No category ${categoryId}`);
      if (category.isArchived) throw new Error(`Category "${category.name}" is archived and cannot be used in a split.`);
    }

    // One query for every distinct person named, the same shape as the category check above.
    const personIds = [...new Set(parts.map((part) => part.person).filter((person): person is number => typeof person === 'number'))];
    if (personIds.length > 0) {
      const known = new Set(
        tx
          .select({ id: users.id })
          .from(users)
          .where(inArray(users.id, personIds))
          .all()
          .map((row) => row.id),
      );
      if (personIds.some((id) => !known.has(id))) throw new Error(UNKNOWN_SPLIT_PERSON_ERROR);
    }

    tx.delete(transactionSplits).where(eq(transactionSplits.txnId, txnId)).run();
    for (const part of parts) {
      const { personSet, attributedUserId } = storedPerson(part.person);
      tx.insert(transactionSplits)
        .values({
          txnId,
          categoryId: onlyMoves(part) ? null : part.categoryId,
          amountCents: part.amountCents,
          note: normalizeNote(part.note),
          personSet,
          attributedUserId,
          loanItemId: part.loanItemId ?? null,
          createdAt: at,
        })
        .run();
    }

    // Nothing else on the row moves. Its parts are what take it out of Review (REVIEW_WHERE leaves
    // out every row whose parts all have an answer of their own), and without them it has to be back
    // exactly as it waited: a guess, a new store, or no category at all.
    tx.update(transactions).set({ updatedAt: at }).where(eq(transactions.id, txnId)).run();
    const loans = syncLoanParts({ txnId, was, at });
    // The loan gave the whole row its name. Only partly on a loan, it has its own again.
    if (loanIds.length > 0) applyRenameRules([txnId]);
    return loans;
  });
  settleLoans(moved, now);
}

/** setLoanPart's refusal for a purchase whose parts were chosen one by one. */
export const DIVIDED_ALREADY_ERROR = 'This one is split. Use Change the split… to put a part of it on a loan.';

/**
 * v2.1.0. Counts `amountCents` (unsigned) of a transaction on a loan and leaves the rest alone: the
 * part on the loan, and a rest that follows the transaction. All of it is a link of the whole again.
 * A part that is spending as well takes the category the transaction has, so changing that later is
 * about the rest only. One still waiting for an answer is not taken: nobody has said yes to it.
 */
export function setLoanPart(input: { txnId: number; itemId: number; amountCents: number; viewer: Viewer; at?: Date }): void {
  const { txnId, itemId, amountCents, viewer, at } = input;
  getDb().transaction((tx) => {
    const txn = tx
      .select({
        amountCents: transactions.amountCents,
        categoryId: transactions.categoryId,
        source: transactions.categorizationSource,
        newStore: transactions.newStore,
      })
      .from(transactions)
      .where(eq(transactions.id, txnId))
      .get();
    if (txn === undefined) throw new Error('That transaction no longer exists.');
    const answered = txn.source === 'bayes' || txn.newStore ? null : txn.categoryId;
    const whole = Math.abs(txn.amountCents);
    const problem = loanPartProblem(amountCents, whole);
    if (problem !== null) throw new Error(problem);
    const parts = getSplits(txnId);
    const one = asOnePurchase(parts);
    if (parts.length > 0 && one === null) throw new Error(DIVIDED_ALREADY_ERROR);

    if (amountCents === whole) {
      if (parts.length > 0) setTransactionSplits({ txnId, parts: [], userId: viewer.id, viewer, at });
      assignTransactionToLoan({ txnId, itemId, viewer, at });
      return;
    }
    const sign = Math.sign(txn.amountCents);
    // On the same loan as before it keeps its category: the transaction's own may have changed since.
    const kept = one !== null && one.loan.loanItemId === itemId ? one.loan.categoryId : null;
    setTransactionSplits({
      txnId,
      parts: [
        { loanItemId: itemId, categoryId: kept ?? answered, amountCents: sign * amountCents },
        { categoryId: null, amountCents: sign * (whole - amountCents) },
      ],
      userId: viewer.id,
      viewer,
      at,
    });
  });
}
