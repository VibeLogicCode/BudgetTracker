import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { setAsideRows } from '@/db/schema';
import { categoryIdByName, createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../../helpers/db';
import { UNDO_EXPIRED_ERROR, UNDO_NOTHING_ERROR, UNDO_STALE_ERROR, undoChanges } from '@/lib/changes';
import { runEngine } from '@/lib/categorize/engine';
import { upsertRuleFromCorrection } from '@/lib/categorize/rules';
import { commitImport, undoImport } from '@/lib/import/commit';
import { computeRowHashes } from '@/lib/import/dedup';
import { resetImportHooks } from '@/lib/import/hooks';
import {
  dismissSetAsideRow,
  forgetKeptDuplicates,
  listWaitingSetAside,
  releaseSetAsideRow,
  undoDismissSetAsideRow,
  undoReleaseSetAsideRow,
  waitingSetAsideCount,
} from '@/lib/import/set-aside';
import { fileReview } from '@/lib/review';
import { editRows } from '@/lib/row-edits';
import { createManualTransaction, deleteTransaction } from '@/lib/transactions';
import { NOT_YOURS_ERROR, type Viewer } from '@/lib/auth/viewer';

let current: TestDb | null = null;
beforeEach(() => resetImportHooks());
afterEach(() => {
  current?.cleanup();
  current = null;
});

const AT = new Date('2026-03-12T15:00:00.000Z');

function csvRows(accountId: number, input: { date: string; description?: string; amountCents?: number }[]) {
  return computeRowHashes(
    accountId,
    input.map((row, index) => ({
      rowIndex: index,
      rawDate: row.date,
      date: row.date,
      rawDescription: row.description ?? 'MAPLE GROCER',
      amountCents: row.amountCents ?? -4217,
      balanceCents: null,
      cells: [],
    })),
  );
}

function setup() {
  current = createSeededTestDb();
  const alex = insertTestUser(current.db, { name: 'Alex', username: 'alex', role: 'admin' });
  const sam = insertTestUser(current.db, { name: 'Sam', username: 'sam', role: 'member' });
  const account = insertTestAccount(current.db, { name: 'Joint chequing', ownerUserId: alex });
  const admin: Viewer = { id: alex, role: 'admin', visibility: 'household' };
  const member: Viewer = { id: sam, role: 'member', visibility: 'household' };
  const selfViewer: Viewer = { id: sam, role: 'member', visibility: 'self' };
  const t = current;
  const handTyped = (date: string, person = alex) =>
    createManualTransaction({
      accountId: account,
      date,
      description: 'MAPLE GROCER',
      amountCents: -4217,
      categoryId: null,
      attributedUserId: person,
      userId: alex,
      actorRole: 'admin',
    });
  const count = (sql: string, ...params: unknown[]) => (t.sqlite.prepare(sql).get(...params) as { c: number }).c;
  return { t, alex, sam, account, admin, member, selfViewer, handTyped, count };
}

/** Hand-typed MAPLE GROCER on 03-09, then a statement row for it on 03-10 committed with no choice: held. */
function heldRow(s: ReturnType<typeof setup>, over: { person?: number } = {}) {
  const typed = s.handTyped('2026-03-09', over.person);
  const result = commitImport({
    accountId: s.account,
    profileId: null,
    filename: 'march.csv',
    importedBy: s.alex,
    rows: csvRows(s.account, [{ date: '2026-03-10' }]),
    errors: [],
    origin: 'csv',
    at: AT,
  });
  expect(result.rowsHeld).toBe(1);
  return { typed, result, recordId: result.heldIds[0] };
}

describe('releaseSetAsideRow (Keep both)', () => {
  it('writes what a direct import would have written, and counts it in its import', () => {
    const s = setup();
    const groceries = categoryIdByName(s.t.db, 'Groceries');
    upsertRuleFromCorrection({
      pattern: 'MAPLE GROCER', matchType: 'exact', ruleKind: 'category', categoryId: groceries,
      createdBy: s.alex, actorRole: 'admin',
    });
    upsertRuleFromCorrection({
      pattern: 'MAPLE GROCER', matchType: 'exact', ruleKind: 'attribution', categoryId: null,
      attributedUserId: s.sam, createdBy: s.alex, actorRole: 'admin',
    });
    const { result, recordId } = heldRow(s);

    // The same row imported straight into an account with nothing to match it.
    const control = insertTestAccount(s.t.db, { name: 'Spare chequing', ownerUserId: s.alex });
    const direct = commitImport({
      accountId: control,
      profileId: null,
      filename: 'control.csv',
      importedBy: s.alex,
      rows: csvRows(control, [{ date: '2026-03-10' }]),
      errors: [],
      origin: 'csv',
      at: AT,
    });
    runEngine(direct.insertedTransactionIds);

    const released = releaseSetAsideRow({ id: recordId, userId: s.alex, viewer: s.admin, at: AT });
    if (!('ok' in released)) throw new Error(released.error);

    const columns = `attributed_user_id, date, raw_description, normalized_merchant, amount_cents, category_id,
      categorization_source, is_transfer, hash_version, origin, created_by`;
    const kept = s.t.sqlite.prepare(`select ${columns}, dedup_hash, import_id from transactions where id = ?`).get(released.transactionId) as Record<string, unknown>;
    const imported = s.t.sqlite.prepare(`select ${columns} from transactions where id = ?`).get(direct.insertedTransactionIds[0]);
    expect({ ...kept, dedup_hash: undefined, import_id: undefined }).toEqual({ ...(imported as object), dedup_hash: undefined, import_id: undefined });
    expect(kept).toMatchObject({ attributed_user_id: s.sam, category_id: groceries, categorization_source: 'rule', origin: 'csv' });
    expect(kept.dedup_hash).toBe(csvRows(s.account, [{ date: '2026-03-10' }])[0].dedupHash);
    expect(kept.import_id).toBe(result.importId);

    expect(s.count('select rows_added as c from imports where id = ?', result.importId)).toBe(1);
    expect(s.count('select count(*) as c from transaction_imports where import_id = ? and transaction_id = ?', result.importId, released.transactionId)).toBe(1);
    expect(s.count('select count(*) as c from set_aside_rows')).toBe(0);
  });

  it('fails the second time', () => {
    const s = setup();
    const { recordId } = heldRow(s);
    expect(releaseSetAsideRow({ id: recordId, userId: s.alex, viewer: s.admin, at: AT })).toMatchObject({ ok: true });
    expect(releaseSetAsideRow({ id: recordId, userId: s.alex, viewer: s.admin, at: AT })).toEqual({
      error: 'That row has already been decided.',
    });
    expect(s.count(`select count(*) as c from transactions where raw_description = 'MAPLE GROCER'`)).toBe(2);
  });

  it('is refused to a self-scoped viewer, and allowed to a member on another person’s row', () => {
    const s = setup();
    const { recordId } = heldRow(s);
    expect(releaseSetAsideRow({ id: recordId, userId: s.sam, viewer: s.selfViewer, at: AT })).toHaveProperty('error');
    expect(s.count('select count(*) as c from set_aside_rows')).toBe(1);
    expect(releaseSetAsideRow({ id: recordId, userId: s.sam, viewer: s.member, at: AT })).toMatchObject({ ok: true });
  });

  it('writes one audit row', () => {
    const s = setup();
    const { recordId } = heldRow(s);
    releaseSetAsideRow({ id: recordId, userId: s.alex, viewer: s.admin, at: AT });
    expect(s.t.sqlite.prepare('select action, entity, entity_id, detail, user_id from audit_log').all()).toEqual([
      { action: 'keep_duplicate', entity: 'set_aside_rows', entity_id: recordId, detail: 'MAPLE GROCER -42.17 on 2026-03-10', user_id: s.alex },
    ]);
  });
});

describe('dismissSetAsideRow (Delete this one)', () => {
  it('leaves the row out, links an imported candidate to the import, and writes one audit row', () => {
    const s = setup();
    // The candidate is a SimpleFIN row this time, and the held row comes from a CSV.
    const synced = commitImport({
      accountId: s.account,
      profileId: null,
      filename: 'simplefin 2026-03-09 09:15',
      importedBy: s.alex,
      rows: [{ ...csvRows(s.account, [{ date: '2026-03-09' }])[0], dedupHash: '', externalId: 'sf-txn-1' }],
      errors: [],
      origin: 'simplefin',
      at: AT,
    });
    const statement = commitImport({
      accountId: s.account,
      profileId: null,
      filename: 'march.csv',
      importedBy: s.alex,
      rows: csvRows(s.account, [{ date: '2026-03-10' }]),
      errors: [],
      origin: 'csv',
      at: AT,
    });
    expect(statement.rowsHeld).toBe(1);

    expect(dismissSetAsideRow({ id: statement.heldIds[0], userId: s.alex, viewer: s.admin, at: AT })).toEqual({ ok: true });
    expect(s.t.sqlite.prepare('select state, decided_by, decided_at from set_aside_rows').get()).toEqual({
      state: 'dismissed',
      decided_by: s.alex,
      decided_at: AT.toISOString(),
    });
    expect(
      s.count('select count(*) as c from transaction_imports where import_id = ? and transaction_id = ?', statement.importId, synced.insertedTransactionIds[0]),
    ).toBe(1);
    expect(s.t.sqlite.prepare('select action, entity, entity_id, detail from audit_log').all()).toEqual([
      { action: 'dismiss_duplicate', entity: 'set_aside_rows', entity_id: statement.heldIds[0], detail: 'MAPLE GROCER -42.17 on 2026-03-10' },
    ]);
  });

  it('never links a hand-typed candidate', () => {
    const s = setup();
    const { typed, recordId } = heldRow(s);
    expect(dismissSetAsideRow({ id: recordId, userId: s.alex, viewer: s.admin, at: AT })).toEqual({ ok: true });
    expect(s.count('select count(*) as c from transaction_imports where transaction_id = ?', typed)).toBe(0);
  });

  it('is refused to a self-scoped viewer, and to a member on Sam’s row when the member is not Sam', () => {
    const s = setup();
    const taylor = insertTestUser(s.t.db, { name: 'Taylor', username: 'taylor', role: 'member' });
    const otherMember: Viewer = { id: taylor, role: 'member', visibility: 'household' };
    // The account belongs to Sam this time, so the held row is Sam's.
    s.t.sqlite.prepare('update accounts set owner_user_id = ? where id = ?').run(s.sam, s.account);
    const { recordId } = heldRow(s, { person: s.sam });
    expect(s.t.sqlite.prepare('select attributed_user_id as a from set_aside_rows').get()).toEqual({ a: s.sam });

    expect(dismissSetAsideRow({ id: recordId, userId: s.sam, viewer: s.selfViewer, at: AT })).toHaveProperty('error');
    expect(dismissSetAsideRow({ id: recordId, userId: taylor, viewer: otherMember, at: AT })).toEqual({
      error: 'That belongs to someone else in the household.',
    });
    expect(s.count(`select count(*) as c from set_aside_rows where state = 'waiting'`)).toBe(1);
    // Keep both is any household viewer's to press.
    expect(releaseSetAsideRow({ id: recordId, userId: taylor, viewer: otherMember, at: AT })).toMatchObject({ ok: true });
  });
});

const after = (minutes: number, seconds = 0) => new Date(AT.getTime() + (minutes * 60 + seconds) * 1000);

/** Every table but the audit log, whose lines stay, and the counters SQLite keeps for itself. */
function everything(s: ReturnType<typeof setup>): Record<string, unknown[]> {
  const tables = s.t.sqlite
    .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name <> 'audit_log'")
    .all() as { name: string }[];
  return Object.fromEntries(tables.map(({ name }) => [name, s.t.sqlite.prepare(`select * from "${name}"`).all()]));
}

function importAgain(s: ReturnType<typeof setup>, filename: string) {
  return commitImport({
    accountId: s.account,
    profileId: null,
    filename,
    importedBy: s.alex,
    rows: csvRows(s.account, [{ date: '2026-03-10' }]),
    errors: [],
    origin: 'csv',
    at: after(20),
  });
}

describe('undoReleaseSetAsideRow (Undo after Keep both)', () => {
  function kept(s: ReturnType<typeof setup>, id: number): number {
    const released = releaseSetAsideRow({ id, userId: s.alex, viewer: s.admin, at: AT });
    if (!('ok' in released)) throw new Error(released.error);
    return released.transactionId;
  }

  it('takes the purchase out again and leaves everything as it was, for later imports too', () => {
    const s = setup();
    const { recordId } = heldRow(s);
    const before = everything(s);
    kept(s, recordId);
    expect(undoReleaseSetAsideRow({ id: recordId, viewer: s.admin, at: after(15) })).toEqual({ ok: true });
    expect(everything(s)).toEqual(before);
    expect(s.t.sqlite.prepare('select action, entity, entity_id, detail from audit_log order by id desc limit 1').get()).toEqual({
      action: 'undo_bulk_action',
      entity: 'set_aside_rows',
      entity_id: recordId,
      detail: 'Undid: kept both, MAPLE GROCER -42.17 on 2026-03-10',
    });
    expect(importAgain(s, 'march again.csv')).toMatchObject({ rowsAdded: 0, rowsHeld: 0, rowsSetAside: 1 });
    expect(undoReleaseSetAsideRow({ id: recordId, viewer: s.admin, at: AT })).toEqual({ error: UNDO_NOTHING_ERROR });
  });

  it('gives back the loan payment the purchase made', () => {
    const s = setup();
    const one = (query: string, ...values: unknown[]) => (s.t.sqlite.prepare(`${query} returning id`).get(...values) as { id: number }).id;
    const type = one("insert into warranty_item_types (name, is_subscription, kind, created_at) values ('Car loan type', 0, 'loan', '2026-01-01')");
    const loan = one(
      `insert into warranty_items (name, purchase_date, is_lifetime, owner_user_id, type_id, current_balance_cents, created_at, updated_at)
       values ('Car loan', '2026-01-01', 0, ?, ?, 900000, '2026-01-01', '2026-01-01')`,
      s.alex,
      type,
    );
    const { recordId } = heldRow(s);
    one("insert into loan_matcher_rules (item_id, merchant_contains, created_at, updated_at) values (?, 'MAPLE GROCER', '2026-01-01', '2026-01-01')", loan);
    const balance = () => s.t.sqlite.prepare('select current_balance_cents as c from warranty_items where id = ?').get(loan);
    const was = balance();
    kept(s, recordId);
    expect(s.count('select count(*) as c from loan_payments')).toBe(1);
    expect(balance()).not.toEqual(was);
    expect(undoReleaseSetAsideRow({ id: recordId, viewer: s.admin, at: AT })).toEqual({ ok: true });
    expect(s.count('select count(*) as c from loan_payments')).toBe(0);
    expect(balance()).toEqual(was);
  });

  it('refuses when the purchase was changed or deleted since, writing nothing', () => {
    const s = setup();
    const { recordId } = heldRow(s);
    const id = kept(s, recordId);
    expect(editRows({ viewer: s.admin, rowIds: [id], edit: { personId: s.sam }, at: after(1) })).toMatchObject({ ok: true });
    const now = everything(s);
    expect(undoReleaseSetAsideRow({ id: recordId, viewer: s.admin, at: after(2) })).toEqual({ error: UNDO_STALE_ERROR });
    expect(everything(s)).toEqual(now);
    deleteTransaction({ txnId: id, userId: s.alex, viewer: s.admin, at: after(3) });
    expect(undoReleaseSetAsideRow({ id: recordId, viewer: s.admin, at: after(4) })).toEqual({ error: UNDO_STALE_ERROR });
  });

  it('works again once that change was undone', () => {
    const s = setup();
    const { recordId } = heldRow(s);
    const id = kept(s, recordId);
    const groceries = categoryIdByName(s.t.db, 'Groceries');
    const filed = fileReview({ viewer: s.admin, items: [{ rowIds: [id], categoryId: groceries, nextTime: 'file' }], at: after(1) });
    if (!filed.ok) throw new Error(filed.error);
    expect(undoReleaseSetAsideRow({ id: recordId, viewer: s.admin, at: after(2) })).toEqual({ error: UNDO_STALE_ERROR });
    expect(undoChanges({ viewer: s.admin, changeIds: filed.changeIds, now: after(3) })).toMatchObject({ ok: true });
    expect(undoReleaseSetAsideRow({ id: recordId, viewer: s.admin, at: after(4) })).toEqual({ ok: true });
  });

  it('is for whoever answered, for 15 minutes', () => {
    const s = setup();
    const { recordId } = heldRow(s);
    kept(s, recordId);
    const now = everything(s);
    expect(undoReleaseSetAsideRow({ id: recordId, viewer: s.selfViewer, at: AT })).toHaveProperty('error');
    expect(undoReleaseSetAsideRow({ id: recordId, viewer: s.member, at: AT })).toEqual({ error: NOT_YOURS_ERROR });
    expect(undoReleaseSetAsideRow({ id: recordId, viewer: s.admin, at: after(15, 1) })).toEqual({ error: UNDO_EXPIRED_ERROR });
    expect(everything(s)).toEqual(now);
  });

  it('puts back a row whose match was deleted meanwhile without its match', () => {
    const s = setup();
    const { typed, recordId } = heldRow(s);
    kept(s, recordId);
    deleteTransaction({ txnId: typed, userId: s.alex, viewer: s.admin, at: after(1) });
    expect(undoReleaseSetAsideRow({ id: recordId, viewer: s.admin, at: after(2) })).toEqual({ ok: true });
    expect(listWaitingSetAside(s.admin)).toMatchObject([{ id: recordId, candidate: null }]);
  });

  it('forgets what it kept for Undo once the 15 minutes are over', () => {
    const s = setup();
    const { recordId } = heldRow(s);
    const remembered = () => s.count("select count(*) as c from settings where key like 'kept_duplicate:%'");
    kept(s, recordId);
    forgetKeptDuplicates(after(15));
    expect(remembered()).toBe(1);
    forgetKeptDuplicates(after(16));
    expect(remembered()).toBe(0);
  });
});

describe('undoDismissSetAsideRow (Undo after Delete this one)', () => {
  /** A bank sync row on 03-09 and a statement row for it on 03-10, held. */
  function heldAgainstSync(s: ReturnType<typeof setup>) {
    const add = (filename: string, origin: 'simplefin' | 'csv', row: Parameters<typeof commitImport>[0]['rows'][number]) =>
      commitImport({ accountId: s.account, profileId: null, filename, importedBy: s.alex, rows: [row], errors: [], origin, at: AT });
    const synced = add('simplefin 2026-03-09 09:15', 'simplefin', {
      ...csvRows(s.account, [{ date: '2026-03-09' }])[0],
      dedupHash: '',
      externalId: 'sf-txn-1',
    });
    const statement = add('march.csv', 'csv', csvRows(s.account, [{ date: '2026-03-10' }])[0]);
    return { synced, statement, recordId: statement.heldIds[0] };
  }

  it('holds the row back again and leaves everything as it was', () => {
    const s = setup();
    const { recordId } = heldAgainstSync(s);
    const before = everything(s);
    dismissSetAsideRow({ id: recordId, userId: s.alex, viewer: s.admin, at: after(1) });
    expect(everything(s)).not.toEqual(before);
    expect(undoDismissSetAsideRow({ id: recordId, viewer: s.admin, at: after(16) })).toEqual({ ok: true });
    expect(everything(s)).toEqual(before);
    expect(s.t.sqlite.prepare('select action, entity, entity_id, detail from audit_log order by id desc limit 1').get()).toEqual({
      action: 'undo_bulk_action',
      entity: 'set_aside_rows',
      entity_id: recordId,
      detail: 'Undid: deleted a possible duplicate, MAPLE GROCER -42.17 on 2026-03-10',
    });
    expect(undoDismissSetAsideRow({ id: recordId, viewer: s.admin, at: after(16) })).toEqual({ error: UNDO_NOTHING_ERROR });
  });

  it('leaves a purchase tied to the only import it has left', () => {
    const s = setup();
    const { synced, statement, recordId } = heldAgainstSync(s);
    dismissSetAsideRow({ id: recordId, userId: s.alex, viewer: s.admin, at: after(1) });
    expect(undoImport(synced.importId)).toMatchObject({ deleted: 0, kept: 1 });
    expect(undoDismissSetAsideRow({ id: recordId, viewer: s.admin, at: after(2) })).toEqual({ ok: true });
    expect(s.t.sqlite.prepare('select import_id as id from transaction_imports').all()).toEqual([{ id: statement.importId }]);
  });

  it('is for whoever answered, for 15 minutes, and not for a deleted purchase', () => {
    const s = setup();
    const { synced, recordId } = heldAgainstSync(s);
    dismissSetAsideRow({ id: recordId, userId: s.alex, viewer: s.admin, at: AT });
    const now = everything(s);
    expect(undoDismissSetAsideRow({ id: recordId, viewer: s.selfViewer, at: AT })).toHaveProperty('error');
    expect(undoDismissSetAsideRow({ id: recordId, viewer: s.member, at: AT })).toEqual({ error: NOT_YOURS_ERROR });
    expect(undoDismissSetAsideRow({ id: recordId, viewer: s.admin, at: after(15, 1) })).toEqual({ error: UNDO_EXPIRED_ERROR });
    expect(everything(s)).toEqual(now);

    deleteTransaction({ txnId: synced.insertedTransactionIds[0], userId: s.alex, viewer: s.admin, at: AT });
    const { id } = s.t.sqlite.prepare("select id from set_aside_rows where reason = 'deleted'").get() as { id: number };
    expect(undoDismissSetAsideRow({ id, viewer: s.admin, at: AT })).toEqual({ error: UNDO_NOTHING_ERROR });
  });
});

describe('listWaitingSetAside and waitingSetAsideCount', () => {
  it('lists a held row with its candidate for the household, and nothing for a self-scoped viewer', () => {
    const s = setup();
    const { typed, result, recordId } = heldRow(s);
    expect(listWaitingSetAside(s.selfViewer)).toEqual([]);
    expect(listWaitingSetAside(s.admin)).toEqual([
      {
        id: recordId,
        accountId: s.account,
        accountName: 'Joint chequing',
        origin: 'csv',
        importId: result.importId,
        importFilename: 'march.csv',
        date: '2026-03-10',
        amountCents: -4217,
        rawDescription: 'MAPLE GROCER',
        attributedUserId: s.alex,
        personName: 'Alex',
        reason: 'possible_duplicate',
        createdAt: AT.toISOString(),
        candidate: { id: typed, date: '2026-03-09', description: 'MAPLE GROCER', amountCents: -4217, origin: 'manual', personName: 'Alex' },
      },
    ]);
    expect(waitingSetAsideCount()).toBe(1);
    // The count's own statement plans through the partial index, with nothing left to bind.
    const query = getDb().select({ c: sql<number>`count(*)` }).from(setAsideRows).where(sql`${setAsideRows.state} = 'waiting'`).toSQL();
    expect(query.params).toEqual([]);
    const plan = s.t.sqlite.prepare(`explain query plan ${query.sql}`).all() as { detail: string }[];
    expect(plan.map((row) => row.detail).join('\n')).toMatch(/USING (COVERING )?INDEX set_aside_rows_waiting_idx/);
  });
});
