import { describe, it, expect, afterEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { createSeededTestDb, categoryIdByName, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import type { Viewer } from '@/lib/auth/viewer';
import {
  bulkAssignToLoan,
  bulkSetAttribution,
  bulkSetNotes,
  createManualTransaction,
  displayNameOf,
  getTransaction,
  listTransactions,
  manualTransactionSchema,
  merchantRowIds,
  transactionOwners,
  type TransactionFilter,
} from '@/lib/transactions';
import { normalizeMerchant } from '@/lib/categorize/normalize';
import { listRules, setRuleDisabledFlag, upsertRuleFromCorrection } from '@/lib/categorize/rules';
import { setTransactionDisplayName, upsertRenameRule } from '@/lib/categorize/engine';
import { recentChanges, undoChange } from '@/lib/changes';
import { nowIso } from '@/lib/clock';
import { setTransactionSplits } from '@/lib/splits';
import { buildSplitPersonFixture } from '../helpers/split-person-fixture';
import { assignTransactionToLoan, loanLinksForTransactions } from '@/lib/loans';
import { createWarrantyItem } from '@/lib/warranty/items';
import { createItemType } from '@/lib/warranty/types';
import { HOUSEHOLD_VIEWER } from '@/lib/auth/viewer';

// v1.13.0 ruling R2: listTransactions/getTransaction now require a viewer. Every existing call in
// this file predates viewer scoping and expects the pre-v1.13.0, household-wide result set, so a
// household viewer here reproduces byte-identical behaviour to before.
const VIEWER: Viewer = { id: 1, role: 'admin', visibility: 'household' };

let current: TestDb | null = null;
afterEach(() => {
  current?.cleanup();
  current = null;
});

function setup() {
  current = createSeededTestDb();
  const alice = insertTestUser(current.db, { name: 'Alice', username: 'alice' });
  const bob = insertTestUser(current.db, { name: 'Bob', username: 'bob' });
  const joint = insertTestAccount(current.db, { name: 'Joint Chequing' });
  const aliceVisa = insertTestAccount(current.db, { name: 'Alice Visa', type: 'credit', ownerUserId: alice });

  // v1.26.0 Lane 2 item 2 added `importId` (defaulting to null, i.e. today's behaviour for every
  // pre-existing caller in this file) so the import filter and the grouped aggregate can be given
  // rows that belong to a real import batch.
  const add = (over: Partial<{ accountId: number; date: string; description: string; amountCents: number; categoryId: number | null; attributedUserId: number | null; source: string; isTransfer: boolean; importId: number | null }> = {}) => {
    const description = over.description ?? 'TIM HORTONS';
    const row = current!.db.get<{ id: number }>(sql`
      insert into transactions (account_id, import_id, date, raw_description, normalized_merchant, amount_cents, category_id, categorization_source, is_transfer, attributed_user_id, created_by, created_at, updated_at)
      values (${over.accountId ?? joint}, ${over.importId ?? null}, ${over.date ?? '2026-03-02'}, ${description}, ${normalizeMerchant(description)},
              ${over.amountCents ?? -1000}, ${over.categoryId ?? null}, ${over.source ?? 'none'},
              ${over.isTransfer ? 1 : 0}, ${over.attributedUserId ?? null}, ${alice}, ${nowIso()}, ${nowIso()})
      returning id`);
    return row.id;
  };
  return { db: current.db, sqlite: current.sqlite, alice, bob, joint, aliceVisa, add };
}

describe('listTransactions', () => {
  it('paginates newest first and reports the total', () => {
    const { add } = setup();
    for (let i = 1; i <= 12; i += 1) add({ date: `2026-03-${String(i).padStart(2, '0')}`, description: `SHOP ${i}` });
    const page = listTransactions({ pageSize: 5, page: 1 }, VIEWER);
    expect(page.total).toBe(12);
    expect(page.pageCount).toBe(3);
    expect(page.rows).toHaveLength(5);
    expect(page.rows[0].date).toBe('2026-03-12');
    expect(listTransactions({ pageSize: 5, page: 3 }, VIEWER).rows).toHaveLength(2);
  });

  /**
   * F-02 (v1.31.0, the question asked: "how much went on the Visa this month?"). outCents/inCents
   * sum the WHOLE filtered set -- every page, not just the rows a paginated call returns -- over
   * the identical `where` `total` already runs.
   */
  it('F-02: outCents/inCents sum the whole filtered set, not just the visible page', () => {
    const { add } = setup();
    add({ description: 'GROCERY', amountCents: -3000 });
    add({ description: 'COFFEE', amountCents: -700 });
    add({ description: 'REFUND', amountCents: 500 });
    add({ description: 'DEPOSIT', amountCents: 20000 });

    const page = listTransactions({ pageSize: 2, page: 1 }, VIEWER);
    expect(page.total).toBe(4);
    expect(page.rows).toHaveLength(2);
    expect(page.outCents).toBe(-3700);
    expect(page.inCents).toBe(20500);
  });

  it("F-02: outCents/inCents obey a self viewer's owner scope, exactly like total does", () => {
    const { alice, bob, add } = setup();
    add({ description: 'ALICE SHOP', amountCents: -1000, attributedUserId: alice });
    add({ description: 'BOB SHOP', amountCents: -5000, attributedUserId: bob });

    const selfViewer: Viewer = { id: alice, role: 'member', visibility: 'self' };
    const page = listTransactions({}, selfViewer);
    expect(page.total).toBe(1);
    expect(page.outCents).toBe(-1000);
    expect(page.inCents).toBe(0);
  });

  /**
   * F-02's whole reason for two figures instead of one net: a `transferView: 'all'` view of a
   * credit card counts the payment TO the card as money in. Netting it against the same period's
   * spending would make that payment vanish into a smaller "spent" figure instead of showing up
   * as the real money it is.
   */
  it('F-02: transfers=all counts a card payment as money in, never netted against spending', () => {
    const { add } = setup();
    add({ description: 'CARD PAYMENT', amountCents: 9000, isTransfer: true });
    add({ description: 'GROCERY', amountCents: -3000 });

    const page = listTransactions({ transferView: 'all' }, VIEWER);
    expect(page.outCents).toBe(-3000);
    expect(page.inCents).toBe(9000);
  });

  it('joins the account, category and attributed user names', () => {
    const { db, alice, joint, add } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const id = add({ categoryId: coffee, attributedUserId: alice, source: 'manual' });
    const row = listTransactions({}, VIEWER).rows.find((r) => r.id === id)!;
    expect(row).toMatchObject({
      accountId: joint,
      accountName: 'Joint Chequing',
      categoryId: coffee,
      categoryName: 'Coffee',
      attributedUserId: alice,
      attributedUserName: 'Alice',
      source: 'manual',
      normalizedMerchant: 'TIM HORTONS',
    });
  });

  it('filters by account, category, person, date range and text search', () => {
    const { db, alice, bob, joint, aliceVisa, add } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const groceries = categoryIdByName(db, 'Groceries');
    const a = add({ accountId: joint, categoryId: coffee, attributedUserId: alice, date: '2026-03-01', description: 'TIM HORTONS' });
    const b = add({ accountId: aliceVisa, categoryId: groceries, attributedUserId: bob, date: '2026-04-15', description: 'LOBLAWS #1042' });

    expect(listTransactions({ accountId: joint }, VIEWER).rows.map((r) => r.id)).toEqual([a]);
    expect(listTransactions({ categoryId: groceries }, VIEWER).rows.map((r) => r.id)).toEqual([b]);
    expect(listTransactions({ attributedUserId: alice }, VIEWER).rows.map((r) => r.id)).toEqual([a]);
    expect(listTransactions({ from: '2026-04-01' }, VIEWER).rows.map((r) => r.id)).toEqual([b]);
    expect(listTransactions({ to: '2026-03-31' }, VIEWER).rows.map((r) => r.id)).toEqual([a]);
    expect(listTransactions({ search: 'loblaws' }, VIEWER).rows.map((r) => r.id)).toEqual([b]);
    expect(listTransactions({ search: 'hortons' }, VIEWER).rows.map((r) => r.id)).toEqual([a]);
  });

  /**
   * v1.21.0 item 3 (a reported screen, chip row: the filter on the transactions page only
   * matched where the parent was assigned directly and ignored every child). A top-level chip's own
   * meaning is "this category and its children" -- the same rule foldRollup (budgets.ts) and
   * categoryBreakdown's parentId ?? categoryId (reports.ts) already use for the SAME category's
   * total, so the list a chip shows now agrees with the number that chip's own budget card
   * counts.
   */
  it('a parent category matches its own direct rows AND every child\'s -- what a chip means', () => {
    const { db, add } = setup();
    const food = categoryIdByName(db, 'Food');
    const groceries = categoryIdByName(db, 'Groceries');
    const health = categoryIdByName(db, 'Health');
    const direct = add({ categoryId: food, description: 'FARMERS MARKET' });
    const child = add({ categoryId: groceries, description: 'LOBLAWS' });
    const unrelated = add({ categoryId: health, description: 'PHARMACY' });

    expect(listTransactions({ categoryId: food }, VIEWER).rows.map((r) => r.id).sort()).toEqual([direct, child].sort());
    expect(unrelated).toBeGreaterThan(0);
  });

  /**
   * `exact: true` is the opposite, explicit mode -- what the Budgets "Not in a sub-category"
   * row's own drill-down wants (categoryTransactions in src/lib/budgets.ts already filters this
   * way for that surface; this is the same answer for Transactions' `?category=<id>&exact=1`).
   */
  it('categoryExact restricts the match to that category alone, no children', () => {
    const { db, add } = setup();
    const food = categoryIdByName(db, 'Food');
    const groceries = categoryIdByName(db, 'Groceries');
    const direct = add({ categoryId: food, description: 'FARMERS MARKET' });
    const child = add({ categoryId: groceries, description: 'LOBLAWS' });

    expect(listTransactions({ categoryId: food, categoryExact: true }, VIEWER).rows.map((r) => r.id)).toEqual([direct]);
    expect(child).toBeGreaterThan(0);
  });

  /** Spec 2026-10-21 (fix from Budgets) §2.6, Review Focus 3: the rows categoryTransactions sums. */
  it('spendRowsOnly keeps a categorized refund and drops a transfer and a loan principal row', () => {
    const { db, alice, add } = setup();
    const food = categoryIdByName(db, 'Food');
    const spend = add({ categoryId: food, amountCents: -4217, description: 'MAPLE GROCER' });
    const refund = add({ categoryId: food, amountCents: 1000, description: 'MAPLE GROCER REFUND' });
    add({ categoryId: food, amountCents: -900, description: 'E-TRANSFER ***AB1', isTransfer: true });
    const lentId = db.get<{ id: number }>(sql`
      insert into warranty_item_types (name, is_subscription, kind, created_at)
      values ('Loan type T6', 0, 'loan', ${nowIso()}) returning id`).id;
    const loan = db.get<{ id: number }>(sql`
      insert into warranty_items
        (name, purchase_date, is_lifetime, owner_user_id, type_id, loan_direction, current_balance_cents, balance_updated_at, created_at, updated_at)
      values ('Test loan', '2026-01-01', 0, ${alice}, ${lentId}, 'lent', 5000000, ${nowIso()}, ${nowIso()}, ${nowIso()})
      returning id`).id;
    const loanRow = add({ categoryId: food, amountCents: -5000, description: 'GIFTS R US 12' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: loanRow, itemId: loan });

    const ids = (f: TransactionFilter) => listTransactions({ categoryId: food, categoryExact: true, page: 1, pageSize: 50, ...f }, HOUSEHOLD_VIEWER).rows.map((r) => r.id).sort();
    expect(ids({ spendRowsOnly: true })).toEqual([spend, refund].sort());
    expect(ids({})).toHaveLength(4);
  });

  it('id narrows the list to one row, whatever else matches', () => {
    const { db, add } = setup();
    const food = categoryIdByName(db, 'Food');
    add({ categoryId: food, description: 'MAPLE GROCER' });
    const second = add({ categoryId: food, description: 'GIFTS R US 12' });
    const page = listTransactions({ categoryId: food, id: second, page: 1, pageSize: 50 }, HOUSEHOLD_VIEWER);
    expect(page.rows.map((r) => r.id)).toEqual([second]);
    expect(page.total).toBe(1);
  });

  /**
   * Second defect found alongside the first: this filter used to read transactions.categoryId
   * while every TOTAL in the app reads EFFECTIVE_CATEGORY (split-aware, src/lib/splits.ts) --
   * so a $60 split to Groceries counted toward the Groceries budget but never appeared here.
   * The transaction's own (now stale) top-level categoryId is Coffee; only its PARTS decide
   * which category filter finds it once it has been split.
   */
  it('is split-aware: a split part is found by its OWN category, not the parent transaction\'s', () => {
    const { db, alice, add } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const groceries = categoryIdByName(db, 'Groceries');
    const restaurants = categoryIdByName(db, 'Restaurants');
    const id = add({ categoryId: coffee, amountCents: -10000, description: 'MIXED RECEIPT' });
    setTransactionSplits({
      txnId: id,
      parts: [
        { categoryId: groceries, amountCents: -6000 },
        { categoryId: restaurants, amountCents: -4000 },
      ],
      userId: alice,
    });

    expect(listTransactions({ categoryId: groceries }, VIEWER).rows.map((r) => r.id)).toEqual([id]);
    expect(listTransactions({ categoryId: restaurants }, VIEWER).rows.map((r) => r.id)).toEqual([id]);
    // The parent's own stale categoryId (Coffee) no longer decides anything once it is split.
    expect(listTransactions({ categoryId: coffee }, VIEWER).rows.map((r) => r.id)).toEqual([]);
  });

  it('treats % and _ in the search box as literal characters, not LIKE wildcards', () => {
    const { add } = setup();
    const literal = add({ description: 'CASHBACK 50% BONUS' });
    const decoy = add({ description: 'CASHBACK 5000 BONUS' });
    const underscore = add({ description: 'FEE_WAIVED' });
    const underscoreDecoy = add({ description: 'FEEXWAIVED' });

    // "50%" used to mean "50 followed by anything", which swept up the 5000 row.
    expect(listTransactions({ search: '50%' }, VIEWER).rows.map((r) => r.id)).toEqual([literal]);
    expect(listTransactions({ search: '50% ' }, VIEWER).rows.map((r) => r.id)).toEqual([literal]);
    // "_" used to match any single character, so FEEXWAIVED matched too.
    expect(listTransactions({ search: 'FEE_' }, VIEWER).rows.map((r) => r.id)).toEqual([underscore]);
    expect(listTransactions({ search: 'FEE' }, VIEWER).rows.map((r) => r.id).sort()).toEqual([underscore, underscoreDecoy].sort());
    expect(decoy).toBeGreaterThan(0);
  });

  it('treats a literal backslash in the search box as a backslash', () => {
    const { add } = setup();
    const withSlash = add({ description: 'A\\B STORE' });
    add({ description: 'AB STORE' });
    // The escape character itself has to be escaped, or "A\" would consume the next char.
    expect(listTransactions({ search: 'A\\B' }, VIEWER).rows.map((r) => r.id)).toEqual([withSlash]);
  });

  /**
   * F-07 (v1.31.0, the question asked: "Where is that $47.13 charge the bank called about?"). No
   * new control, no new URL param -- the search box itself learns to recognise money, matching by
   * MAGNITUDE (abs(amount_cents)) so a person who only knows what the bank told them finds the
   * charge whichever sign it happens to be stored as.
   */
  it('F-07: a search that parses as money also matches rows by amount, magnitude only', () => {
    const { add } = setup();
    const spend = add({ description: 'UNKNOWN MERCHANT', amountCents: -4713 });
    const refund = add({ description: 'ANOTHER MERCHANT', amountCents: 4713 });
    add({ description: 'DECOY', amountCents: -1000 });

    expect(listTransactions({ search: '$47.13' }, VIEWER).rows.map((r) => r.id).sort()).toEqual([spend, refund].sort());
    expect(listTransactions({ search: '47.13' }, VIEWER).rows.map((r) => r.id).sort()).toEqual([spend, refund].sort());
  });

  it('F-07: text that does not parse as money adds no amount match, and still finds by name', () => {
    const { add } = setup();
    const costco = add({ description: 'COSTCO WHOLESALE', amountCents: -4713 });
    expect(listTransactions({ search: 'costco' }, VIEWER).rows.map((r) => r.id)).toEqual([costco]);
    expect(listTransactions({ search: 'zzz-not-a-merchant' }, VIEWER).rows).toEqual([]);
  });

  it('filters uncategorized and unattributed as first-class values', () => {
    const { db, alice, add } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const categorized = add({ categoryId: coffee, attributedUserId: alice });
    const bare = add({ description: 'SOME SHOP' });

    expect(listTransactions({ categoryId: 'uncategorized' }, VIEWER).rows.map((r) => r.id)).toEqual([bare]);
    expect(listTransactions({ uncategorizedOnly: true }, VIEWER).rows.map((r) => r.id)).toEqual([bare]);
    expect(listTransactions({ attributedUserId: 'unattributed' }, VIEWER).rows.map((r) => r.id)).toEqual([bare]);
    expect(listTransactions({}, VIEWER).total).toBe(2);
    expect(categorized).toBeGreaterThan(0);
  });

  /**
   * v1.24.0 Lane A item 2 (reported: once a transfer is applied it is hard to find
   * that data again). `transferView: 'only'` is the new state -- the recovery path for a
   * mis-tagged transfer, which REVIEW_WHERE (src/lib/categorize/engine.ts) excludes
   * unconditionally, so it needs its own way back into view. All three states proven against the
   * same fixture: one ordinary row, one transfer.
   */
  describe('transferView (Lane A item 2)', () => {
    it("'all' (and the default, omitted) returns both rows", () => {
      const { add } = setup();
      const normal = add({ description: 'TIM HORTONS' });
      const transfer = add({ description: 'PAYMENT - THANK YOU', isTransfer: true });
      expect(listTransactions({}, VIEWER).rows.map((r) => r.id).sort()).toEqual([normal, transfer].sort());
      expect(listTransactions({ transferView: 'all' }, VIEWER).rows.map((r) => r.id).sort()).toEqual(
        [normal, transfer].sort(),
      );
    });

    it("'none' excludes transfers -- the old includeTransfers: false behaviour", () => {
      const { add } = setup();
      const normal = add({ description: 'TIM HORTONS' });
      add({ description: 'PAYMENT - THANK YOU', isTransfer: true });
      expect(listTransactions({ transferView: 'none' }, VIEWER).rows.map((r) => r.id)).toEqual([normal]);
    });

    it("'only' returns transfers and nothing else -- the recovery path for a mis-tagged one", () => {
      const { add } = setup();
      add({ description: 'TIM HORTONS' });
      const transfer = add({ description: 'PAYMENT - THANK YOU', isTransfer: true });
      expect(listTransactions({ transferView: 'only' }, VIEWER).rows.map((r) => r.id)).toEqual([transfer]);
    });
  });

  it('clamps the page size', () => {
    const { add } = setup();
    add();
    expect(listTransactions({ pageSize: 5000 }, VIEWER).pageSize).toBe(200);
    expect(listTransactions({ pageSize: 0 }, VIEWER).pageSize).toBe(50);
    expect(listTransactions({ page: -3 }, VIEWER).page).toBe(1);
  });
});

describe('createManualTransaction', () => {
  it('stores a NULL dedup hash and NULL import id', () => {
    const { sqlite, alice, joint } = setup();
    const id = createManualTransaction({
      accountId: joint,
      date: '2026-03-02',
      description: 'Farmers market',
      amountCents: -2500,
      categoryId: null,
      attributedUserId: alice,
      userId: alice,
      actorRole: 'admin',
    });
    const row = sqlite.prepare('select dedup_hash, import_id, created_by, attributed_user_id, normalized_merchant, categorization_source from transactions where id = ?').get(id) as Record<string, unknown>;
    expect(row).toMatchObject({ dedup_hash: null, import_id: null, created_by: alice, attributed_user_id: alice, normalized_merchant: 'FARMERS MARKET' });
  });

  it('lets two identical manual entries coexist', () => {
    const { alice, joint } = setup();
    const make = () =>
      createManualTransaction({ accountId: joint, date: '2026-03-02', description: 'Coffee', amountCents: -500, categoryId: null, attributedUserId: alice, userId: alice, actorRole: 'admin' });
    const first = make();
    const second = make();
    expect(second).not.toBe(first);
    expect(listTransactions({}, VIEWER).total).toBe(2);
  });

  it('defaults attribution to the account owner when none is given', () => {
    const { sqlite, alice, aliceVisa, joint } = setup();
    const personal = createManualTransaction({ accountId: aliceVisa, date: '2026-03-02', description: 'Coffee', amountCents: -500, categoryId: null, attributedUserId: null, userId: alice, actorRole: 'admin' });
    const shared = createManualTransaction({ accountId: joint, date: '2026-03-02', description: 'Coffee', amountCents: -500, categoryId: null, attributedUserId: null, userId: alice, actorRole: 'admin' });
    expect((sqlite.prepare('select attributed_user_id as a from transactions where id = ?').get(personal) as { a: number | null }).a).toBe(alice);
    expect((sqlite.prepare('select attributed_user_id as a from transactions where id = ?').get(shared) as { a: number | null }).a).toBeNull();
  });

  it('runs the engine on the new row', () => {
    const { db, sqlite, alice, joint } = setup();
    const id = createManualTransaction({ accountId: joint, date: '2026-03-02', description: 'PAYMENT - THANK YOU', amountCents: 50000, categoryId: null, attributedUserId: null, userId: alice, actorRole: 'admin' });
    expect((sqlite.prepare('select is_transfer from transactions where id = ?').get(id) as { is_transfer: number }).is_transfer).toBe(1);
    expect(db).toBeDefined();
  });

  it('treats an explicit category as a confirmation that trains Bayes and makes a rule', () => {
    const { db, sqlite, alice, joint } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const id = createManualTransaction({ accountId: joint, date: '2026-03-02', description: 'Tim Hortons', amountCents: -485, categoryId: coffee, attributedUserId: alice, userId: alice, actorRole: 'admin' });
    const row = sqlite.prepare('select category_id, categorization_source from transactions where id = ?').get(id) as { category_id: number; categorization_source: string };
    expect(row).toEqual({ category_id: coffee, categorization_source: 'manual' });
    expect(listRules('category').map((r) => r.pattern)).toEqual(['TIM HORTONS']);
  });

  it('runs transfer detection even when a category was chosen, and keeps that category', () => {
    const { db, sqlite, alice, joint } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const id = createManualTransaction({
      accountId: joint,
      date: '2026-03-02',
      description: 'TD VISA PAYMENT',
      amountCents: 50000,
      categoryId: coffee,
      attributedUserId: alice,
      userId: alice,
      actorRole: 'admin',
    });
    const row = sqlite
      .prepare('select is_transfer, category_id, categorization_source from transactions where id = ?')
      .get(id) as { is_transfer: number; category_id: number; categorization_source: string };
    // Previously the engine was skipped entirely whenever a category came in, so a
    // hand-entered card payment could never be flagged as a transfer.
    expect(row.is_transfer).toBe(1);
    // ...and the engine must not have overridden the user's explicit choice.
    expect(row.category_id).toBe(coffee);
    expect(row.categorization_source).toBe('manual');
  });

  it('applies rename rules to a manual entry that arrives with a category', () => {
    const { db, sqlite, alice, joint } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    upsertRenameRule({ pattern: 'TIM HORTONS', matchType: 'exact', renameTo: 'Morning coffee', userId: alice, actorRole: 'admin' });
    const id = createManualTransaction({
      accountId: joint,
      date: '2026-03-02',
      description: 'Tim Hortons',
      amountCents: -485,
      categoryId: coffee,
      attributedUserId: alice,
      userId: alice,
      actorRole: 'admin',
    });
    const row = sqlite
      .prepare('select display_description, display_source, category_id from transactions where id = ?')
      .get(id) as { display_description: string | null; display_source: string | null; category_id: number };
    expect(row.display_description).toBe('Morning coffee');
    expect(row.display_source).toBe('rename');
    expect(row.category_id).toBe(coffee);
  });

  it('validates its input with zod', () => {
    expect(manualTransactionSchema.safeParse({ accountId: 1, date: '2026-13-40', description: 'x', amountCents: -1, categoryId: null, attributedUserId: null }).success).toBe(false);
    expect(manualTransactionSchema.safeParse({ accountId: 1, date: '2026-03-02', description: '', amountCents: -1, categoryId: null, attributedUserId: null }).success).toBe(false);
    expect(manualTransactionSchema.safeParse({ accountId: 1, date: '2026-03-02', description: 'x', amountCents: 0, categoryId: null, attributedUserId: null }).success).toBe(true);
  });

  describe('what a typed purchase says about its store', () => {
    /** Alice is an admin, Charlie a member; `type` is Charlie typing in one purchase. */
    function stores() {
      const s = setup();
      const charlie = insertTestUser(s.db, { name: 'Charlie', username: 'charlie', role: 'member' });
      const category = (name: string) => categoryIdByName(s.db, name);
      const type = (description: string, name: string, over: { userId?: number; actorRole?: 'admin' | 'member' } = {}) => {
        const id = createManualTransaction({
          accountId: s.joint,
          date: '2026-03-02',
          description,
          amountCents: -485,
          categoryId: category(name),
          attributedUserId: charlie,
          userId: over.userId ?? charlie,
          actorRole: over.actorRole ?? 'member',
        });
        return s.sqlite.prepare('select category_id as categoryId, categorization_source as source from transactions where id = ?').get(id);
      };
      const decide = (pattern: string, ruleKind: 'category' | 'always_ask', name?: string) =>
        upsertRuleFromCorrection({ pattern, matchType: 'exact', ruleKind, categoryId: name === undefined ? null : category(name), createdBy: s.alice, actorRole: 'admin' });
      const labels = (userId: number) => recentChanges({ viewer: { id: userId, role: 'member', visibility: 'household' }, now: new Date() }).map((one) => one.label);
      return { ...s, charlie, category, type, decide, labels };
    }

    it('teaches a store nobody decided about, in a change that can be undone', () => {
      const { charlie, category, type, labels } = stores();
      type('Tim Hortons', 'Coffee');
      expect(listRules()).toEqual([expect.objectContaining({ pattern: 'TIM HORTONS', categoryId: category('Coffee'), createdBy: charlie })]);
      expect(labels(charlie)).toEqual(['TIM HORTONS: files as Coffee from now on']);

      const viewer = { id: charlie, role: 'member', visibility: 'household' } as const;
      const changeId = recentChanges({ viewer, now: new Date() })[0]?.id as number;
      expect(undoChange({ viewer, changeId, now: new Date() })).toMatchObject({ ok: true });
      expect(listRules()).toEqual([]);
    });

    it.each([
      ["somebody else's rule", 'category'],
      ['a store that asks', 'always_ask'],
    ] as const)('is saved and leaves %s alone, whoever types it', (_what, kind) => {
      const { alice, charlie, category, type, decide, labels } = stores();
      decide('TIM HORTONS', kind, kind === 'category' ? 'Coffee' : undefined);
      const before = listRules();
      expect(type('Tim Hortons', 'Groceries')).toEqual({ categoryId: category('Groceries'), source: 'manual' });
      expect(type('Tim Hortons', 'Groceries', { userId: alice, actorRole: 'admin' })).toEqual({ categoryId: category('Groceries'), source: 'manual' });
      expect(listRules().map(({ hitCount: _hits, lastUsedAt: _used, ...rule }) => rule)).toEqual(
        before.map(({ hitCount: _hits, lastUsedAt: _used, ...rule }) => rule),
      );
      expect([...labels(alice), ...labels(charlie)]).toEqual([]);
    });

    it('leaves a rule that is off, a broad rule and a transfer as they are', () => {
      const { alice, category, type, decide } = stores();
      const off = decide('CORNER BISTRO', 'category', 'Coffee');
      if (off.ok) setRuleDisabledFlag(off.ruleId, true);
      upsertRuleFromCorrection({ pattern: 'OAKRIDGE', matchType: 'contains', ruleKind: 'category', categoryId: category('Coffee'), createdBy: alice, actorRole: 'admin' });
      type('Corner Bistro', 'Groceries');
      type('Oakridge Books', 'Groceries');
      type('TD VISA PAYMENT', 'Groceries');
      expect(listRules().map((rule) => [rule.pattern, rule.categoryId])).toEqual([
        ['CORNER BISTRO', category('Coffee')],
        ['OAKRIDGE', category('Coffee')],
      ]);
    });
  });
});

describe('bulk actions', () => {
  it('sets attribution without touching created_by', () => {
    const { sqlite, alice, bob, add } = setup();
    const ids = [add(), add({ description: 'LOBLAWS' })];
    expect(bulkSetAttribution(ids, bob)).toBe(2);
    const rows = sqlite.prepare('select attributed_user_id, created_by from transactions').all() as { attributed_user_id: number; created_by: number }[];
    expect(rows.every((r) => r.attributed_user_id === bob)).toBe(true);
    expect(rows.every((r) => r.created_by === alice)).toBe(true);
    expect(bulkSetAttribution(ids, null)).toBe(2);
    expect((sqlite.prepare('select count(*) as c from transactions where attributed_user_id is null').get() as { c: number }).c).toBe(2);
  });

  it('bulk actions on an empty id list do nothing', () => {
    const { alice } = setup();
    expect(bulkSetAttribution([], null)).toBe(0);
  });

  /**
   * v1.25.0 Lane R item R3. bulkSetNotes has no split guard (see this function's own doc comment) -- a note is metadata
   * about the row, not a claim about which category the money belongs to. Every selected id is
   * written unconditionally, hence the plain `number` return, the same shape bulkSetAttribution
   * already uses just above for the same reason.
   */
  it('bulk note writes every selected row, INCLUDING a split one -- not subject to the split guard', () => {
    const { db, sqlite, alice, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const gas = categoryIdByName(db, 'Gas');
    const splitId = add({ description: 'SPLIT MERCHANT' });
    setTransactionSplits({
      txnId: splitId,
      parts: [
        { categoryId: groceries, amountCents: -700 },
        { categoryId: gas, amountCents: -300 },
      ],
      userId: alice,
    });
    const plain = add({ description: 'CONTROL' });

    expect(bulkSetNotes([splitId, plain], 'shared with Bob')).toBe(2);
    const rows = sqlite.prepare('select id, notes from transactions where id in (?, ?)').all(splitId, plain) as { id: number; notes: string | null }[];
    expect(rows.every((r) => r.notes === 'shared with Bob')).toBe(true);
  });

  it('bulk note clears every selected row when given null, and does nothing for an empty id list', () => {
    const { sqlite, add } = setup();
    const id = add();
    bulkSetNotes([id], 'temp');
    expect(bulkSetNotes([id], null)).toBe(1);
    expect((sqlite.prepare('select notes from transactions where id = ?').get(id) as { notes: string | null }).notes).toBeNull();
    expect(bulkSetNotes([], 'x')).toBe(0);
  });
});

/**
 * v1.25.0 Lane R item R3. bulkAssignToLoan calls assignTransactionToLoan (src/lib/loans.ts,
 * a concurrent lane's file, not edited by this task) once per id -- MUST-13.2/MUST-13.16 and
 * rulings P4/B10 live there (tests/ops/loan-invariants.test.ts), not re-derived here. A loan-kind
 * warranty item is seeded via the real createItemType/createWarrantyItem entry points (the same
 * ones tests/app/transactions-actions.test.ts's own seedLoanItem uses), not raw SQL, so this
 * exercises the real Dataverse-shaped invariants those functions already enforce.
 */
describe('bulkAssignToLoan (v1.25.0 Lane R item R3)', () => {
  function seedLoan(userId: number, balanceCents = 2_000_000): number {
    const loanType = createItemType(`Loan ${Math.random().toString(36).slice(2)}`, 'loan');
    return createWarrantyItem({
      name: 'Car Loan',
      vendor: null,
      model: null,
      serial: null,
      purchaseDate: '2026-01-01',
      warrantyMonths: null,
      isLifetime: false,
      priceCents: null,
      ownerUserId: userId,
      transactionId: null,
      typeId: loanType.id,
      notes: null,
      principalCents: 3_000_000,
      interestRateBps: 0, interestRateBasis: null,
      currentBalanceCents: balanceCents,
      balanceUpdatedAt: nowIso(),
      loanDirection: 'owed',
    });
  }

  it('links every selected transaction to the given loan', () => {
    const { alice, add } = setup();
    const itemId = seedLoan(alice);
    const a = add({ description: 'PAYMENT A', amountCents: -1000 });
    const b = add({ description: 'PAYMENT B', amountCents: -2000 });

    expect(bulkAssignToLoan([a, b], itemId, HOUSEHOLD_VIEWER)).toEqual({ changed: 2, skipped: 0 });
    const links = loanLinksForTransactions([a, b]);
    expect(links.get(a)?.[0]?.itemId).toBe(itemId);
    expect(links.get(b)?.[0]?.itemId).toBe(itemId);
  });

  it('links a SPLIT transaction too -- NOT subject to the split guard bulkSetCategory/bulkSetTransfer honour', () => {
    const { db, alice, add } = setup();
    const itemId = seedLoan(alice);
    const groceries = categoryIdByName(db, 'Groceries');
    const gas = categoryIdByName(db, 'Gas');
    const splitId = add({ description: 'SPLIT MERCHANT', amountCents: -1000 });
    setTransactionSplits({
      txnId: splitId,
      parts: [
        { categoryId: groceries, amountCents: -700 },
        { categoryId: gas, amountCents: -300 },
      ],
      userId: alice,
    });

    // assignTransactionToLoan writes to loan_payments only, never category_id/is_transfer, so
    // the split's own per-part categorization is untouched by this -- see bulkAssignToLoan's own
    // doc comment (src/lib/transactions.ts) for the fuller justification.
    expect(bulkAssignToLoan([splitId], itemId, HOUSEHOLD_VIEWER)).toEqual({ changed: 1, skipped: 0 });
    expect(loanLinksForTransactions([splitId]).get(splitId)?.[0]?.itemId).toBe(itemId);
  });

  it('a row already linked to the SAME loan is reported skipped, not changed, and left as-is', () => {
    const { alice, add } = setup();
    const itemId = seedLoan(alice);
    const id = add({ description: 'PAYMENT A', amountCents: -1000 });

    expect(bulkAssignToLoan([id], itemId, HOUSEHOLD_VIEWER)).toEqual({ changed: 1, skipped: 0 });
    // Second call, same loan: assignTransactionToLoan's own `{ linked: false }` no-op.
    expect(bulkAssignToLoan([id], itemId, HOUSEHOLD_VIEWER)).toEqual({ changed: 0, skipped: 1 });
  });

  it('a row assignTransactionToLoan refuses outright (a zero-amount transaction) is caught and counted as skipped, without aborting the rest of the batch', () => {
    const { alice, add } = setup();
    const itemId = seedLoan(alice);
    const zero = add({ description: 'ZERO', amountCents: 0 });
    const ok = add({ description: 'PAYMENT A', amountCents: -1000 });

    // Order matters: the refusing id comes FIRST, proving one row's throw does not abort ids
    // after it in the same batch.
    expect(bulkAssignToLoan([zero, ok], itemId, HOUSEHOLD_VIEWER)).toEqual({ changed: 1, skipped: 1 });
    expect(loanLinksForTransactions([ok]).get(ok)?.[0]?.itemId).toBe(itemId);
    expect(loanLinksForTransactions([zero]).get(zero) ?? []).toHaveLength(0);
  });

  it('an empty id list changes and skips nothing', () => {
    const { alice } = setup();
    const itemId = seedLoan(alice);
    expect(bulkAssignToLoan([], itemId, HOUSEHOLD_VIEWER)).toEqual({ changed: 0, skipped: 0 });
  });
});

/**
 * v1.14.1 ruling R1. `?review=1` is a filter, not a page: reviewOnly pushes engine.ts's own
 * REVIEW_WHERE into buildWhere rather than restating the queue definition here, and flips the
 * order to oldest-first. It is oldest-first.
 */
describe('listTransactions reviewOnly (ruling R1)', () => {
  it('returns the waiting rows, oldest first', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const older = add({ date: '2026-03-01', description: 'SHOP A' });
    const bayesRow = add({ date: '2026-03-05', description: 'SHOP B', categoryId: groceries, source: 'bayes' });
    add({ date: '2026-03-06', description: 'SHOP C', categoryId: groceries, source: 'manual' });
    add({ date: '2026-03-07', description: 'PAYMENT - THANK YOU', isTransfer: true });

    const page = listTransactions({ reviewOnly: true }, VIEWER);
    expect(page.rows.map((r) => r.id)).toEqual([older, bayesRow]);
  });

  it("still honours a self viewer's owner scope on top of the review filter", () => {
    const { alice, bob, add } = setup();
    const aliceOwn = add({ date: '2026-03-01', description: 'ALICE SHOP', attributedUserId: alice });
    add({ date: '2026-03-02', description: 'BOB SHOP', attributedUserId: bob });

    const selfViewer: Viewer = { id: alice, role: 'member', visibility: 'self' };
    const page = listTransactions({ reviewOnly: true }, selfViewer);
    expect(page.rows.map((r) => r.id)).toEqual([aliceOwn]);
  });

  it('defaults to newest-first when reviewOnly is not set (unchanged behaviour)', () => {
    const { add } = setup();
    const first = add({ date: '2026-03-01', description: 'SHOP A' });
    const second = add({ date: '2026-03-02', description: 'SHOP B' });
    expect(listTransactions({}, VIEWER).rows.map((r) => r.id)).toEqual([second, first]);
  });
});

/**
 * v1.25.0 Lane R item R1 (deferred from v1.20.0). `reviewQueue` chips onto `reviewOnly`
 * (TransactionFilter's own doc comment) -- these tests are the executable proof of the two
 * clauses stated in this task's report: a "suggested" row has categoryId set AND source =
 * 'bayes'; an "uncategorized" row has categoryId null. Meaningless without reviewOnly (see the
 * last test below), and always composed as `and(REVIEW_WHERE, <clause>)` inside buildWhere --
 * never a standalone filter -- so a row REVIEW_WHERE itself excludes (a transfer, here) stays
 * excluded under every chip value, even one it would otherwise satisfy alone.
 */
describe('listTransactions reviewOnly + reviewQueue chips (v1.25.0 Lane R item R1)', () => {
  it('reviewQueue: "suggested" returns only the bayes-guessed row', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const uncategorized = add({ date: '2026-03-01', description: 'SHOP A' });
    const bayesRow = add({ date: '2026-03-05', description: 'SHOP B', categoryId: groceries, source: 'bayes' });

    const page = listTransactions({ reviewOnly: true, reviewQueue: 'suggested' }, VIEWER);
    expect(page.rows.map((r) => r.id)).toEqual([bayesRow]);
    expect(page.rows.map((r) => r.id)).not.toContain(uncategorized);
  });

  it('reviewQueue: "uncategorized" returns only the row with no category', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const uncategorized = add({ date: '2026-03-01', description: 'SHOP A' });
    const bayesRow = add({ date: '2026-03-05', description: 'SHOP B', categoryId: groceries, source: 'bayes' });

    const page = listTransactions({ reviewOnly: true, reviewQueue: 'uncategorized' }, VIEWER);
    expect(page.rows.map((r) => r.id)).toEqual([uncategorized]);
    expect(page.rows.map((r) => r.id)).not.toContain(bayesRow);
  });

  it('reviewQueue absent returns both, same as before this task', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const uncategorized = add({ date: '2026-03-01', description: 'SHOP A' });
    const bayesRow = add({ date: '2026-03-05', description: 'SHOP B', categoryId: groceries, source: 'bayes' });

    const page = listTransactions({ reviewOnly: true }, VIEWER);
    expect(page.rows.map((r) => r.id).sort()).toEqual([uncategorized, bayesRow].sort());
  });

  it('a junk reviewQueue value falls back to both, the same as absent', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const uncategorized = add({ date: '2026-03-01', description: 'SHOP A' });
    const bayesRow = add({ date: '2026-03-05', description: 'SHOP B', categoryId: groceries, source: 'bayes' });

    // TypeScript's own union would reject this at a real call site; readFilter (page.tsx) is
    // what actually narrows a hand-edited `?queue=` to `'suggested' | 'uncategorized' |
    // undefined` before it ever reaches this function -- this proves buildWhere itself is just
    // as forgiving of anything else that slips through, not only the two named values.
    const page = listTransactions({ reviewOnly: true, reviewQueue: 'nonsense' as never }, VIEWER);
    expect(page.rows.map((r) => r.id).sort()).toEqual([uncategorized, bayesRow].sort());
  });

  it('reviewQueue is ignored when reviewOnly is not set -- it only ever narrows the review filter', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const uncategorized = add({ date: '2026-03-01', description: 'SHOP A' });
    add({ date: '2026-03-02', description: 'SHOP B', categoryId: groceries, source: 'manual' });

    // Not reviewOnly: reviewQueue: 'suggested' must not silently narrow the plain list to
    // bayes-only rows -- with no bayes rows in scope at all, a leaking clause would return
    // nothing; the real (unfiltered) answer is both rows.
    const page = listTransactions({ reviewQueue: 'suggested' }, VIEWER);
    expect(page.total).toBe(2);
    expect(page.rows.map((r) => r.id)).toContain(uncategorized);
  });

  /**
   * The genuine-narrowing property: a row REVIEW_WHERE excludes for a reason unrelated to
   * categoryId/source (a transfer) must stay excluded under every chip, even though it has no
   * category and would therefore satisfy "uncategorized" if that clause were ever used alone
   * instead of AND'd onto REVIEW_WHERE.
   */
  it('a transfer (excluded by REVIEW_WHERE itself) stays excluded under every reviewQueue value', () => {
    const { add } = setup();
    const transfer = add({ date: '2026-03-01', description: 'PAYMENT - THANK YOU', isTransfer: true });
    const control = add({ date: '2026-03-02', description: 'SHOP A' });

    for (const reviewQueue of [undefined, 'suggested', 'uncategorized'] as const) {
      const page = listTransactions({ reviewOnly: true, reviewQueue }, VIEWER);
      expect(page.rows.map((r) => r.id)).not.toContain(transfer);
    }
    // Sanity: the control row (genuinely uncategorized, not a transfer) IS found by "uncategorized".
    expect(
      listTransactions({ reviewOnly: true, reviewQueue: 'uncategorized' }, VIEWER).rows.map((r) => r.id),
    ).toEqual([control]);
  });
});

describe('review queue', () => {
  it('returns uncategorized and unconfirmed bayes rows oldest first', () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const older = add({ date: '2026-03-01', description: 'SHOP A' });
    const bayesRow = add({ date: '2026-03-05', description: 'SHOP B', categoryId: groceries, source: 'bayes' });
    add({ date: '2026-03-06', description: 'SHOP C', categoryId: groceries, source: 'manual' });

    const queue = listTransactions({ reviewOnly: true }, VIEWER).rows;
    expect(queue.map((r) => r.id)).toEqual([older, bayesRow]);
    expect(queue[0].categoryName).toBeNull();
    expect(queue[1].source).toBe('bayes');
  });

  /**
   * 2026-08-30 fix: REVIEW_WHERE (src/lib/categorize/engine.ts) gained a "no loan_payments link"
   * clause -- a loan link is a decision about the row, made without ever touching its category, so
   * without this clause a loan-linked row kept nagging the review queue forever. The list's
   * reviewOnly filter imports REVIEW_WHERE rather
   * than restating it (see the ruling R1 comment above), so this is the proof that both actually
   * follow the new clause rather than assuming they do.
   */
  it('a loan-linked row is absent from the reviewOnly filter', () => {
    const { db, alice, add } = setup();
    const linked = add({ date: '2026-03-01', description: 'CAR LOAN PAYMENT' });
    const control = add({ date: '2026-03-02', description: 'SOME NEW SHOP' });

    const now = nowIso();
    // migration 0004 seeds a default 'Loan' item type on every fresh db, so this looks it up
    // rather than inserting a second, colliding row (warranty_item_types_name_uq is COLLATE
    // NOCASE) -- the same lookup tests/lib/categorize/engine.test.ts's own fixture uses.
    const typeId = db.get<{ id: number }>(sql`select id from warranty_item_types where name = 'Loan' collate nocase limit 1`).id;
    const itemId = db.get<{ id: number }>(sql`
      insert into warranty_items (name, purchase_date, is_lifetime, owner_user_id, type_id, loan_direction, created_at, updated_at)
      values ('Car Loan', '2026-01-01', 0, ${alice}, ${typeId}, 'owed', ${now}, ${now}) returning id`).id;
    db.run(sql`insert into loan_payments (txn_id, item_id, amount_cents, applied_cents, source, created_at)
               values (${linked}, ${itemId}, 1000, 1000, 'manual', ${now})`);

    expect(listTransactions({ reviewOnly: true }, VIEWER).rows.map((r) => r.id)).toEqual([control]);
  });
});

describe('display names (spec v1.4)', () => {
  it('falls back to the raw description until something sets a display name', () => {
    const { add } = setup();
    const id = add({ description: 'POS PURCHASE MCDONALDS #4821 TORONTO ON' });
    const row = getTransaction(id, VIEWER)!;
    expect(row).toMatchObject({ displayDescription: null, displaySource: null });
    expect(displayNameOf(row)).toBe('POS PURCHASE MCDONALDS #4821 TORONTO ON');
  });

  it('surfaces a rule-applied rename and a manual rename through the row', () => {
    const { alice, add } = setup();
    const ruled = add({ description: 'POS PURCHASE MCDONALDS #4821 TORONTO ON' });
    const manual = add({ description: 'POS PURCHASE MCDONALDS #1099 OAKVILLE ON' });

    upsertRenameRule({ pattern: 'MCDONALDS', matchType: 'exact', renameTo: "McDonald's", userId: alice, actorRole: 'admin' });
    setTransactionDisplayName({ transactionId: manual, displayDescription: 'Lunch with Bob', userId: alice });

    expect(getTransaction(ruled, VIEWER)).toMatchObject({ displayDescription: "McDonald's", displaySource: 'rename' });
    expect(getTransaction(manual, VIEWER)).toMatchObject({ displayDescription: 'Lunch with Bob', displaySource: 'manual' });
    expect(displayNameOf(getTransaction(manual, VIEWER)!)).toBe('Lunch with Bob');
  });

  it('keeps the raw description available alongside the display name', () => {
    const { alice, add } = setup();
    const id = add({ description: 'SQ *BLUE BOTTLE COFFEE' });
    setTransactionDisplayName({ transactionId: id, displayDescription: 'Blue Bottle', userId: alice });
    const row = getTransaction(id, VIEWER)!;
    expect(row.rawDescription).toBe('SQ *BLUE BOTTLE COFFEE');
    expect(row.displayDescription).toBe('Blue Bottle');
  });

  it('search matches the display name as well as the raw text', () => {
    const { alice, add } = setup();
    const id = add({ description: 'SQ *BLUE BOTTLE COFFEE' });
    add({ description: 'LOBLAWS #1042 BURLINGTON ON' });
    setTransactionDisplayName({ transactionId: id, displayDescription: 'Morning ritual', userId: alice });

    expect(listTransactions({ search: 'morning' }, VIEWER).rows.map((r) => r.id)).toEqual([id]);
    expect(listTransactions({ search: 'blue bottle' }, VIEWER).rows.map((r) => r.id)).toEqual([id]);
    expect(listTransactions({ search: 'loblaws' }, VIEWER).rows.map((r) => r.id)).not.toContain(id);
  });
});

describe('notes and single reads', () => {
  it('reads one row and updates its note', () => {
    const { add } = setup();
    const id = add();
    expect(getTransaction(id, VIEWER)?.notes).toBeNull();
    bulkSetNotes([id], 'split with Bob');
    expect(getTransaction(id, VIEWER)?.notes).toBe('split with Bob');
    bulkSetNotes([id], null);
    expect(getTransaction(id, VIEWER)?.notes).toBeNull();
    expect(getTransaction(999999, VIEWER)).toBeNull();
  });
});

describe('transactionOwners (item BL)', () => {
  function seedTwo() {
    const { alice, add } = setup();
    const aliceTxn = add({ attributedUserId: alice });
    const unattributedTxn = add({ attributedUserId: null });
    return { aliceTxn, unattributedTxn, aliceId: alice };
  }

  it('returns one entry per existing id, owner only', () => {
    const { aliceTxn, unattributedTxn, aliceId } = seedTwo();
    const owners = transactionOwners([aliceTxn, unattributedTxn]);
    expect(owners.get(aliceTxn)).toBe(aliceId);
    expect(owners.get(unattributedTxn)).toBeNull();
    expect(owners.size).toBe(2);
  });

  it('omits an id that does not exist, so a caller can still tell the two apart', () => {
    const { aliceTxn } = seedTwo();
    const owners = transactionOwners([aliceTxn, 999999]);
    expect(owners.has(999999)).toBe(false);
  });

  it('returns an empty map for no ids', () => {
    expect(transactionOwners([]).size).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// v1.26.0 Lane 2 -- the import-audit data layer.
//
// Why any of this exists: rules auto-categorize on import and a rule-assigned row NEVER enters the
// review queue (REVIEW_WHERE is `category IS NULL OR source = 'bayes'`), so before this release
// there was no surface anywhere that showed what the rules had done to an import. The report:
// rules should not apply silently, with no way to see what they did to an import
// ---------------------------------------------------------------------------------------------

/** An imports row, so a transaction can belong to a real batch. */
function addImport(db: TestDb['db'], accountId: number, userId: number, filename: string): number {
  return db.get<{ id: number }>(sql`
    insert into imports (account_id, profile_id, filename, imported_by, rows_added, rows_duplicate, rows_error, created_at)
    values (${accountId}, null, ${filename}, ${userId}, 0, 0, 0, ${nowIso()})
    returning id`).id;
}

describe('listTransactions sorting (v1.26.0 Lane 2 item 1)', () => {
  it('leaves both existing default orders exactly as they were when no sort is asked for', () => {
    const { add } = setup();
    add({ date: '2026-03-01', description: 'OLDEST' });
    add({ date: '2026-03-09', description: 'NEWEST' });
    // Newest first, unchanged.
    expect(listTransactions({}, VIEWER).rows.map((row) => row.rawDescription)).toEqual(['NEWEST', 'OLDEST']);
    // Oldest first while working the queue (v1.14.1 ruling R1), unchanged.
    expect(listTransactions({ reviewOnly: true }, VIEWER).rows.map((row) => row.rawDescription)).toEqual(['OLDEST', 'NEWEST']);
    // A direction with no sort changes nothing -- `sort` is the switch.
    expect(listTransactions({ direction: 'asc' }, VIEWER).rows.map((row) => row.rawDescription)).toEqual(['NEWEST', 'OLDEST']);
  });

  it('sorts by date, both directions', () => {
    const { add } = setup();
    add({ date: '2026-03-05', description: 'MID' });
    add({ date: '2026-03-01', description: 'EARLY' });
    add({ date: '2026-03-09', description: 'LATE' });
    expect(listTransactions({ sort: 'date', direction: 'asc' }, VIEWER).rows.map((r) => r.rawDescription)).toEqual(['EARLY', 'MID', 'LATE']);
    expect(listTransactions({ sort: 'date', direction: 'desc' }, VIEWER).rows.map((r) => r.rawDescription)).toEqual(['LATE', 'MID', 'EARLY']);
  });

  it('sorts by amount, both directions, signed (a deposit is the largest amount, not the largest spend)', () => {
    const { add } = setup();
    add({ description: 'SMALL', amountCents: -300 });
    add({ description: 'BIG SPEND', amountCents: -90000 });
    add({ description: 'DEPOSIT', amountCents: 250000 });
    expect(listTransactions({ sort: 'amount', direction: 'asc' }, VIEWER).rows.map((r) => r.rawDescription)).toEqual(['BIG SPEND', 'SMALL', 'DEPOSIT']);
    expect(listTransactions({ sort: 'amount', direction: 'desc' }, VIEWER).rows.map((r) => r.rawDescription)).toEqual(['DEPOSIT', 'SMALL', 'BIG SPEND']);
  });

  it('sorts by category NAME and not by category id, both directions', () => {
    const { db, add } = setup();
    // Two categories inserted so that id order is the REVERSE of name order. Without this, a test
    // over the seeded tree could pass on an id sort and prove nothing.
    const zebra = db.get<{ id: number }>(sql`insert into categories (name, sort_order) values ('Zebra Fund', 900) returning id`).id;
    const aardvark = db.get<{ id: number }>(sql`insert into categories (name, sort_order) values ('Aardvark Fund', 901) returning id`).id;
    expect(zebra).toBeLessThan(aardvark);
    add({ description: 'Z ROW', categoryId: zebra, source: 'manual' });
    add({ description: 'A ROW', categoryId: aardvark, source: 'manual' });

    expect(listTransactions({ sort: 'category', direction: 'asc' }, VIEWER).rows.map((r) => r.categoryName)).toEqual(['Aardvark Fund', 'Zebra Fund']);
    expect(listTransactions({ sort: 'category', direction: 'desc' }, VIEWER).rows.map((r) => r.categoryName)).toEqual(['Zebra Fund', 'Aardvark Fund']);
  });

  it('puts an uncategorized row LAST under a category sort in BOTH directions', () => {
    const { db, add } = setup();
    add({ description: 'CAFE', categoryId: categoryIdByName(db, 'Coffee'), source: 'manual' });
    add({ description: 'MARKET', categoryId: categoryIdByName(db, 'Groceries'), source: 'manual' });
    add({ description: 'MYSTERY' });

    // "No category" is not a name and belongs at neither end of an alphabet. Left to SQLite, NULL
    // sorts low and the reader's first screenful under ASC would be rows with nothing in the column
    // they just asked to sort by.
    expect(listTransactions({ sort: 'category', direction: 'asc' }, VIEWER).rows.map((r) => r.rawDescription)).toEqual(['CAFE', 'MARKET', 'MYSTERY']);
    expect(listTransactions({ sort: 'category', direction: 'desc' }, VIEWER).rows.map((r) => r.rawDescription)).toEqual(['MARKET', 'CAFE', 'MYSTERY']);
  });

  it('a split row was sorted by hand, whatever filed it before the split', () => {
    const { db, alice, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const split = add({ description: 'MARKET', amountCents: -1000, categoryId: groceries, source: 'rule' });
    const ruled = add({ description: 'CAFE', categoryId: groceries, source: 'rule' });
    const typed = add({ description: 'KIOSK', categoryId: groceries, source: 'manual' });
    setTransactionSplits({
      txnId: split,
      parts: [
        { categoryId: groceries, amountCents: -600 },
        { categoryId: categoryIdByName(db, 'Coffee'), amountCents: -400 },
      ],
      userId: alice,
    });
    expect(listTransactions({ source: 'rule' }, VIEWER).rows.map((r) => r.id)).toEqual([ruled]);
    expect(listTransactions({ source: 'manual' }, VIEWER).rows.map((r) => r.id).sort((a, b) => a - b)).toEqual([split, typed]);
  });

  it('a split row sorts by the category the LIST shows for it, which is its own column', () => {
    const { db, alice, add } = setup();
    add({ description: 'CAFE', categoryId: categoryIdByName(db, 'Coffee'), source: 'manual' });
    const splitTxn = add({ description: 'SPLIT ROW', amountCents: -5000 });
    setTransactionSplits({
      txnId: splitTxn,
      parts: [
        { categoryId: categoryIdByName(db, 'Pharmacy'), amountCents: -3000 },
        { categoryId: categoryIdByName(db, 'Groceries'), amountCents: -2000 },
      ],
      userId: alice,
    });
    // setTransactionSplits never invents or overwrites the parent's own category_id, so the list
    // shows nothing in that cell -- and the sort must put the row where the reader can account for
    // it, i.e. with the other rows showing nothing there. a report is where its parts are split out.
    const rows = listTransactions({ sort: 'category', direction: 'asc' }, VIEWER).rows;
    expect(rows.map((row) => row.rawDescription)).toEqual(['CAFE', 'SPLIT ROW']);
    expect(rows[1].categoryName).toBeNull();
  });

  it('THE STABLE TIEBREAKER: two rows with the same date AND the same amount page deterministically', () => {
    const { add } = setup();
    const first = add({ date: '2026-03-04', description: 'TWIN A', amountCents: -450 });
    const second = add({ date: '2026-03-04', description: 'TWIN B', amountCents: -450 });

    const cases: TransactionFilter[] = [
      { sort: 'date', direction: 'asc' },
      { sort: 'date', direction: 'desc' },
      { sort: 'amount', direction: 'asc' },
      { sort: 'amount', direction: 'desc' },
      { sort: 'category', direction: 'asc' },
      { sort: 'category', direction: 'desc' },
      {},
    ];
    const bothIds = [first, second].sort((a, b) => a - b);
    for (const filter of cases) {
      const label = JSON.stringify(filter);
      // Same query twice: without a unique final key SQLite may return equal-keyed rows in any
      // order and need not pick the same one twice.
      const once = listTransactions(filter, VIEWER).rows.map((row) => row.id);
      const twice = listTransactions(filter, VIEWER).rows.map((row) => row.id);
      expect({ label, once }).toEqual({ label, once: twice });
      expect({ label, ids: [...once].sort((a, b) => a - b) }).toEqual({ label, ids: bothIds });

      // And the real failure mode: page 1 then page 2 must not show the same row twice and drop the
      // other, which is what LIMIT/OFFSET does over an order that is not total.
      const pageOne = listTransactions({ ...filter, pageSize: 1, page: 1 }, VIEWER).rows.map((row) => row.id);
      const pageTwo = listTransactions({ ...filter, pageSize: 1, page: 2 }, VIEWER).rows.map((row) => row.id);
      expect({ label, seen: [...pageOne, ...pageTwo].sort((a, b) => a - b) }).toEqual({ label, seen: bothIds });
      expect({ label, ordered: [...pageOne, ...pageTwo] }).toEqual({ label, ordered: once });
    }
  });
});

describe('listTransactions: one store, money in, and the orders the headings give', () => {
  it('finds every spelling of one store, and nothing that only looks like it', () => {
    const { add, alice } = setup();
    const ids = ['PARCELMART*A1B2C3', 'PARCELMART*Z9Y8X7'].map((description) => add({ description }));
    add({ description: 'PARCELMART OUTLET' });
    const renamed = add({ description: 'PM MARKETPLACE' });
    upsertRenameRule({ pattern: 'PM MARKETPLACE', matchType: 'exact', renameTo: 'Parcelmart', userId: alice, actorRole: 'admin' });
    const found = listTransactions({ store: 'PARCELMART' }, VIEWER).rows.map((row) => row.id);
    expect(found.sort()).toEqual([...ids, renamed].sort());
    expect(listTransactions({ store: 'NO SUCH STORE' }, VIEWER).total).toBe(0);
  });

  it('money in is what came in and is no transfer, and the sums leave transfers out', () => {
    const { add } = setup();
    const pay = add({ description: 'PAYROLL', amountCents: 200_000 });
    add({ description: 'FROM SAVINGS', amountCents: 50_000, isTransfer: true });
    add({ description: 'TO SAVINGS', amountCents: -30_000, isTransfer: true });
    add({ description: 'CAFE', amountCents: -450 });
    expect(listTransactions({ moneyInOnly: true }, VIEWER).rows.map((row) => row.id)).toEqual([pay]);
    expect(listTransactions({}, VIEWER)).toMatchObject({ inCents: 250_000, outCents: -30_450, receivedCents: 200_000, spentCents: -450 });
  });

  it('sorts by the name the row shows, and by account, newest first within each', () => {
    const { add, joint, aliceVisa } = setup();
    const bakery = add({ description: 'BAKERY', accountId: aliceVisa, date: '2026-03-01' });
    const older = add({ description: 'CAFE', accountId: joint, date: '2026-03-02' });
    const newer = add({ description: 'CAFE', accountId: joint, date: '2026-03-04' });
    const shown = add({ description: 'ZX 0099', accountId: aliceVisa, date: '2026-03-03' });
    setTransactionDisplayName({ transactionId: shown, displayDescription: 'Aquarium', userId: 1 });
    const ids = (filter: TransactionFilter) => listTransactions(filter, VIEWER).rows.map((row) => row.id);
    expect(ids({ sort: 'store', direction: 'asc' })).toEqual([shown, bakery, newer, older]);
    expect(ids({ sort: 'store', direction: 'desc' })).toEqual([newer, older, bakery, shown]);
    expect(ids({ sort: 'account', direction: 'asc' })).toEqual([shown, bakery, newer, older]);
  });
});

describe('listTransactions source and importId filters (v1.26.0 Lane 2 item 2)', () => {
  function seedBatches() {
    const seeded = setup();
    const { db, alice, joint, add } = seeded;
    const importA = addImport(db, joint, alice, 'march.csv');
    const importB = addImport(db, joint, alice, 'april.csv');
    const ruleA = add({ description: 'CORNER MARKET', source: 'rule', categoryId: categoryIdByName(db, 'Groceries'), importId: importA });
    const bayesA = add({ description: 'ODD SHOP', source: 'bayes', categoryId: categoryIdByName(db, 'General'), importId: importA });
    const noneA = add({ description: 'MYSTERY', source: 'none', importId: importA });
    const ruleB = add({ description: 'CORNER MARKET', date: '2026-04-02', source: 'rule', categoryId: categoryIdByName(db, 'Groceries'), importId: importB });
    const manual = add({ description: 'HAND TYPED', source: 'manual', categoryId: categoryIdByName(db, 'Coffee') });
    return { ...seeded, importA, importB, ruleA, bayesA, noneA, ruleB, manual };
  }

  it('filters by every value categorization_source can hold', () => {
    const { ruleA, bayesA, noneA, ruleB, manual } = seedBatches();
    const ids = (source: 'rule' | 'bayes' | 'manual' | 'none') =>
      listTransactions({ source }, VIEWER).rows.map((row) => row.id).sort((a, b) => a - b);
    expect(ids('rule')).toEqual([ruleA, ruleB].sort((a, b) => a - b));
    expect(ids('bayes')).toEqual([bayesA]);
    expect(ids('none')).toEqual([noneA]);
    expect(ids('manual')).toEqual([manual]);
  });

  it('filters by import batch', () => {
    const { importA, importB, ruleA, bayesA, noneA, ruleB } = seedBatches();
    expect(listTransactions({ importId: importA }, VIEWER).rows.map((r) => r.id).sort((a, b) => a - b)).toEqual([ruleA, bayesA, noneA].sort((a, b) => a - b));
    expect(listTransactions({ importId: importB }, VIEWER).rows.map((r) => r.id)).toEqual([ruleB]);
    expect(listTransactions({ importId: 999999 }, VIEWER).total).toBe(0);
  });

  it('composes the two into the audit view own query: what did the rules do to THAT import', () => {
    const { importA, ruleA } = seedBatches();
    const page = listTransactions({ source: 'rule', importId: importA }, VIEWER);
    expect(page.rows.map((row) => row.id)).toEqual([ruleA]);
    expect(page.total).toBe(1);
    // And it still composes with everything else -- a date window that excludes the row.
    expect(listTransactions({ source: 'rule', importId: importA, from: '2026-06-01' }, VIEWER).total).toBe(0);
  });

  it('reads transactions.import_id, NOT transaction_imports, and the two can disagree', () => {
    const { db, importA, importB, ruleA } = seedBatches();
    // What commitImport does for an overlapping re-import: the already-present row is recognised as
    // a duplicate and linked into the SECOND import too (that association is what makes undo safe
    // for overlapping date-range exports), while its import_id still names the import that first
    // brought it in.
    db.run(sql`insert into transaction_imports (transaction_id, import_id, created_at) values (${ruleA}, ${importA}, ${nowIso()})`);
    db.run(sql`insert into transaction_imports (transaction_id, import_id, created_at) values (${ruleA}, ${importB}, ${nowIso()})`);
    const links = db.all<{ importId: number }>(
      sql`select import_id as importId from transaction_imports where transaction_id = ${ruleA} order by import_id`,
    );
    expect(links.map((row) => row.importId)).toEqual([importA, importB].sort((a, b) => a - b));

    // import_id wins: the row was ADDED by A, and re-showing it under B would show the household a
    // row they had already dismissed.
    expect(listTransactions({ importId: importA }, VIEWER).rows.map((r) => r.id)).toContain(ruleA);
    expect(listTransactions({ importId: importB }, VIEWER).rows.map((r) => r.id)).not.toContain(ruleA);
  });

});

/**
 * v1.63.0 (plan 2026-11-12, Lane A, A4). One row per transaction under a person scope: a row is in
 * when it is the person's and not wholly given away, or a part is theirs; its amount is their share.
 */
describe('v1.63.0: a person filter and a split part set to someone else', () => {
  it('a household viewer filtering Sam sees his share of the shared charge, the whole amount beside it', () => {
    const fx = buildSplitPersonFixture();
    current = fx.t;
    const page = listTransactions({ attributedUserId: fx.sam }, fx.admin);
    expect(page.rows.map((row) => [row.rawDescription, row.amountCents, row.parentAmountCents, row.partial])).toEqual([
      ['FUEL STOP 12', -6130, -6130, false],
      ['MAPLE GROCER', -4000, -15000, true],
    ]);
    expect(page.outCents).toBe(-10130);
    // Household reads the whole charge, untouched.
    const all = listTransactions({}, fx.admin);
    expect(all.rows.map((row) => [row.rawDescription, row.amountCents, row.partial])).toEqual([
      ['FUEL STOP 12', -6130, false],
      ['MAPLE GROCER', -15000, false],
    ]);
    expect(all.outCents).toBe(-21130);
    expect(listTransactions({ attributedUserId: 'unattributed' }, fx.admin).rows.map((row) => [row.rawDescription, row.amountCents])).toEqual([
      ['MAPLE GROCER', -3000],
    ]);
  });

  it('a category filter under a person keeps only the rows whose part in that category is theirs', () => {
    const fx = buildSplitPersonFixture();
    current = fx.t;
    expect(listTransactions({ categoryId: fx.groceries, attributedUserId: fx.sam }, fx.admin).rows).toEqual([]);
    expect(listTransactions({ categoryId: fx.dining, attributedUserId: fx.sam }, fx.admin).rows.map((row) => row.id)).toEqual([fx.maple]);
    expect(listTransactions({ categoryId: fx.groceries, attributedUserId: fx.alex }, fx.admin).rows.map((row) => row.id)).toEqual([fx.maple]);
  });

  it('with every part following, the person filter reads exactly what v1.62.0 gave', () => {
    const fx = buildSplitPersonFixture({ allFollow: true });
    current = fx.t;
    const alex = listTransactions({ attributedUserId: fx.alex }, fx.admin);
    expect(alex.rows.map((row) => [row.id, row.amountCents])).toEqual([[fx.maple, -15000]]);
    expect(alex.outCents).toBe(-15000);
    expect(listTransactions({ attributedUserId: fx.sam }, fx.admin).rows.map((row) => [row.id, row.amountCents])).toEqual([[fx.fuel, -6130]]);
  });
});
