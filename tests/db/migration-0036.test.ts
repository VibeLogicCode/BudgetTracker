import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '@/db/client';
import { writeHousehold } from '../helpers/household-2-0-1';

const DRIZZLE = path.join(process.cwd(), 'drizzle');

const undo: (() => void)[] = [];
afterEach(() => {
  for (const step of undo.splice(0).reverse()) step();
});

/** The 2.0.1 household before and after this version opens it. */
function upgraded() {
  const { file, cleanup } = writeHousehold();
  undo.push(cleanup);
  const old = new BetterSqlite3(file, { readonly: true });
  const all = (text: string) => old.prepare(text).all() as Record<string, unknown>[];
  const before = {
    splits: all('select * from transaction_splits order by id'),
    rows: all('select * from transactions order by id'),
    payments: all('select * from loan_payments order by id'),
    items: all('select * from warranty_items order by id'),
  };
  old.close();
  const { sqlite } = openDatabase(file);
  undo.push(() => sqlite.close());
  return { before, sqlite };
}

/** drizzle/0036_part_of_a_loan.sql (v2.1.0). */
describe('0036: the migration records itself', () => {
  it('sits immediately after 0035 in the journal', () => {
    const journal = JSON.parse(fs.readFileSync(path.join(DRIZZLE, 'meta/_journal.json'), 'utf8')) as { entries: { idx: number; tag: string; when: number }[] };
    const at = (idx: number) => journal.entries.find((entry) => entry.idx === idx);
    expect(at(36)).toMatchObject({ tag: '0036_part_of_a_loan', when: at(35)!.when + 86_400_000 });
  });
});

describe('0036: the parts of an existing household', () => {
  it('are all there, under their own ids, on no loan', () => {
    const { before, sqlite } = upgraded();
    expect(before.splits.length).toBeGreaterThan(5);
    expect(sqlite.prepare('select * from transaction_splits order by id').all()).toEqual(before.splits.map((part) => ({ ...part, loan_item_id: null })));
    expect(sqlite.prepare('select * from loan_payments order by id').all()).toEqual(before.payments.map((row) => ({ ...row, after_balance: 0 })));
    expect(sqlite.prepare('select * from warranty_items order by id').all()).toEqual(before.items);
  });

  it('go on under the next free id', () => {
    const { before, sqlite } = upgraded();
    const top = Math.max(...before.splits.map((part) => part.id as number));
    const { id } = sqlite.prepare("insert into transaction_splits (txn_id, amount_cents, created_at) values (1, 5, '2026-03-20') returning id").get() as { id: number };
    expect(id).toBe(top + 1);
  });

  it('keep every check, index and foreign key, and gain the two the loan needs', () => {
    const { sqlite: s } = upgraded();
    const columns = s.pragma('table_info(transaction_splits)') as { name: string; notnull: number; dflt_value: string | null }[];
    expect(columns.map((column) => [column.name, column.notnull])).toEqual([
      ['id', 1], ['txn_id', 1], ['category_id', 0], ['amount_cents', 1], ['note', 0], ['created_at', 1], ['person_set', 1], ['attributed_user_id', 0], ['loan_item_id', 0],
    ]);
    const keys = s.pragma('foreign_key_list(transaction_splits)') as { table: string; from: string; on_delete: string }[];
    expect(keys.map((key) => [key.from, key.table, key.on_delete]).sort()).toEqual([
      ['attributed_user_id', 'users', 'NO ACTION'],
      ['category_id', 'categories', 'NO ACTION'],
      ['loan_item_id', 'warranty_items', 'SET NULL'],
      ['txn_id', 'transactions', 'CASCADE'],
    ]);
    const indexes = s.prepare("select name, sql from sqlite_master where type = 'index' and tbl_name = 'transaction_splits' order by name").all() as { name: string; sql: string }[];
    expect(indexes.map((index) => index.name)).toEqual(['transaction_splits_category_idx', 'transaction_splits_loan_idx', 'transaction_splits_person_idx', 'transaction_splits_txn_idx']);
    expect(indexes.find((index) => index.name === 'transaction_splits_person_idx')?.sql).toMatch(/WHERE `person_set` = 1$/);
    expect(indexes.find((index) => index.name === 'transaction_splits_loan_idx')?.sql).toMatch(/WHERE `loan_item_id` IS NOT NULL$/);
    const put = (values: string) => () => s.exec(`insert into transaction_splits (txn_id, category_id, amount_cents, created_at, person_set, loan_item_id) values ${values}`);
    expect(put("(1, null, 0, '2026-03-20', 0, null)")).toThrow(/CHECK/);
    expect(put("(1, null, 5, '2026-03-20', 2, null)")).toThrow(/CHECK/);
    expect(put("(1, 9999, 5, '2026-03-20', 0, null)")).toThrow(/FOREIGN KEY/);
    expect(put("(1, null, 5, '2026-03-20', 0, 9999)")).toThrow(/FOREIGN KEY/);
    expect(s.pragma('foreign_key_check')).toEqual([]);
    expect(s.prepare("select count(*) as c from sqlite_master where name like '__new%'").get()).toEqual({ c: 0 });
  });

  it('leave a loan that is deleted, and go with their transaction', () => {
    const { sqlite: s } = upgraded();
    s.exec("insert into transaction_splits (id, txn_id, amount_cents, created_at, loan_item_id) values (900, 1, 5, '2026-03-20', 5), (901, 2, 5, '2026-03-20', null)");
    s.exec('delete from warranty_items where id = 5');
    expect(s.prepare('select loan_item_id as loan from transaction_splits where id = 900').get()).toEqual({ loan: null });
    s.exec('delete from transactions where id = 2');
    expect(s.prepare('select id from transaction_splits where id = 901').get()).toBeUndefined();
  });
});

describe('0036: names the app gave a purchase on a loan', () => {
  it('read the right way round for a loan the household owes, and nothing else changes', () => {
    const { before, sqlite } = upgraded();
    const names = (rows: Record<string, unknown>[]) => [...new Set(rows.filter((row) => row.display_source === 'loan').map((row) => row.display_description as string))].sort();
    expect(names(before.rows)).toEqual([
      'Loan to Bike money', 'Loan to Family loan', 'Loan to Lent to Riley', 'Loan to Line of credit', 'Loan to Work expenses',
      'Repayment from Car loan', 'Repayment from Lent to Riley', 'Repayment from Line of credit', 'Repayment from Tool loan', 'Repayment from Work expenses',
    ]);
    const after = sqlite.prepare('select * from transactions order by id').all() as Record<string, unknown>[];
    expect(names(after)).toEqual([
      // 0036 says "Loan from", and 0037 then says "Borrowed from".
      'Borrowed from Family loan', 'Borrowed from Line of credit', 'Loan to Bike money', 'Loan to Lent to Riley', 'Loan to Work expenses',
      'Payment to Car loan', 'Payment to Line of credit', 'Payment to Tool loan', 'Repayment from Lent to Riley', 'Repayment from Work expenses',
    ]);
    expect(after.map((row) => ({ ...row, display_description: null }))).toEqual(before.rows.map((row) => ({ ...row, display_description: null })));
  });

  it('are left alone when a person typed them, or when the wording is not exactly the app\'s', () => {
    const { file, cleanup } = writeHousehold();
    undo.push(cleanup);
    const old = new BetterSqlite3(file);
    const typed = (old.prepare("select id from transactions where display_description = 'Repayment from Car loan'").get() as { id: number }).id;
    old.prepare("update transactions set display_source = 'manual' where id = ?").run(typed);
    // Labelled before the loan got the name it has now.
    old.prepare("update transactions set display_description = 'Repayment from Old name', display_source = 'loan' where id = 6").run();
    old.close();
    const { sqlite } = openDatabase(file);
    undo.push(() => sqlite.close());
    expect(sqlite.prepare('select display_description as name from transactions where id = ?').get(typed)).toEqual({ name: 'Repayment from Car loan' });
    expect(sqlite.prepare("select count(*) as c from transactions where display_description = 'Repayment from Old name'").get()).toEqual({ c: 1 });
  });
});
