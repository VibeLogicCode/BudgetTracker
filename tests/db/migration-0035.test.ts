import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { getDb, openDatabase } from '@/db/client';
import { transactions } from '@/db/schema';
import { REVIEW_WHERE } from '@/lib/categorize/engine';
import { sql } from 'drizzle-orm';
import { createSeededTestDb, type TestDb } from '../helpers/db';

const REAL_MIGRATIONS_DIR = path.join(process.cwd(), 'drizzle');

let current: TestDb | null = null;
const tempDirs: string[] = [];
afterEach(() => {
  current?.cleanup();
  current = null;
  delete process.env.BUDGET_MIGRATIONS_DIR;
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** drizzle/0035_redesign.sql (v2.0.0). */
describe('0035: the migration records itself', () => {
  it('sits immediately after 0034 in the journal', () => {
    const journal = JSON.parse(fs.readFileSync(path.join(REAL_MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string; when: number }[];
    };
    expect(journal.entries.find((row) => row.tag === '0035_redesign')).toMatchObject({ idx: 35, when: 1759017600000 });
    const idxs = journal.entries.map((entry) => entry.idx).sort((a, b) => a - b);
    expect(idxs.indexOf(35)).toBe(idxs.indexOf(34) + 1);
    const when = (idx: number) => journal.entries.find((entry) => entry.idx === idx)!.when;
    expect(when(35)).toBe(when(34) + 86_400_000);
  });
});

/** A database migrated to 0034 and no further, and the staged migrations folder that got it there. */
function buildPre0035Db(): { file: string; stageDir: string } {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-tracker-0035-migrations-'));
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-tracker-0035-db-'));
  tempDirs.push(stageDir, dbDir);
  const journal = JSON.parse(fs.readFileSync(path.join(REAL_MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8')) as {
    entries: { idx: number; tag: string }[];
  };
  const kept = journal.entries.filter((entry) => entry.idx <= 34);
  for (const entry of kept) fs.copyFileSync(path.join(REAL_MIGRATIONS_DIR, `${entry.tag}.sql`), path.join(stageDir, `${entry.tag}.sql`));
  fs.mkdirSync(path.join(stageDir, 'meta'));
  fs.writeFileSync(path.join(stageDir, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: kept }));
  return { file: path.join(dbDir, 'budget.db'), stageDir };
}

const INDEX_SQL = "select sql from sqlite_master where type = 'index' and name = 'transactions_review_idx'";
/** The predicate in one spelling: no quotes round names, no table prefix, one space, lower case. */
const plain = (text: string) =>
  text.replace(/"transactions"\./g, '').replace(/[`"]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

describe('0035: an existing install', () => {
  it('keeps every row and rule, marks nothing new and rebuilds the review index', () => {
    const { file, stageDir } = buildPre0035Db();
    process.env.BUDGET_MIGRATIONS_DIR = stageDir;
    const staged = openDatabase(file);
    const s = staged.sqlite;
    expect((s.prepare(INDEX_SQL).get() as { sql: string }).sql).not.toContain('new_store');
    s.exec(`
      insert into users (id, name, username, password_hash, role, created_at) values (1, 'Alex', 'alex', 'h', 'admin', '2026-03-01T00:00:00.000Z');
      insert into accounts (id, name, institution, type, is_active, created_at) values (1, 'Joint Chequing', 'Maple Bank', 'chequing', 1, '2026-03-01T00:00:00.000Z');
      insert into categories (id, name, sort_order) values (1, 'Groceries', 1);
    `);
    const insertTxn = s.prepare(
      `insert into transactions (id, account_id, date, raw_description, normalized_merchant, amount_cents, category_id, categorization_source, confidence, is_transfer, notes, created_by, created_at, updated_at)
       values (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '2026-03-09T00:00:00.000Z', '2026-03-09T00:00:00.000Z')`,
    );
    insertTxn.run(1, '2026-03-02', 'MAPLE GROCER 12', 'MAPLE GROCER', -4217, 1, 'rule', null, 0, null);
    insertTxn.run(2, '2026-03-03', 'CORNER BISTRO', 'CORNER BISTRO', -1805, null, 'none', null, 0, 'lunch');
    insertTxn.run(3, '2026-03-04', 'PINE BAKERY', 'PINE BAKERY', -640, 1, 'bayes', 2.5, 0, null);
    insertTxn.run(4, '2026-03-05', 'TD VISA PAYMENT', 'TD VISA PAYMENT', -9000, null, 'none', null, 1, null);
    const insertRule = s.prepare(
      `insert into merchant_rules (id, pattern, match_type, rule_kind, category_id, rename_to, created_by, hit_count, created_at)
       values (?, ?, ?, ?, ?, ?, 1, ?, '2026-03-01T00:00:00.000Z')`,
    );
    insertRule.run(1, 'MAPLE GROCER', 'exact', 'category', 1, null, 4);
    insertRule.run(2, 'E-TRANSFER', 'contains', 'always_ask', null, null, 0);
    insertRule.run(3, 'CORNER', 'contains', 'rename', null, 'Corner Bistro', 0);
    s.exec(`insert into settings (key, value) values ('bulk_undo:1', '{}'), ('bulk_undone', 'kept'), ('month_checkin', 'on')`);
    const rowsBefore = s.prepare('select * from transactions order by id').all();
    const rulesBefore = s.prepare('select * from merchant_rules order by id').all();
    s.close();

    delete process.env.BUDGET_MIGRATIONS_DIR;
    const upgraded = openDatabase(file);
    try {
      const u = upgraded.sqlite;
      expect(u.prepare('select * from transactions order by id').all()).toEqual(rowsBefore.map((row) => ({ ...(row as object), new_store: 0 })));
      expect(u.prepare('select * from merchant_rules order by id').all()).toEqual(
        rulesBefore.map((row) => ({ ...(row as object), corrections: 0, switched_from: null })),
      );
      expect(u.prepare('select count(*) as c from changes').get()).toEqual({ c: 0 });
      expect(u.prepare('select count(*) as c from change_rows').get()).toEqual({ c: 0 });
      // The old one-record undo is gone; nothing else in settings is.
      expect(u.prepare("select key from settings where key in ('bulk_undo:1', 'bulk_undone', 'month_checkin') order by key").all()).toEqual([
        { key: 'bulk_undone' },
        { key: 'month_checkin' },
      ]);
      expect((u.prepare(INDEX_SQL).get() as { sql: string }).sql).toContain('new_store = 1');
    } finally {
      upgraded.sqlite.close();
    }
  });
});

describe('0035: the review count reads the index', () => {
  it('the live index predicate is the first terms of REVIEW_WHERE, word for word', () => {
    current = createSeededTestDb();
    const live = plain((current.sqlite.prepare(INDEX_SQL).get() as { sql: string }).sql);
    const predicate = live.slice(live.indexOf(' where ') + ' where '.length);
    const where = plain(new SQLiteSyncDialect().sqlToQuery(sql`${REVIEW_WHERE}`).sql).replace(/^\(/, '');
    expect(predicate).toBe("is_transfer = 0 and (category_id is null or categorization_source = 'bayes' or new_store = 1)");
    expect(where.startsWith(`${predicate} and not exists`)).toBe(true);
  });

  it('explain query plan names transactions_review_idx for the count', () => {
    current = createSeededTestDb();
    const query = getDb()
      .select({ c: sql<number>`count(*)` })
      .from(transactions)
      .where(REVIEW_WHERE)
      .toSQL();
    const plan = (current.sqlite.prepare(`explain query plan ${query.sql}`).all(...query.params) as { detail: string }[])
      .map((row) => row.detail)
      .join('\n');
    expect(plan).toMatch(/USING (COVERING )?INDEX transactions_review_idx/);
  });
});

describe('0035: the record of changes', () => {
  it('drops the row links with the change, and with the transaction', () => {
    current = createSeededTestDb();
    const s = current.sqlite;
    s.exec(`
      insert into users (id, name, username, password_hash, role, created_at) values (1, 'Alex', 'alex', 'h', 'admin', '2026-03-01T00:00:00.000Z');
      insert into accounts (id, name, institution, type, is_active, created_at) values (1, 'Joint Chequing', 'Maple Bank', 'chequing', 1, '2026-03-01T00:00:00.000Z');
    `);
    const insertTxn = s.prepare(
      `insert into transactions (id, account_id, date, raw_description, normalized_merchant, amount_cents, created_by, created_at, updated_at)
       values (?, 1, '2026-03-02', 'MAPLE GROCER', 'MAPLE GROCER', -100, 1, '2026-03-02', '2026-03-02')`,
    );
    insertTxn.run(1);
    insertTxn.run(2);
    s.exec(`
      insert into changes (id, user_id, at, kind, label) values (1, 1, '2026-03-09T00:00:00.000Z', 'edit', 'One'), (2, 1, '2026-03-09T00:00:00.000Z', 'edit', 'Two');
      insert into change_rows (change_id, txn_id) values (1, 1), (1, 2), (2, 2);
    `);
    s.exec('delete from transactions where id = 2');
    expect(s.prepare('select change_id, txn_id from change_rows order by change_id').all()).toEqual([{ change_id: 1, txn_id: 1 }]);
    s.exec('delete from changes where id = 1');
    expect(s.prepare('select count(*) as c from change_rows').get()).toEqual({ c: 0 });
  });

  it('a category deleted later empties switched_from and keeps the rule', () => {
    current = createSeededTestDb();
    const s = current.sqlite;
    s.exec(`
      insert into categories (id, name, sort_order) values (900, 'Hobby', 900);
      insert into merchant_rules (pattern, match_type, rule_kind, switched_from, created_at) values ('MAPLE GROCER', 'exact', 'always_ask', 900, '2026-03-01');
      delete from categories where id = 900;
    `);
    expect(s.prepare('select pattern, corrections, switched_from from merchant_rules').all()).toEqual([
      { pattern: 'MAPLE GROCER', corrections: 0, switched_from: null },
    ]);
  });
});
