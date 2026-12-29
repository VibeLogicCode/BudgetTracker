import { and, asc, desc, eq, gte, inArray, isNotNull, lte, ne, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { z } from '@/lib/zod';
import { getDb } from '@/db/client';
import { accounts, categories, imports, loanPayments, transactions, transactionSplits, users, warrantyItems } from '@/db/schema';
import { getAccount } from '@/lib/accounts';
import { viewerFor } from '@/lib/auth/users';
import { canActOnOwner, NOT_YOURS_ERROR, ownerScope, type Viewer } from '@/lib/auth/viewer';
import { recordSetAside, reopenSetAsideFor } from '@/lib/import/set-aside';
import {
  REVIEW_SUGGESTED_WHERE,
  REVIEW_UNCATEGORIZED_WHERE,
  REVIEW_WHERE,
  UNCATEGORIZED_WHERE,
  buildContext,
  confirmCategory,
  runEngine,
} from '@/lib/categorize/engine';
import { normalizeMerchant } from '@/lib/categorize/normalize';
import { setNextTime, storeMemory } from '@/lib/categorize/next-time';
import { rulesOfStore, storeKey } from '@/lib/categorize/stores';
import { nowIso } from '@/lib/clock';
import { isIsoDate } from '@/lib/dates';
import {
  applyPaymentMatchers,
  assignTransactionToLoan,
  reverseInstallmentLinksForTransactions,
  catchUpLoans,
  reverseLoanLinksForTransactions,
} from '@/lib/loans';
import { untrain } from '@/lib/categorize/bayes';
import { tokenize } from '@/lib/categorize/normalize';
import { appendAudit } from '@/lib/audit';
import { getWarrantyItem } from '@/lib/warranty/items';
import { transactionImports } from '@/db/schema';
// F-07 (v1.31.0). See buildWhere's search clause below for why this is the ONLY new import the
// feature needs -- the split editor already proved this parser handles a person's typed amount.
import { parseAmountToCents } from '@/lib/money';
import {
  effectivePersonIs,
  hasPartOutsideSql,
  holdsMoneyClause,
  personRowClause,
  scopedAmountSql,
  type RowMoney,
  type SplitPersonScope,
} from '@/lib/splits';
import { OWN_CATEGORY_COUNTS, PART_FOLLOWS, SPEND_ROW_WHERE, SPENDING_OUT_WHERE } from '@/lib/spend-where';

export interface TransactionFilter {
  accountId?: number | null;
  categoryId?: number | 'uncategorized' | null;
  /**
   * v1.21.0 item 3 (a reported screen, chip row: the filter on the transactions page only
   * matched where the parent was assigned directly and ignored every child). Only meaningful when
   * `categoryId` is a number:
   *   - false/omitted (what a chip does) -- `categoryId` AND its children match. The category
   *     tree is two levels deep (src/lib/categories.ts), so "children" here means exactly
   *     that: this id plus its direct children, never a general recursive walk for a depth
   *     this app does not have.
   *   - true -- `categoryId` alone matches, no children. What the Budgets "Not in a
   *     sub-category" row's drill-down wants (its own categoryTransactions call, in
   *     src/lib/budgets.ts, already does this filtering a different way for a different
   *     surface -- this is the same answer for the Transactions page).
   * One filter, two stated meanings, neither inferred -- see buildWhere's own comment on
   * categoryMatchClause below for the rest of the reasoning, including why this is also
   * split-aware.
   */
  categoryExact?: boolean;
  attributedUserId?: number | 'unattributed' | null;
  from?: string | null;
  to?: string | null;
  search?: string | null;
  /**
   * v2.1.0. `?by=store`: `search` came from a link about a store, not from a person typing. It is held
   * to names, notes and amounts, because a store called RENT is not everything filed under Rent.
   */
  searchStoresOnly?: boolean;
  uncategorizedOnly?: boolean;
  /**
   * v1.56.1. `?spending=1`: money out that counts as spend, SPENDING_OUT_WHERE (src/lib/spend-where.ts)
   * imported, never restated -- no transfers, no money lent out, no money in. Budgets' Categorize
   * link sends it with `category=uncategorized`, which is exactly the set its Not categorized yet
   * card counts (uncategorizedSpend, src/lib/budgets.ts), loan repayments with no category included.
   */
  spendingOnly?: boolean;
  /**
   * Spec 2026-10-21 (fix from Budgets) §2.6. `?spend=1`: the rows that count toward a budget,
   * SPEND_ROW_WHERE (src/lib/spend-where.ts) imported, never restated -- no transfers, no loan
   * principal, but a categorized refund stays. Mirrors categoryTransactions (src/lib/budgets.ts),
   * the set a Budgets card sums, so a card's rows add up to the figure it shows.
   */
  spendRowsOnly?: boolean;
  /**
   * Spec 2026-10-21 (fix from Budgets) §2.6. `?id=<n>`: one transaction. The id is the whole
   * question; it is one more AND clause, so it never widens what a self viewer's owner scope allows.
   */
  id?: number | null;
  /**
   * v1.24.0 Lane A item 2 (reported: once a transfer is applied it is hard to find
   * that data again). Three states, not a boolean -- a mis-tagged transfer needs a way BACK.
   * REVIEW_WHERE (src/lib/categorize/engine.ts) excludes every transfer unconditionally, so a
   * row wrongly flagged a transfer was already invisible to the review queue before this field
   * existed; the old two-state "hide transfers" checkbox then ALSO hid it from the default list
   * the moment it was flagged, which left no filter anywhere on this page that could ever surface
   * that row again. `'only'` is that recovery path -- the one view that shows transfers and
   * nothing else, so the row can be found and un-flagged.
   *   - `'all'` (default; `undefined` behaves the same) -- no clause, today's behaviour unchanged.
   *   - `'none'` -- ordinary spending only, transfers excluded (the old `includeTransfers: false`).
   *   - `'only'` -- transfers only, nothing else.
   */
  transferView?: 'all' | 'only' | 'none';
  /**
   * v1.14.1 ruling R1. `?review=1` is a filter, not a page: this pushes engine.ts's own
   * REVIEW_WHERE into buildWhere (never restated here) and flips listTransactions to oldest-first
   * order. Ruling R2 (a self viewer never sees the
   * household-wide queue) is enforced by the CALLER forcing this false, not here -- buildWhere's
   * ownerScope clause below is unconditional regardless, so even an unforced call still narrows to
   * the viewer's own rows.
   */
  reviewOnly?: boolean;
  /**
   * v1.25.0 Lane R item R1 (deferred from v1.20.0). `?queue=suggested` / `?queue=uncategorized`,
   * a chip filter ALONGSIDE `reviewOnly` -- meaningless (and ignored, see buildWhere below) when
   * `reviewOnly` is not also set, since these two states only partition REVIEW_WHERE's own scope.
   * `undefined` (absent, or a hand-edited junk value -- readFilter, page.tsx, never lets anything
   * else through) means both, today's behaviour. See REVIEW_SUGGESTED_WHERE/
   * REVIEW_UNCATEGORIZED_WHERE (src/lib/categorize/engine.ts) for what each one actually means
   * and why it is safe to AND onto REVIEW_WHERE rather than a second, independent definition.
   */
  reviewQueue?: 'suggested' | 'uncategorized';
  /**
   * v1.26.0 Lane 2 item 2. Restrict to rows carrying one `categorization_source` value. The full
   * set the column allows (src/db/schema.ts: the enum is the whole storage domain, and there is no
   * SQL CHECK behind it) -- not just `'rule'` -- because a filter that accepts only the value
   * today's caller wants is a filter the next caller has to widen, and the other three are all
   * answerable questions ("what did Bayes guess", "what have we confirmed by hand", "what has
   * nothing said anything about").
   *
   * `'rule'` is the audit case this release exists for: REVIEW_WHERE (src/lib/categorize/engine.ts)
   * is `category IS NULL OR source = 'bayes'`, so a rule-assigned row is treated as settled and
   * NEVER enters the review queue -- which is correct (rules must not create as much work as they
   * save) and left the household with no surface at all that showed what the rules had done. This
   * field plus `importId` below is that surface: "show me what the rules did to that import".
   *
   * Deliberately one value, not an array. Every caller so far asks about exactly one source, and a
   * set-valued filter would need its own empty-set decision (no rows? all rows?) for no question
   * anybody has.
   */
  source?: CategorizationSource;
  /**
   * v1.26.0 Lane 2 item 2. Restrict to one import batch, served by the existing
   * `transactions_import_idx` (migration 0000, on import_id alone) with no join and no new index.
   *
   * `transactions.import_id` -- the import that INSERTED the row -- is authoritative here, NOT the
   * `transaction_imports` join table, and the two genuinely can disagree. commitImport
   * (src/lib/import/commit.ts) writes import_id once, on insert, and additionally links EVERY row
   * it handled into transaction_imports including rows it recognised as duplicates of an earlier
   * import -- deliberately, because that association is what makes undo safe for overlapping
   * date-range exports (partitionByAssociation). So re-importing an overlapping statement gives an
   * already-present row a second transaction_imports row while its import_id still names the
   * import that first brought it in.
   *
   * The household's question is "what happened in that import" -- the rows it ADDED, which is
   * exactly `imports.rows_added` and exactly what the import summary screen already told them.
   * A duplicate row was not added by the second import; it was already there and its rule
   * assignment was already part of the first import's batch. Auditing it again under the second
   * import would show the household rows they had already dismissed, which is the one thing a
   * dismissible batch must not do.
   *
   * One consequence, stated rather than hidden: undoing an import sets import_id to NULL on any row
   * that SURVIVES the undo (imports.import_id is ON DELETE SET NULL, and a row shared with a second
   * import is kept). Such a row keeps its transaction_imports link to the surviving import but
   * belongs to no batch by this filter. That is the honest answer -- the batch it was audited under
   * no longer exists, and the surviving import never added it -- and it is a row the household has
   * already seen twice.
   */
  importId?: number | null;
  /**
   * v1.62.0 (plan item 1, review by merchant). One merchant's rows: `normalized_merchant = ?`,
   * exact, `''` included (the group of rows with no merchant name). Never read from the URL: the
   * merchant group's decision sets it on the filter the posted querystring rebuilds, so the rows it
   * writes are the rows the group header counted. One more AND clause, so it only ever narrows.
   */
  merchantExact?: string | null;
  /** Every purchase from one store, whichever way the bank spelled it. A store's key, see storeKey. */
  store?: string | null;
  /** Money that came in: a positive amount that is not a transfer. */
  moneyInOnly?: boolean;
  /**
   * v1.26.0 Lane 2 item 1. Which column orders the list. `undefined` -- the ONLY default -- leaves
   * listTransactions' order exactly as it has always been: newest first, or oldest first while
   * `reviewOnly` is set (working a queue front-to-back). `direction` below is read only when this
   * is set, so a caller that passes a direction and no sort changes nothing.
   *
   * `'category'` sorts by category NAME, never by id -- an id order is meaningless to a person. It
   * needs no join of its own: baseQuery already LEFT JOINs `categories` on `transactions.categoryId`
   * to select `categoryName` for the row, and that join is on a primary key so it matches at most
   * one row and cannot fan a transaction out into several. A correlated `(select name from
   * categories where id = category_id)` in the ORDER BY would have produced the identical order at
   * the cost of a second lookup per row for a column already in hand.
   *
   * That also settles which category a SPLIT transaction sorts by: its own `category_id`, the same
   * value the list DISPLAYS in that row's category cell -- not its parts'. A split has no single
   * category (that is what makes it a split), so sorting it by anything other than what the row
   * shows would put it somewhere the reader cannot account for. In practice a split row's own
   * category_id is usually NULL (setTransactionSplits never invents or overwrites it, see
   * src/lib/splits.ts), so it lands with the uncategorized rows -- last, per `direction` below.
   * The flat list is one row per transaction; the reports decompose a split across its parts.
   */
  sort?: TransactionSort;
  /**
   * v1.26.0 Lane 2 item 1. Read only when `sort` is set (see above); defaults to `'desc'` there,
   * matching the page's own long-standing newest-first default rather than inventing a second one.
   *
   * Under `sort: 'category'` an UNCATEGORIZED row sorts LAST in BOTH directions, which is why this
   * is not simply an ASC/DESC flip. "No category" is not a name: it does not belong at either end
   * of an alphabet, and SQLite would otherwise put it first under ASC and last under DESC purely
   * because NULL sorts low -- so half the time the reader's first screenful would be rows with
   * nothing in the column they just asked to sort by. Last in both directions makes the answer to
   * "sort by category" the same shape whichever way it is pointed: named categories in the order
   * asked, then the rows that have none.
   */
  direction?: SortDirection;
  page?: number;
  pageSize?: number;
}

/**
 * v1.26.0 Lane 2 item 2. The whole domain of `transactions.categorization_source`, mirrored from
 * src/db/schema.ts and identical to TransactionRow.source below -- exported so a caller
 * (a route's zod schema, a URL reader) can enumerate the accepted values instead of restating them.
 */
export type CategorizationSource = 'rule' | 'bayes' | 'manual' | 'none';

/** v1.26.0 Lane 2 item 1. See TransactionFilter.sort. */
export type TransactionSort = 'date' | 'store' | 'account' | 'amount' | 'category';

/** v1.26.0 Lane 2 item 1. See TransactionFilter.direction. */
export type SortDirection = 'asc' | 'desc';

export interface TransactionRow {
  id: number;
  date: string;
  accountId: number;
  accountName: string;
  rawDescription: string;
  /** Spec v1.4: what the UI shows when set; raw_description is the fallback. */
  displayDescription: string | null;
  displaySource: 'manual' | 'rename' | 'loan' | null;
  normalizedMerchant: string;
  /**
   * v1.63.0 (plan 2026-11-12, S3): under a person scope (a person filter, or a self viewer) this is
   * that person's share of the row (scopedAmountSql: the whole amount when unsplit, else the sum of
   * the parts that are theirs). Otherwise the whole amount, as always. v2.1.0: under a filter for
   * spending or for uncategorized spending it is only the money that filter is about (moneyMeant).
   */
  amountCents: number;
  /**
   * v1.63.0. The whole charge for a household viewer, null for a self viewer (who never receives
   * the whole of a charge shared with someone else). Optional so rows built elsewhere still type.
   */
  parentAmountCents?: number | null;
  /** v1.63.0. True when the row is split and a part of it is outside the person scope (v2.1.0: or the money) it was read under. */
  partial?: boolean;
  categoryId: number | null;
  categoryName: string | null;
  source: 'rule' | 'bayes' | 'manual' | 'none';
  confidence: number | null;
  isTransfer: boolean;
  /**
   * The TRANSACTION's person, which still decides who may act on it (transactionOwners). v1.63.0 fix
   * round: null for a self viewer on a row that is not theirs, like the name, notes and account name.
   */
  attributedUserId: number | null;
  /**
   * v1.63.0: null for a self viewer when the transaction is someone else's (the row is in their
   * scope through a part of theirs), so another person's name never reaches them.
   */
  attributedUserName: string | null;
  notes: string | null;
  importId: number | null;
}

export interface TransactionPage {
  rows: TransactionRow[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
  /**
   * F-02 (v1.31.0, the question asked: "how much went on the Visa this month?"). Signed sums over
   * the WHOLE filtered set (every page, not just `rows`), same `where` as `total` -- see
   * listTransactions for why that is one query, not two.
   *
   * `outCents` is spending: the sum of every NEGATIVE `amountCents` row, so it is itself negative
   * (or zero). `inCents` is the sum of every POSITIVE row. Two figures, never netted into one,
   * because a `transferView: 'all'` view of a credit card includes the payment TO the card as a
   * positive row -- netting it against the card's own spending would make that payment vanish
   * into a smaller "spent" number instead of showing up as the money it plainly is. This
   * is deliberately NOT `SPEND_ROW_WHERE` (src/lib/spend-where.ts): that module answers "does this
   * count as spend at all" for budgets and reports, and a `transfers=all` reader wants every row
   * the list shows summed.
   *
   * NOT split-aware (but see moneyMeant) -- the row's own `amountCents`, the same figure the flat
   * list displays and the same rows `total`'s `where` runs over. v1.63.0: under a
   * person scope the row's amount is that person's share (TransactionRow.amountCents), so these
   * sum the shares, exactly what the rows above them show.
   */
  outCents: number;
  inCents: number;
  /** The same two sums with transfers left out: moving money between accounts is neither. */
  spentCents: number;
  receivedCents: number;
}

/** The longest note a transaction, or a part of a split, keeps. */
export const TRANSACTION_NOTE_MAX_CHARS = 500;

/** v1.64.1. The most parts one split may be saved with (the split editor's posted parts). */
export const MAX_SPLIT_PARTS = 50;

export const manualTransactionSchema = z.object({
  accountId: z.number().int().positive(),
  date: z.string().refine(isIsoDate, 'Date must be YYYY-MM-DD'),
  description: z.string().trim().min(1, 'Description is required').max(300),
  amountCents: z.number().int(),
  categoryId: z.number().int().positive().nullable(),
  attributedUserId: z.number().int().positive().nullable(),
  notes: z.string().trim().max(TRANSACTION_NOTE_MAX_CHARS).nullable().optional(),
});

/** Spec v1.4: display_description when set, raw_description otherwise. */
export function displayNameOf(row: Pick<TransactionRow, 'rawDescription' | 'displayDescription'>): string {
  return row.displayDescription !== null && row.displayDescription.length > 0 ? row.displayDescription : row.rawDescription;
}

/** No part outside the scope: the value `partial` takes for a read with no person scope. */
const NO_PART_OUTSIDE = sql<boolean>`0`.mapWith((value: unknown) => Number(value) === 1);

/**
 * v1.63.0 fix round. The account name a self viewer reads on a row that is not theirs (they hold a
 * part of it): the placeholder the app prints for "no value", so the other person's account name
 * never reaches them. Exported for the tax detail rows, which follow the same rule.
 */
export const OTHER_ACCOUNT_LABEL = '—';

/**
 * v1.63.0 fix round. `value` on the self viewer's own row, `otherwise` on a row they reach only
 * through a part of theirs. Nested for the reason scopedAmountSql gives (src/lib/splits.ts).
 */
function ownRowOnly<T>(ownView: number, value: SQLWrapper, otherwise: SQL): SQL<T> {
  return sql<T>`${sql`(case when ${transactions.attributedUserId} = ${ownView} then ${value} else ${otherwise} end)`}`;
}

/**
 * v1.64.1. True when the row's display name is one this self viewer may read on their own row: any
 * name but a loan label, and a loan label only while every loan the row is linked to is theirs
 * (the items getWarrantyItem resolves for them). A loan label names its loan, so a row of theirs
 * that a household loan rule linked to someone else's loan reads as its bank text.
 */
function loanLabelReadable(ownView: number): SQL {
  return sql`(coalesce(${transactions.displaySource}, '') <> 'loan' or (
    exists (select 1 from ${loanPayments} where ${loanPayments.txnId} = ${transactions.id})
    and not exists (
      select 1 from ${loanPayments}
      inner join ${warrantyItems} on ${warrantyItems.id} = ${loanPayments.itemId}
      where ${loanPayments.txnId} = ${transactions.id} and ${warrantyItems.ownerUserId} <> ${ownView}
    )
  ))`;
}

/**
 * v1.64.1. The one description fragment every reader of a row's name shares (the transactions list
 * and its previews, merchant groups, Budgets' category rows, the largest purchases, the tax detail
 * rows and so the year-end pack). `ownView` is the self viewer's own id, or null for a household
 * viewer, who reads every name as stored.
 *
 * Built on ownRowOnly: on a row a self viewer reaches only through a part of theirs, no display name
 * at all -- no loan label and no name someone typed -- so the row reads as its bank text, and its
 * display source reads null. On their own row, everything but a loan label for a loan they do not
 * hold (loanLabelReadable).
 */
export function displayDescriptionFor(ownView: number | null): SQL<string | null> {
  if (ownView === null) return sql<string | null>`${transactions.displayDescription}`;
  return ownRowOnly<string | null>(
    ownView,
    sql`(case when ${loanLabelReadable(ownView)} then ${transactions.displayDescription} else null end)`,
    sql`null`,
  );
}

/** v1.64.1. The display source beside displayDescriptionFor: null wherever that name reads null. */
export function displaySourceFor(ownView: number | null): SQL<TransactionRow['displaySource']> {
  if (ownView === null) return sql<TransactionRow['displaySource']>`${transactions.displaySource}`;
  return ownRowOnly<TransactionRow['displaySource']>(
    ownView,
    sql`(case when ${loanLabelReadable(ownView)} then ${transactions.displaySource} else null end)`,
    sql`null`,
  );
}

/**
 * v1.64.1. The text a row is shown by, as displayNameOf reads it: the readable display name when it
 * has one, else the bank's own wording.
 */
export function descriptionFor(ownView: number | null): SQL<string> {
  return sql<string>`coalesce(nullif(${displayDescriptionFor(ownView)}, ''), ${transactions.rawDescription})`;
}

/** On a row a self viewer reaches only through a part, the account is not theirs to see. */
function accountNameFor(ownView: number | null): SQL<string> {
  return ownView === null ? sql<string>`${accounts.name}` : ownRowOnly<string>(ownView, accounts.name, sql`${OTHER_ACCOUNT_LABEL}`);
}

/**
 * v1.63.0 (plan 2026-11-12, S3). The row read model, for one person scope.
 *
 * `person` is whose share the row is read at (sharePerson: a self viewer's own id, else the person
 * filter, else null for the whole charge). `ownView` is the self viewer's own id, or null for a
 * household viewer: a self viewer gets no whole amount and no other person's name.
 *
 * Fix round: on a row a self viewer reaches only through a part (the transaction is someone else's
 * or Household's) they also get no note, no account name and no person id. attributedUserId reads
 * null there, which the list already treats as "not yours" (no checkbox, no row menu) and prints as
 * Household, the name it already prints for such a row; the split filter in page.tsx and the CSV keep
 * only parts set to the viewer either way.
 */
function selectionFor(person: SplitPersonScope | null, ownView: number | null, money: RowMoney = 'all') {
  return {
    id: transactions.id,
    date: transactions.date,
    accountId: transactions.accountId,
    accountName: accountNameFor(ownView),
    rawDescription: transactions.rawDescription,
    // v1.64.1: the shared description fragment, so a self viewer reads no loan label and no typed
    // name on a row they reach only through a part (displayDescriptionFor).
    displayDescription: ownView === null ? transactions.displayDescription : displayDescriptionFor(ownView),
    displaySource: ownView === null ? transactions.displaySource : displaySourceFor(ownView),
    normalizedMerchant: transactions.normalizedMerchant,
    amountCents: scopedAmountSql(person, money),
    parentAmountCents: ownView === null ? sql<number | null>`${transactions.amountCents}` : sql<number | null>`null`,
    partial: person === null && money === 'all' ? NO_PART_OUTSIDE : hasPartOutsideSql(person, money),
    categoryId: transactions.categoryId,
    categoryName: categories.name,
    source: transactions.categorizationSource,
    confidence: transactions.confidence,
    isTransfer: transactions.isTransfer,
    attributedUserId:
      ownView === null ? transactions.attributedUserId : ownRowOnly<number | null>(ownView, transactions.attributedUserId, sql`null`),
    attributedUserName:
      ownView === null ? sql<string | null>`${users.name}` : ownRowOnly<string | null>(ownView, users.name, sql`null`),
    notes: ownView === null ? transactions.notes : ownRowOnly<string | null>(ownView, transactions.notes, sql`null`),
    importId: transactions.importId,
  };
}

function baseQuery(selection: ReturnType<typeof selectionFor> = selectionFor(null, null)) {
  return getDb()
    .select(selection)
    .from(transactions)
    .innerJoin(accounts, eq(accounts.id, transactions.accountId))
    .leftJoin(categories, eq(categories.id, transactions.categoryId))
    .leftJoin(users, eq(users.id, transactions.attributedUserId));
}

/**
 * v1.63.0. The people a filter and a viewer scope the rows to: the person filter, then the self
 * viewer's own id, each once. Two different people is a self viewer asking for somebody else.
 */
function rowPersons(filter: Pick<TransactionFilter, 'attributedUserId'>, viewer: Viewer): SplitPersonScope[] {
  const out: SplitPersonScope[] = [];
  if (filter.attributedUserId === 'unattributed' || typeof filter.attributedUserId === 'number') out.push(filter.attributedUserId);
  const own = ownerScope(viewer);
  if (own !== null && !out.includes(own)) out.push(own);
  return out;
}

/** v1.63.0. Whose share a row is read at: the self viewer's own, else the person filter, else none. */
function sharePerson(filter: Pick<TransactionFilter, 'attributedUserId'>, viewer: Viewer): SplitPersonScope | null {
  const own = ownerScope(viewer);
  if (own !== null) return own;
  return filter.attributedUserId === 'unattributed' || typeof filter.attributedUserId === 'number' ? filter.attributedUserId : null;
}

/**
 * v2.1.0. A list of what counts as spending shows each row at what counts: without its parts on loans
 * that are neither income nor spending, and, when it is also the uncategorized ones, only the part
 * with no category (uncategorizedSpend counts exactly that). Every other list shows the whole row.
 */
export function moneyMeant(filter: TransactionFilter): RowMoney {
  if (filter.spendingOnly !== true && filter.spendRowsOnly !== true) return 'all';
  return filter.categoryId === 'uncategorized' || filter.uncategorizedOnly === true ? 'own' : 'counted';
}

/**
 * v1.63.0 fix round. The amount a row shows under this filter and viewer: the share under a person
 * scope (scopedAmountSql), else the whole charge. One expression for the rows, the footer sums, the
 * amount search and the amount sort, so the four cannot disagree.
 */
function rowAmountSql(filter: TransactionFilter, viewer: Viewer): SQL {
  return sql`${scopedAmountSql(sharePerson(filter, viewer), moneyMeant(filter))}`;
}

/**
 * SQL LIKE gives % and _ wildcard meaning, so a user searching for "50%" was matching
 * "50" followed by anything, and "_" matched any single character. Neither is a security
 * hole (the needle is still a bound parameter), but both are silently wrong results.
 * Escaping them (and the escape character itself, first) with an explicit ESCAPE clause
 * makes the search literal, which is what a search box in a finance app should be.
 */
const LIKE_ESCAPE = '\\';

function escapeLikeNeedle(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `${LIKE_ESCAPE}${match}`);
}

/**
 * v1.21.0 item 3. `categoryId`'s children -- this id plus every category with it as a
 * `parentId` (src/db/schema.ts). The tree is two levels deep, so this is deliberately a flat
 * lookup, not a recursive walk: there is no grandchild to find. Archived children are
 * included on purpose, matching foldRollup's own archived-inclusive child list in
 * src/lib/budgets.ts -- a chip for "Health" must still find a transaction filed under a
 * since-archived "Dental" before it was archived, the same way the Health budget card's own
 * total already counts that spend.
 */
function descendantCategoryIds(categoryId: number): number[] {
  const children = getDb()
    .select({ id: categories.id })
    .from(categories)
    .where(eq(categories.parentId, categoryId))
    .all();
  return [categoryId, ...children.map((row) => row.id)];
}

/**
 * v2.1.0. The categories a search names: every one whose name holds the words, and, as the Category
 * filter does, everything in a group whose name does. Archived ones too, for their old purchases.
 * Compared here and not with LIKE, so % and _ are themselves and accents fold in any case.
 */
function categoryIdsNamed(search: string): number[] {
  const words = search.toUpperCase();
  const all = getDb().select({ id: categories.id, name: categories.name, parentId: categories.parentId }).from(categories).all();
  const named = new Set(all.filter((row) => row.name.toUpperCase().includes(words)).map((row) => row.id));
  return all.filter((row) => named.has(row.id) || (row.parentId !== null && named.has(row.parentId))).map((row) => row.id);
}

/**
 * "Which rows are in this category?" -- the same question foldRollup (src/lib/budgets.ts) and
 * categoryBreakdown's `parentId ?? categoryId` (src/lib/reports.ts) already answer for a
 * budget total and a report total. This is that answer for the Transactions list, for `ids`: the
 * Category filter asks with a category and its children (descendantCategoryIds above), or with the
 * category alone (see TransactionFilter.categoryExact's own doc comment), and the search box with
 * the categories it names (categoryIdsNamed). One clause, so the two cannot disagree.
 *
 * Split-aware, matching every other total in the app (EFFECTIVE_CATEGORY, src/lib/splits.ts):
 * a transaction with splits is tested on its PARTS' own categories, never on its own
 * (possibly stale, possibly absent) top-level categoryId, and a transaction with no splits
 * falls back to that column exactly as before -- so a $50 split to Health now shows up when
 * Transactions is filtered by Health, the same way it already counted toward the Health
 * budget.
 *
 * Built as two correlated EXISTS/NOT EXISTS checks, the same idiom REVIEW_WHERE (engine.ts)
 * already uses for the same reason: a LEFT JOIN onto transaction_splits would return one row
 * per split PART for a split transaction, which is right for an aggregate's GROUP BY
 * (categorySpend, categoryBreakdown) but wrong here -- listTransactions returns one row per
 * TRANSACTION, and a join would silently duplicate a split row's parent across the page and
 * inflate `total`/pageCount along with it.
 *
 * v1.63.0: under a person scope the split arm asks for a part in the category that is ALSO that
 * person's (effectivePersonIs inside the subquery reads the subquery's own part), so Sam's
 * Groceries does not list a charge whose Groceries part is Alex's just because Sam holds its Dining
 * part. The unsplit arm needs nothing: personRowClause already holds an unsplit row to its person.
 *
 * v2.1.0: a part that follows its transaction is in the transaction's category. A part on a loan with
 * no category of its own is in none.
 */
function categoryMatchClause(ids: number[], person: SplitPersonScope | null): SQL {
  const partPerson = person === null ? sql`` : sql` and ${effectivePersonIs(person)}`;
  const partIn = sql`(${inArray(transactionSplits.categoryId, ids)} or (${PART_FOLLOWS} and ${inArray(transactions.categoryId, ids)}))`;
  return sql`(
    exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id} and ${partIn}${partPerson})
    or (
      not exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id})
      and ${inArray(transactions.categoryId, ids)}
    )
  )`;
}

/** Every bank text of one store. The key is worked out from the text and the renames, so SQL cannot ask for it. */
function merchantsOfStore(key: string): string[] {
  const ctx = buildContext();
  return getDb()
    .selectDistinct({ merchant: transactions.normalizedMerchant })
    .from(transactions)
    .all()
    .map((row) => row.merchant)
    .filter((merchant) => merchant !== '' && storeKey(merchant, ctx) === key);
}

function buildWhere(filter: TransactionFilter, viewer: Viewer): SQL | undefined {
  const clauses: SQL[] = [];
  if (typeof filter.accountId === 'number') clauses.push(eq(transactions.accountId, filter.accountId));

  // v1.63.0 (plan 2026-11-12, S3): a row is in a person's scope when it is theirs and not wholly
  // given away, or a part of it is theirs (personRowClause). The person filter comes first, then
  // ruling R2's own scope for a self viewer.
  const persons = rowPersons(filter, viewer);

  // A row filed by its parts is not uncategorized (UNCATEGORIZED_WHERE).
  if (filter.categoryId === 'uncategorized') clauses.push(UNCATEGORIZED_WHERE);
  else if (typeof filter.categoryId === 'number')
    clauses.push(categoryMatchClause(filter.categoryExact === true ? [filter.categoryId] : descendantCategoryIds(filter.categoryId), persons[0] ?? null));

  // v1.13.0 ruling R2. The viewer's own scope is appended AFTER the caller's own person clause,
  // never instead of it: a self viewer who asks for somebody else must get zero rows, not a filter
  // silently rewritten to themselves. A rewrite would show them their own spending under another
  // person's name, which is a worse answer than an empty page. v1.63.0: two row clauses no longer
  // contradict each other on a charge the two people share, so that case is refused outright.
  for (const person of persons) clauses.push(personRowClause(person));
  // v2.1.0. A person whose only part is a loan's, or is filed on its own, has none of the money asked for here.
  const asksUncategorized = filter.categoryId === 'uncategorized' || filter.uncategorizedOnly === true;
  const money = asksUncategorized ? 'own' : moneyMeant(filter);
  if (money !== 'all') for (const person of persons) clauses.push(holdsMoneyClause(person, money));
  if (persons.length > 1) clauses.push(sql`0 = 1`);

  if (filter.from) clauses.push(gte(transactions.date, filter.from));
  if (filter.to) clauses.push(lte(transactions.date, filter.to));

  if (filter.search && filter.search.trim().length > 0) {
    const trimmedSearch = filter.search.trim();
    const needle = `%${escapeLikeNeedle(trimmedSearch.toUpperCase())}%`;
    /**
     * F-07 (v1.31.0, the question asked: "Where is that $47.13 charge the bank called about?"). The
     * bank gives a person an amount, not a name, and the search box only ever matched text -- so
     * one more OR arm, added only when the trimmed query itself parses as money.
     *
     * `parseAmountToCents` (src/lib/money.ts) is reused rather than re-derived: it is already the
     * app's one reader of "money a person typed" (the split editor's own amount fields), so a typed
     * "$47.13", "47.13" or "(47.13)" all resolve to the same 4713 this reaches for. `abs()` on the
     * column, not a signed match, because a person calling about a charge does not know or care
     * whether the ledger stores it negative -- the bank told them a magnitude, and $47.13 flags both
     * a $47.13 purchase and, on the rare chance one exists, a $47.13 refund.
     *
     * Rejected: a SEPARATE amount field/URL parameter alongside `q`. The controller notes are
     * explicit that this needs no new control -- sort-by-amount (v1.26.0) already exists for
     * someone scanning by eye, and a second box would just be a second place to type the same
     * number the search box already accepts every other kind of query in. `parseAmountToCents`
     * returning null for plain text (e.g. "COSTCO") is exactly what keeps this arm silent for
     * every search that was never about an amount, with no extra state to keep in sync.
     */
    const amountCents = parseAmountToCents(trimmedSearch);
    // v1.63.0 fix round: under a person scope the amount searched is the share the row shows
    // (rowAmountSql), so "30.00" finds Sam's $30 part of a $300 charge and "300" does not.
    const shownAmount = rowAmountSql(filter, viewer);
    // v1.64.1: a self viewer searches the display name and the note only where the list shows them
    // -- the name through the shared description fragment, the note on their own rows -- so a row
    // they reach only through a part is found by its bank text and amount alone.
    const own = ownerScope(viewer);
    const named = filter.searchStoresOnly === true ? [] : categoryIdsNamed(trimmedSearch);
    const clause = or(
      sql`upper(${transactions.rawDescription}) like ${needle} escape ${LIKE_ESCAPE}`,
      sql`upper(${transactions.normalizedMerchant}) like ${needle} escape ${LIKE_ESCAPE}`,
      // Search what the user can actually see, too (spec v1.4 display names).
      sql`upper(coalesce(${displayDescriptionFor(own)}, '')) like ${needle} escape ${LIKE_ESCAPE}`,
      // v1.13.0 ruling R13. The merchant half of that ruling needed no edit -- normalizedMerchant is
      // already in this OR, one line above, and a second clause over the same column would be a
      // duplicate rather than a fix. No FTS5 index: ruling R13 says LIKE, and the warranty side's
      // index exists because it also covers OCR'd receipt text, which has no analogue here.
      own === null
        ? sql`upper(coalesce(${transactions.notes}, '')) like ${needle} escape ${LIKE_ESCAPE}`
        : sql`(${transactions.attributedUserId} = ${own} and upper(coalesce(${transactions.notes}, '')) like ${needle} escape ${LIKE_ESCAPE})`,
      // or() drops `undefined` arms silently (drizzle-orm), so a non-money query adds nothing here.
      amountCents === null ? undefined : sql`abs(${shownAmount}) = ${amountCents}`,
      // v2.1.0: by category, for the same person the Category filter would ask about.
      named.length === 0 ? undefined : categoryMatchClause(named, persons[0] ?? null),
    );
    if (clause) clauses.push(clause);
  }

  if (filter.uncategorizedOnly) clauses.push(UNCATEGORIZED_WHERE);
  if (filter.spendingOnly) clauses.push(...SPENDING_OUT_WHERE);
  if (filter.spendRowsOnly) clauses.push(...SPEND_ROW_WHERE);
  if (typeof filter.id === 'number') clauses.push(eq(transactions.id, filter.id));
  // v1.24.0 Lane A item 2: see TransactionFilter.transferView's own doc comment for why 'only'
  // exists at all -- it is the recovery path for a transfer REVIEW_WHERE (below) can never show.
  if (filter.transferView === 'none') clauses.push(eq(transactions.isTransfer, false));
  else if (filter.transferView === 'only') clauses.push(eq(transactions.isTransfer, true));
  // Ruling R1: the queue definition lives in engine.ts and is imported, never restated. and()'s
  // return type is `SQL | undefined` regardless of argument count -- REVIEW_WHERE is built from
  // three fixed clauses and is never actually undefined at runtime, but the guard keeps this
  // array's element type honest.
  if (filter.reviewOnly && REVIEW_WHERE) {
    clauses.push(REVIEW_WHERE);
    // v1.25.0 Lane R item R1: NARROWS REVIEW_WHERE (this file's own `and(...)` below combines
    // every pushed clause), never stands in for it -- a `?queue=` value only ever adds a clause
    // on top of the queue REVIEW_WHERE already defines, so a row REVIEW_WHERE excludes (a
    // transfer, a row filed by its parts, a loan-linked row) stays excluded no matter which chip is active.
    // Same `and()`-returns-`SQL | undefined` guard as REVIEW_WHERE above: REVIEW_SUGGESTED_WHERE
    // is built from two fixed clauses and is never actually undefined at runtime either.
    if (filter.reviewQueue === 'suggested' && REVIEW_SUGGESTED_WHERE) clauses.push(REVIEW_SUGGESTED_WHERE);
    else if (filter.reviewQueue === 'uncategorized') clauses.push(REVIEW_UNCATEGORIZED_WHERE);
  }

  // v1.26.0 Lane 2 item 2. Both plain equality on an indexed transactions column, both pushed onto
  // the same array every other filter uses -- so they compose with the rest (and with each other:
  // `{ source: 'rule', importId: 7 }` is the audit view's whole query) rather than being a second
  // entry point with its own rules. See their own doc comments on TransactionFilter above for why
  // import_id and not transaction_imports.
  // A row filed by its parts was sorted by hand whatever its own column says: splitting leaves the column alone.
  if (filter.source !== undefined) {
    const fromColumn = eq(transactions.categorizationSource, filter.source);
    clauses.push(filter.source === 'manual' ? sql`(${fromColumn} or not ${OWN_CATEGORY_COUNTS})` : sql`(${fromColumn} and ${OWN_CATEGORY_COUNTS})`);
  }
  if (typeof filter.importId === 'number') clauses.push(eq(transactions.importId, filter.importId));
  // v1.62.0: a string, `''` included -- the no-merchant-name group is a real group.
  if (typeof filter.merchantExact === 'string') clauses.push(eq(transactions.normalizedMerchant, filter.merchantExact));

  if (typeof filter.store === 'string') clauses.push(inArray(transactions.normalizedMerchant, merchantsOfStore(filter.store)));
  if (filter.moneyInOnly) clauses.push(eq(transactions.isTransfer, false), sql`${transactions.amountCents} > 0`);

  if (clauses.length === 0) return undefined;
  return and(...clauses);
}

/**
 * v1.26.0 Lane 2 item 1. The ORDER BY for listTransactions, in one place so the default and the
 * three chosen sorts cannot drift apart.
 *
 * `filter.sort === undefined` returns EXACTLY what this function's caller did before this release:
 * `desc(date), desc(id)`, or `asc(date), asc(id)` while reviewOnly is set. Ruling R1's oldest-first
 * queue order is a property of the queue, not a sort the reader picked, so it stays the default for
 * that filter and is overridable by an explicit `sort` like any other default.
 *
 * EVERY branch ends in `id`, and that is not decoration. Without a unique final key, SQLite is free
 * to return rows with equal sort keys in any order it likes, and it does not have to pick the same
 * order twice -- so two rows on the same date (extremely common: one statement, one day) or with the
 * same amount (a $4.50 coffee twice) can swap places between the query for page 1 and the query for
 * page 2, which means LIMIT/OFFSET can show one of them on both pages and the other on neither. The
 * household would see a duplicated row and a silently missing row, on a page whose `total` says
 * neither happened. `id` is the primary key, so appending it makes the full ordering a total order
 * and pagination reproducible. Same reason the pre-existing default already carried it.
 *
 * The tiebreaker follows the requested direction rather than being pinned ascending, matching the
 * existing default's own desc/desc and asc/asc pairs: determinism is what pagination needs, and
 * either choice is deterministic.
 */
function orderByFor(filter: TransactionFilter, amount: SQL, own: number | null): SQL[] {
  if (filter.sort === undefined) {
    return filter.reviewOnly
      ? [asc(transactions.date), asc(transactions.id)]
      : [desc(transactions.date), desc(transactions.id)];
  }
  const dir = filter.direction === 'asc' ? asc : desc;
  switch (filter.sort) {
    case 'amount':
      // v1.63.0 fix round: the amount the row shows (rowAmountSql), so under a person scope the list
      // is ordered by the shares on screen, not by charges the reader never sees whole.
      return [dir(amount), dir(transactions.id)];
    case 'category':
      // Uncategorized last in BOTH directions (see TransactionFilter.direction). A leading
      // always-ascending 0/1 rank does that in one expression: named rows rank 0 and sort among
      // themselves by name in the asked-for direction, and the nameless ones all rank 1 and land
      // after them whichever way `dir` points. `categories.name` is the column baseQuery already
      // left-joins for the row's own categoryName -- no second join, no correlated lookup.
      return [sql`case when ${categories.name} is null then 1 else 0 end`, dir(categories.name), dir(transactions.id)];
    case 'date':
      return [dir(transactions.date), dir(transactions.id)];
    case 'store':
      // The name the row shows. Newest first within one store, whichever way the names run.
      return [
        dir(sql`upper(coalesce(nullif(${displayDescriptionFor(own)}, ''), nullif(${transactions.normalizedMerchant}, ''), ${transactions.rawDescription}))`),
        desc(transactions.date),
        desc(transactions.id),
      ];
    case 'account':
      return [dir(sql`upper(${accountNameFor(own)})`), desc(transactions.date), desc(transactions.id)];
  }
}

/**
 * v1.13.0 ruling R2: `viewer` is REQUIRED, not optional. An optional parameter lets a forgotten call
 * site compile into a silent leak; a required one makes the compiler name every page that has to
 * decide what it is showing and to whom.
 */
export function listTransactions(filter: TransactionFilter, viewer: Viewer): TransactionPage {
  const pageSize = Math.min(200, Math.max(1, filter.pageSize && filter.pageSize > 0 ? filter.pageSize : 50));
  const page = Math.max(1, filter.page ?? 1);
  const where = buildWhere(filter, viewer);
  // v1.63.0: under a person scope each row is read at that person's share, and the footer sums the
  // same expression, so it adds up exactly what the rows show.
  const person = sharePerson(filter, viewer);
  const amount = rowAmountSql(filter, viewer);

  // F-02 (v1.31.0): the count and the two filtered sums ride the SAME query as `where` -- one more
  // pass over an already-scanned set of rows, not a second query, and (the point of doing it here
  // rather than in a caller) the identical `where` the row page below runs, so the footer can never
  // sum a wider or narrower set than the rows it sits under.
  const totalRow = getDb()
    .select({
      c: sql<number>`count(*)`,
      outCents: sql<number>`coalesce(sum(case when ${amount} < 0 then ${amount} else 0 end), 0)`,
      inCents: sql<number>`coalesce(sum(case when ${amount} > 0 then ${amount} else 0 end), 0)`,
      spentCents: sql<number>`coalesce(sum(case when ${amount} < 0 and ${transactions.isTransfer} = 0 then ${amount} else 0 end), 0)`,
      receivedCents: sql<number>`coalesce(sum(case when ${amount} > 0 and ${transactions.isTransfer} = 0 then ${amount} else 0 end), 0)`,
    })
    .from(transactions)
    .where(where)
    .get();
  const total = totalRow?.c ?? 0;
  const { outCents, inCents, spentCents, receivedCents } = totalRow ?? { outCents: 0, inCents: 0, spentCents: 0, receivedCents: 0 };

  const query = baseQuery(selectionFor(person, ownerScope(viewer), moneyMeant(filter)));
  // v1.26.0 Lane 2 item 1: the order moved into orderByFor (above), which returns the identical
  // default -- ruling R1's oldest-first while working the queue, newest-first otherwise -- when no
  // `sort` is asked for. See that function for why every ordering ends in `id`.
  const rows = (where ? query.where(where) : query)
    .orderBy(...orderByFor(filter, amount, ownerScope(viewer)))
    .limit(pageSize)
    .offset((page - 1) * pageSize)
    .all();

  return { rows, total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)), outCents, inCents, spentCents, receivedCents };
}

/**
 * v1.62.0 (plan item 3). Every non-transfer row of one merchant: the set applyCategoryToMatching
 * (src/lib/categorize/engine.ts) can write, so the undo snapshot taken before "Apply to all N"
 * covers every row that action may move. A superset is harmless -- recordBulkUndo keeps only the
 * rows that changed. Not a read-model (ids only, no money, no names); its one caller,
 * applyToAllMatchingAction, is household-only.
 */
export function merchantRowIds(normalizedMerchant: string): number[] {
  return getDb()
    .select({ id: transactions.id })
    .from(transactions)
    .where(and(eq(transactions.normalizedMerchant, normalizedMerchant), eq(transactions.isTransfer, false)))
    .all()
    .map((row) => row.id);
}

/**
 * null for a row outside the viewer's scope -- deliberately the same answer as "no such row", and
 * deliberately not a throw. The warranty detail page looks a linked transaction up by id
 * (src/app/(app)/warranties/[id]/page.tsx), and it already renders "no link" for a transaction that
 * no longer exists; a foreign transaction takes the same path with no extra branch, and the caller
 * cannot tell the two apart, which is the point.
 *
 * THIS IS THE MAY-ACT GATE, and v1.63.0 keeps it on the transaction's own person on purpose. The
 * single-row actions (category, note, rename, split, loan and bill links in
 * src/app/(app)/transactions/actions.ts) and src/lib/loans.ts's visibleToViewer refuse a self viewer
 * exactly when this returns null, and the transaction's own person still decides who may act on it
 * (plan 2026-11-12, A4: transactionOwners is unchanged). Reaching a row through a part set to the
 * viewer would let them rename, annotate or link somebody else's charge. What a self viewer may
 * READ of such a row is listTransactions' answer.
 *
 * v1.63.0 fix round: `amountCents` is the WHOLE charge, for every viewer. This is a server-side
 * read, and its callers need the charge itself: a loan opened from the row is seeded from it and
 * assignTransactionToLoan applies the whole of it, the over-link warning compares the links with
 * it, and a warranty's price is what the purchase cost. Reading it at a self viewer's share opened a
 * loan from a half-shared -$500 payment at $0. Anything shown in a list reads
 * listTransactions instead.
 */
export function getTransaction(id: number, viewer: Viewer): TransactionRow | null {
  const scope = ownerScope(viewer);
  const where = scope === null ? eq(transactions.id, id) : and(eq(transactions.id, id), eq(transactions.attributedUserId, scope));
  return baseQuery(selectionFor(null, scope)).where(where).get() ?? null;
}

/**
 * Owner ids for a set of transaction ids, in ONE query.
 *
 * v1.13.1 (item BL, ruling P14). This is NOT a read-model and deliberately returns no money, no
 * description and no merchant -- it is the narrow half of an ownership pre-check that used to
 * run getTransaction (three joins and the full SELECTION) once per selected id on every bulk
 * action, for a check that needs one column.
 *
 * An id with no row is ABSENT from the map rather than present with a null owner, because the
 * caller has to keep telling those two apart: "no such row" and "not yours" are the same
 * refusal (see getTransaction's own comment) and a household viewer POSTing a bogus id is
 * refused today and must stay refused.
 */
export function transactionOwners(ids: number[]): Map<number, number | null> {
  if (ids.length === 0) return new Map();
  const rows = getDb()
    .select({ id: transactions.id, attributedUserId: transactions.attributedUserId })
    .from(transactions)
    .where(inArray(transactions.id, ids))
    .all();
  return new Map(rows.map((row) => [row.id, row.attributedUserId]));
}

/**
 * The distinct merchants of `ids`, for the recurring marks (spec 2026-10-05 §2.2). Spec 2026-10-06
 * §2.5: transfer rows are left out -- a transfer is never a charge, so "Marked N merchants" counts
 * only merchants a mark can mean anything for. Callers have already passed `ids` through
 * allTransactionsVisible.
 */
export function merchantsOfTransactions(ids: number[]): string[] {
  if (ids.length === 0) return [];
  return getDb()
    .selectDistinct({ merchant: transactions.normalizedMerchant })
    .from(transactions)
    .where(and(inArray(transactions.id, ids), eq(transactions.isTransfer, false)))
    .orderBy(asc(transactions.normalizedMerchant))
    .all()
    .map((row) => row.merchant);
}

/**
 * A store nobody has decided anything about files its next purchase like the one typed in, as
 * Review's "File as" does, in a change of its own that can be undone. A store that has a memory
 * keeps it, whoever typed and whoever decided: a rule on or off, a broad one, or asking.
 */
function teachNewStore(input: { rowId: number; categoryId: number; userId: number }): void {
  const row = getDb()
    .select({ merchant: transactions.normalizedMerchant, isTransfer: transactions.isTransfer })
    .from(transactions)
    .where(eq(transactions.id, input.rowId))
    .get();
  const viewer = viewerFor(input.userId);
  if (row === undefined || row.isTransfer || row.merchant === '' || viewer === null) return;
  const ctx = buildContext();
  const memory = storeMemory([row.merchant], ctx).get(row.merchant);
  if (memory?.nextTime.mode !== 'unset' || rulesOfStore(memory.key, ctx).length > 0) return;
  // Its refusals (a self-only member, an archived category) mean the store learns nothing.
  setNextTime({
    viewer,
    normalizedMerchant: row.merchant,
    nextTime: { mode: 'file', categoryId: input.categoryId },
    at: new Date(),
  });
}

export function createManualTransaction(input: {
  accountId: number;
  date: string;
  description: string;
  amountCents: number;
  categoryId: number | null;
  attributedUserId: number | null;
  notes?: string | null;
  userId: number;
  /** The ACTOR's role. Required, so a forgotten call site fails to compile. */
  actorRole: 'admin' | 'member';
}): number {
  const parsed = manualTransactionSchema.parse({
    accountId: input.accountId,
    date: input.date,
    description: input.description,
    amountCents: input.amountCents,
    categoryId: input.categoryId,
    attributedUserId: input.attributedUserId,
    notes: input.notes ?? null,
  });

  const account = getAccount(parsed.accountId);
  if (!account) throw new Error(`No account ${parsed.accountId}`);
  const timestamp = nowIso();
  const db = getDb();

  // One transaction, so a row never stays behind without its category.
  return db.transaction(() => {
    const row = db
      .insert(transactions)
      .values({
        accountId: parsed.accountId,
        importId: null,
        attributedUserId: parsed.attributedUserId ?? account.ownerUserId ?? null,
        date: parsed.date,
        rawDescription: parsed.description,
        normalizedMerchant: normalizeMerchant(parsed.description),
        amountCents: parsed.amountCents,
        categoryId: null,
        categorizationSource: 'none',
        confidence: null,
        isTransfer: false,
        notes: parsed.notes ?? null,
        // Manual entries are exempt from dedup: two identical $5 coffees are legitimate.
        dedupHash: null,
        hashVersion: 1,
        createdBy: input.userId,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .returning({ id: transactions.id })
      .get();

    // The engine runs on manual entries too, always. A hand-typed "TD VISA PAYMENT" is
    // just as much a transfer as an imported one, and rename rules should apply to the
    // display name either way. Previously a manual entry that arrived WITH a category
    // skipped the engine entirely, so it could never be flagged as a transfer.
    //
    // Order matters: runEngine's eligibility filter only touches rows that are
    // uncategorized or Bayes-guessed, so it has to see this row before confirmCategory
    // stamps source='manual' on it. confirmCategory then overwrites whatever the engine
    // guessed with the user's explicit choice, and never touches is_transfer or the
    // display columns, so the manual category survives and the transfer flag sticks.
    runEngine([row.id]);
    if (parsed.categoryId !== null) {
      // One purchase, not a statement about its store: what the store does is teachNewStore's.
      const result = confirmCategory({
        transactionId: row.id,
        categoryId: parsed.categoryId,
        userId: input.userId,
        createRule: false,
        actorRole: input.actorRole,
      });
      // Unreachable for a row this function just inserted, which has no splits and writes no rule.
      if (!result.ok) throw new Error('Could not set the category.');
      teachNewStore({ rowId: row.id, categoryId: parsed.categoryId, userId: input.userId });
    }
    // MUST-13.7: a hand-typed loan payment is a loan payment. Runs after confirmCategory so
    // the row is in its final state, and is cheap when no loan rules exist.
    applyPaymentMatchers([row.id]);
    return row.id;
  });
}

/** Attribution edits never touch created_by (who entered it). Only who spent it. */
export function bulkSetAttribution(ids: number[], attributedUserId: number | null, at?: Date): number {
  if (ids.length === 0) return 0;
  const result = getDb()
    .update(transactions)
    .set({ attributedUserId, updatedAt: nowIso(at) })
    .where(inArray(transactions.id, ids))
    .run();
  return Number(result.changes ?? 0);
}

/**
 * v1.25.0 Lane R item R3. Bulk note: sets the same note on every selected row. Like
 * bulkSetAttribution just above (and for the same reason -- see that function's own doc
 * comment), this is NOT subject to the split guard confirmCategory/setTransferFlag enforce: a
 * note is metadata ABOUT the transaction record, never a claim about which category the money
 * belongs to or whether it is a transfer, so it carries none of the risk that guard exists to
 * prevent (poisoning the categorizer, or erasing a split's own per-part categorization). The
 * per-row "Note…" kebab item (transactions-client.tsx) already writes a split row's note today
 * with no guard of its own -- this is that same behaviour, applied to N rows in one call rather
 * than a new restriction invented for the bulk path. Every selected id is written, hence the
 * plain `number` return, the same shape bulkSetAttribution uses above.
 */
export function bulkSetNotes(ids: number[], notes: string | null, at?: Date): number {
  if (ids.length === 0) return 0;
  const result = getDb()
    .update(transactions)
    .set({ notes, updatedAt: nowIso(at) })
    .where(inArray(transactions.id, ids))
    .run();
  return Number(result.changes ?? 0);
}

export interface BulkLoanResult {
  changed: number;
  skipped: number;
}

/**
 * v1.25.0 Lane R item R3. Bulk assign-to-loan: links every selected transaction to one loan by
 * calling assignTransactionToLoan (src/lib/loans.ts) once per id -- the SAME single-transaction
 * entry point the per-row "Assign to loan…" editor already posts to
 * (assignToLoanAction/assignLoan, src/app/(app)/transactions/actions.ts +
 * transactions-client.tsx). MUST-13.2, MUST-13.16 and rulings P4/B10 (tests/ops/
 * loan-invariants.test.ts) all live inside that one function; calling it per row gets every one
 * of them for free rather than re-deriving any of them here, and src/lib/loans.ts is a
 * concurrent lane's file this task does not edit.
 *
 * NOT subject to the split guard the category and transfer writers honour.
 * assignTransactionToLoan writes to loan_payments only -- never to category_id or is_transfer,
 * MUST-13.2's own boundary ("a loan payment stays in its spending category") -- and the existing
 * per-row control already offers "Assign to loan…" on a split transaction with no guard at all
 * (rowMenu in transactions-client.tsx gates Split…/Create warranty/Mark-transfer-adjacent items
 * on `row.isTransfer`, never on whether the row has splits, and "Assign to loan…" isn't gated at
 * all). Skipping a split row here would be a NEW restriction this codebase has never actually
 * asked for, not a consistency fix -- see this task's own report for the fuller justification.
 *
 * `skipped` counts a genuine no-op instead: a row already linked to THIS loan
 * (assignTransactionToLoan's own `{ linked: false }`, backed by loan_payments' unique index on
 * (txn_id, item_id)) or a row assignTransactionToLoan refuses outright (a zero-amount
 * transaction, a row that already pays a bill installment, MUST-13.16) -- both caught here and
 * counted rather than left to throw and abort every id after them, so one row's refusal never
 * silently drops the rest of a bulk selection's own changes. Deliberately NOT one
 * `db.transaction()`: assignTransactionToLoan already
 * wraps EACH row's own read-balance/link/describe sequence in its own transaction (ruling A4's
 * "one db transaction" is per assign, not per batch), and unlike an owned-rule refusal (which
 * must roll back the WHOLE selection, ruling R4 fix round 2) a per-row loan refusal has nothing
 * to roll back for any OTHER row -- each id's link is independent of every other id's, the same
 * reasoning acceptAllGuessesAction (src/app/(app)/transactions/actions.ts) already gives for not
 * wrapping its own per-id loop in one transaction.
 */
export function bulkAssignToLoan(ids: number[], itemId: number, viewer: Viewer, at?: Date): BulkLoanResult {
  let changed = 0;
  let skipped = 0;
  for (const id of ids) {
    try {
      // D3: the viewer travels with each link. The action checks the ids too, but the loan itself
      // is only checked here, and a per-row refusal counts as skipped like any other.
      const result = assignTransactionToLoan({ txnId: id, itemId, viewer, at });
      if (result.linked) changed += 1;
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }
  return { changed, skipped };
}

/** v1.61.0 item 2a: the refusal a self-scoped member gets for a row an import or the sync brought in. */
export const IMPORTED_ROW_SELF_ERROR = 'Ask an admin to delete a row from a bank statement.';

/**
 * v1.61.0 fix round. Which of these transactions deleteTransaction treats as imported, by its own
 * rule (an import_id, a transaction_imports association, or an origin other than `manual`), so
 * the row menu offers the imported confirm, and hides Delete from a self-scoped viewer, for exactly
 * the rows the server will treat that way. TransactionRow carries only import_id, which a row whose
 * import was undone under a second import no longer has.
 */
export function importedTransactionIds(ids: number[]): number[] {
  const unique = [...new Set(ids)];
  const result: number[] = [];
  const db = getDb();
  for (let offset = 0; offset < unique.length; offset += 400) {
    const chunk = unique.slice(offset, offset + 400);
    const rows = db
      .select({ id: transactions.id })
      .from(transactions)
      .where(
        and(
          inArray(transactions.id, chunk),
          or(
            isNotNull(transactions.importId),
            ne(transactions.origin, 'manual'),
            sql`exists (select 1 from ${transactionImports} where ${transactionImports.transactionId} = ${transactions.id})`,
          ),
        ),
      )
      .all();
    for (const row of rows) result.push(row.id);
  }
  return result;
}

/**
 * Delete one transaction: a row typed in by hand, or (v1.61.0) one row an import or the bank sync
 * brought in.
 *
 * WHY THIS EXISTS (reported 2026-09-13): a recorded payment could not be removed. Record payment on a bill writes a real transaction, and until this function there was
 * no delete path in the app at all -- undoImport was the only code that removed transaction rows,
 * and it only removes rows an import created. So a row typed in by hand, or written by Record
 * payment for a bill that was actually paid by a statement line, was permanent.
 *
 * IMPORTED ROWS (v1.61.0, owner decision 2). This used to refuse every imported row and point at
 * Undo import, which removes the whole statement. One wrong row can now go on its own:
 *   - who: an admin, the row's person, or anyone for a shared row (canActOnOwner). A self-scoped
 *     member deletes only rows they typed in themselves; an imported row is refused them, as
 *     import and undo already are. v1.64.1: the same canActOnOwner rule for a typed row, and a row
 *     linked to a loan the viewer cannot open is refused.
 *   - the tombstone: a dismissed `deleted` record in set_aside_rows, keyed exactly as the row was
 *     (provider id, else CSV hash). Every import path and the sync read that table after the
 *     exact-duplicate check, so importing the same statement again, or the sync's overlap, leaves
 *     the row out instead of bringing it back. A later import's preview lists it ticked, and one
 *     untick brings it back.
 *   - imports.rows_added stays as history; undo previews count live rows.
 * "Imported" is any of: an import_id, a transaction_imports association (a row can be associated
 * with several imports while carrying whichever import_id it was first given), or an origin other
 * than `manual`. The last catches a row whose import was since undone under a second import.
 *
 * D5. Every delete, typed or imported, first puts back to waiting the set-aside rows that were left
 * out as copies of this one (reopenSetAsideFor), so leaving out a copy can never end with neither
 * copy counted. Balance snapshots are left alone: the statement's balance for that day is still
 * the bank's figure.
 *
 * THE THREE REVERSALS ARE undoImport's, in its order and for its reasons (see commit.ts's own
 * comments): a cascade removes a loan_payments row but cannot put the loan's balance back; a SET
 * NULL clears bill_installments.paid_txn_id but leaves paid_at asserting a payment that no longer
 * exists; and neither of them untrains the classifier for a category somebody confirmed. Splits
 * need no line here -- transaction_splits cascades, and a split describes only its own parent.
 */
/**
 * v1.64.1. True when every loan this transaction is linked to resolves for the viewer through
 * getWarrantyItem -- every loan for a household viewer, their own for a self viewer.
 */
function loanLinksResolveFor(txnId: number, viewer: Viewer): boolean {
  const itemIds = getDb()
    .selectDistinct({ itemId: loanPayments.itemId })
    .from(loanPayments)
    .where(eq(loanPayments.txnId, txnId))
    .all()
    .map((row) => row.itemId);
  return itemIds.every((itemId) => getWarrantyItem(itemId, viewer) !== null);
}

export function deleteTransaction(input: {
  txnId: number;
  userId: number;
  viewer: Viewer;
  at?: Date;
}): { ok: true } | { error: string } {
  const db = getDb();
  const row = db
    .select({
      id: transactions.id,
      accountId: transactions.accountId,
      importId: transactions.importId,
      date: transactions.date,
      amountCents: transactions.amountCents,
      rawDescription: transactions.rawDescription,
      displayDescription: transactions.displayDescription,
      normalizedMerchant: transactions.normalizedMerchant,
      trainedCategoryId: transactions.trainedCategoryId,
      attributedUserId: transactions.attributedUserId,
      dedupHash: transactions.dedupHash,
      externalId: transactions.externalId,
      hashVersion: transactions.hashVersion,
      origin: transactions.origin,
    })
    .from(transactions)
    .where(eq(transactions.id, input.txnId))
    .get();
  if (row === undefined) return { error: 'That transaction no longer exists.' };

  // R2, the same rule every other write in this file follows: a self-scoped viewer acts on their
  // own records only. ownerScope returns null for a household viewer, which is what makes this a
  // no-op for an admin rather than a second branch. Asked first, so a self viewer learns nothing
  // about a row that is not theirs, not even that an import brought it in.
  const scope = ownerScope(input.viewer);
  if (scope !== null && row.attributedUserId !== scope) return { error: NOT_YOURS_ERROR };

  const associations = db
    .select({ importId: transactionImports.importId })
    .from(transactionImports)
    .where(eq(transactionImports.transactionId, input.txnId))
    .all();
  const imported = row.importId !== null || associations.length > 0 || row.origin !== 'manual';
  if (imported && scope !== null) return { error: IMPORTED_ROW_SELF_ERROR };
  // v1.64.1: who may delete is the same rule for a typed row as for an imported one -- an admin,
  // the row's person, or anyone for a shared row.
  if (!canActOnOwner(row.attributedUserId, input.viewer)) return { error: NOT_YOURS_ERROR };
  // v1.64.1: a delete reverses the row's loan links, so every loan it is linked to must be one the
  // viewer can open (getWarrantyItem's rule), or nothing changes.
  if (!loanLinksResolveFor(input.txnId, input.viewer)) return { error: NOT_YOURS_ERROR };

  const label = row.displayDescription ?? row.rawDescription;
  // The statement the row came from, for the tombstone and the audit line: its own import first,
  // else the first import it is associated with.
  const sourceImportId = row.importId ?? associations[0]?.importId ?? null;
  const sourceFilename =
    imported && sourceImportId !== null
      ? (db.select({ filename: imports.filename }).from(imports).where(eq(imports.id, sourceImportId)).get()?.filename ?? null)
      : null;
  const timestamp = nowIso(input.at);

  const touchedLoans: number[] = [];
  const result = db.transaction(() => {
    // D5, while candidate_txn_id still points here: the delete's ON DELETE SET NULL clears it next.
    reopenSetAsideFor([input.txnId]);
    // The tombstone. Keyed as commitImport keys the row; a row with neither key (none is written
    // that way today) has nothing an import could match it by, so it needs none.
    if (imported && ((row.externalId ?? '') !== '' || (row.dedupHash ?? '') !== '')) {
      recordSetAside({
        accountId: row.accountId,
        importId: sourceImportId,
        state: 'dismissed',
        reason: 'deleted',
        origin: row.origin !== 'manual' ? row.origin : row.externalId ? 'ofx' : 'csv',
        date: row.date,
        amountCents: row.amountCents,
        rawDescription: row.rawDescription,
        attributedUserId: row.attributedUserId,
        dedupHash: row.dedupHash,
        externalId: row.externalId,
        hashVersion: row.hashVersion,
        candidateTxnId: null,
        decidedBy: input.userId,
        at: input.at,
      });
    }
    /*
      What this purchase taught the guess goes with it, and only that. The row says what it was: a
      purchase from a store that asks taught nothing, and neither did being split into parts.
    */
    if (row.trainedCategoryId !== null) untrain(tokenize(row.normalizedMerchant), row.trainedCategoryId);
    touchedLoans.push(...reverseLoanLinksForTransactions([input.txnId]).itemIds);
    reverseInstallmentLinksForTransactions([input.txnId]);
    db.delete(transactions).where(eq(transactions.id, input.txnId)).run();
    appendAudit({
      userId: input.userId,
      action: 'delete_transaction',
      entity: 'transaction',
      entityId: input.txnId,
      // One short sentence, per audit.ts's own rule: what went, not a payload. An imported row
      // also names its statement: `MAPLE GROCER (from march.csv)`.
      detail: sourceFilename === null ? label.slice(0, 120) : `${label.slice(0, 120)} (from ${sourceFilename.slice(0, 80)})`,
      at: timestamp,
    });
    return { ok: true } as const;
  });

  // A8: after the commit, because the postings this delete invalidated describe a payment that is
  // only now actually gone -- and a posting failure must not take the delete down with it.
  catchUpLoans(touchedLoans, input.at ?? new Date());
  return result;
}
