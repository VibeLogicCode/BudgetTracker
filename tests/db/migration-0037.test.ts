import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '@/db/client';
import { writeHousehold } from '../helpers/household-2-0-1';

const undo: (() => void)[] = [];
afterEach(() => {
  for (const step of undo.splice(0).reverse()) step();
});

function upgraded(change: (old: BetterSqlite3.Database) => void = () => undefined) {
  const { file, cleanup } = writeHousehold();
  undo.push(cleanup);
  const writer = new BetterSqlite3(file);
  change(writer);
  writer.close();
  const old = new BetterSqlite3(file, { readonly: true });
  const all = (text: string) => old.prepare(text).all() as Record<string, unknown>[];
  const before = { payments: all('select * from loan_payments order by id'), balances: all('select * from loan_anchors order by id') };
  old.close();
  const { sqlite } = openDatabase(file);
  undo.push(() => sqlite.close());
  return { before, sqlite };
}

/** drizzle/0037_loan_history.sql (v2.3.0). */
describe('0037: a checked balance is a line in the history', () => {
  it('sits immediately after 0036 in the journal', () => {
    const journal = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'drizzle/meta/_journal.json'), 'utf8')) as { entries: { idx: number; tag: string; when: number }[] };
    const at = (idx: number) => journal.entries.find((entry) => entry.idx === idx);
    expect(at(37)).toMatchObject({ tag: '0037_loan_history', when: at(36)!.when + 86_400_000 });
  });

  it('keeps every payment and balance, each meaning what it meant', () => {
    const { before, sqlite } = upgraded();
    expect(before.payments.length).toBeGreaterThan(2);
    expect(before.balances.length).toBeGreaterThan(2);
    expect(sqlite.prepare('select * from loan_payments order by id').all()).toEqual(before.payments.map((row) => ({ ...row, after_balance: 0 })));
    expect(sqlite.prepare('select * from loan_anchors order by id').all()).toEqual(before.balances.map((row) => ({ ...row, leaves_out_interest: 0 })));
  });

  it('gives better names to the transactions the app named itself, and to no others', () => {
    const name = "update transactions set display_description = ?, display_source = ? where id = ?";
    const one = (old: BetterSqlite3.Database, direction: string, sign: string, skip = 0) =>
      old.prepare(`select t.id, w.id as loan, w.name from transactions t join loan_payments p on p.txn_id = t.id join warranty_items w on w.id = p.item_id
        where w.loan_direction = ? and t.amount_cents ${sign} 0 order by t.id limit 1 offset ${skip}`).get(direction) as { id: number; loan: number; name: string };
    let ids: number[] = [];
    const { sqlite } = upgraded((old) => {
      const back = one(old, 'lent', '>');
      old.prepare("update warranty_items set name = 'Loan to Riley' where id = ?").run(back.loan);
      old.prepare(name).run('Repayment from Loan to Riley', 'loan', back.id);
      const out = one(old, 'lent', '<');
      old.prepare(name).run('Loan to Loan to Riley', 'manual', out.id);
      const drawn = one(old, 'owed', '>');
      old.prepare(name).run(`Loan to ${drawn.name}`, 'loan', drawn.id);
      const paid = one(old, 'owed', '<');
      old.prepare(name).run(`Repayment from ${paid.name}`, 'loan', paid.id);
      ids = [back.id, out.id, drawn.id, paid.id];
    });
    const now = ids.map((id) => (sqlite.prepare('select display_description as name from transactions where id = ?').get(id) as { name: string }).name);
    const loanOf = (id: number) => (sqlite.prepare('select w.name from loan_payments p join warranty_items w on w.id = p.item_id where p.txn_id = ? order by p.id limit 1').get(id) as { name: string }).name;
    expect(now).toEqual(['Repayment from Riley', 'Loan to Loan to Riley', `Borrowed from ${loanOf(ids[2]!)}`, `Payment to ${loanOf(ids[3]!)}`]);
  });

  /** 2.2.0 forgot a cleared rate, and kept the interest it had added. */
  it('ends a rate that was cleared where its interest stopped, and leaves the balance as it was', () => {
    let id = 0;
    const { sqlite } = upgraded((old) => {
      const loan = old
        .prepare("select p.item_id as id, max(p.period_end) as day, w.current_balance_cents as cents from loan_postings p join warranty_items w on w.id = p.item_id where p.kind = 'posting' group by p.item_id order by p.item_id limit 1")
        .get() as { id: number; day: string; cents: number };
      id = loan.id;
      old.prepare('update warranty_items set interest_rate_basis = null, interest_rate_bps = null where id = ?').run(id);
      old.prepare("insert into loan_rate_history (item_id, effective_from, rate_bps, basis, created_at) values (?, date(?, '+3 days'), 900, 'apr_monthly', '2026-01-01T00:00:00.000Z')").run(id, loan.day);
    });
    const rows = sqlite.prepare('select effective_from as day, rate_bps as bps, basis from loan_rate_history where item_id = ? order by effective_from, id').all(id) as { day: string; bps: number; basis: string }[];
    const { day } = sqlite.prepare("select max(period_end) as day from loan_postings where item_id = ? and kind = 'posting'").get(id) as { day: string };
    expect(rows.at(-1)).toEqual({ day, bps: 0, basis: 'none' });
    expect(rows.slice(0, -1).every((row) => row.day < day && row.bps > 0)).toBe(true);
    expect(rows.length).toBeGreaterThan(1);
    expect(sqlite.prepare('select interest_rate_basis as basis, interest_rate_bps as bps from warranty_items where id = ?').get(id)).toEqual({ basis: 'none', bps: 0 });
  });

  it('takes nothing but yes and no', () => {
    const { sqlite } = upgraded();
    expect(() => sqlite.exec('update loan_payments set after_balance = 2')).toThrow(/CHECK/);
    expect(() => sqlite.exec('update loan_anchors set leaves_out_interest = 2')).toThrow(/CHECK/);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });
});
