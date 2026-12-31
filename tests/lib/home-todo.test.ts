import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { upsertBudget } from '@/lib/budgets';
import { nowIso } from '@/lib/clock';
import { homeTodo, type TodoLine } from '@/lib/home-todo';
import { dismissInsight } from '@/lib/insight-dismissals';
import { setLoanBalanceCheck } from '@/lib/loan-balance-checks';
import { addRateChange, loanDetail, setLoanAnchor } from '@/lib/loans';
import { formatCents } from '@/lib/money';
import { PLACES } from '@/lib/places';
import { SETTING_BACKUP_LAST_FAILURE_AT, SETTING_BACKUP_LAST_FAILURE_REASON, setSetting } from '@/lib/settings';
import { insertTestAccount } from '../helpers/db';
import { moneyFixture, type MoneyFixture } from '../helpers/money-fixture';

/** Home's To do: what needs a person, most pressing first, five lines at most. Now is noon on 2026-12-10. */
const NOW = new Date('2026-12-10T17:00:00.000Z');

let s: MoneyFixture;
let dataDir: string;
let realDataDir: string | undefined;
beforeEach(() => {
  // Its own folder: backups are read from disk, and the shared one is not a test's to write in.
  realDataDir = process.env.DATA_DIR;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-todo-'));
  process.env.DATA_DIR = dataDir;
  s = moneyFixture();
});
afterEach(() => {
  s.cleanup();
  if (realDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = realDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const todo = (over: Partial<Parameters<typeof homeTodo>[0]> = {}): TodoLine[] =>
  homeTodo({ viewer: s.household, now: NOW, reviewCount: 0, switched: [], ...over });
const kinds = (lines: TodoLine[]) => lines.map((line) => line.kind);

function imported(accountId: number, on: string): void {
  s.db.run(sql`
    insert into imports (account_id, profile_id, filename, imported_by, rows_added, rows_duplicate, rows_error, created_at)
    values (${accountId}, null, 'statement.csv', ${s.alex}, 1, 0, 0, ${`${on}T12:00:00.000Z`})`);
}
function budgetSet(): void {
  upsertBudget({ scope: 'household', userId: null, categoryId: s.cat('Groceries'), month: '2026-12', amountCents: 90000 });
}
/** A household with nothing waiting: a fresh import, a purchase, a budget and a backup. */
function settledHousehold(): void {
  imported(s.chequing, '2026-12-08');
  s.row({ date: '2026-12-08', cents: -2300 });
  budgetSet();
  backupMadeOn('2026-12-10T07:00:00.000Z');
}
function backupMadeOn(at: string): void {
  const dir = path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `budget-${at.slice(0, 10)}.tar.gz`);
  fs.writeFileSync(file, 'x');
  fs.utimesSync(file, new Date(at), new Date(at));
}

describe('the to-do list on Home', () => {
  it('is empty for a household with nothing waiting', () => {
    settledHousehold();
    expect(todo()).toEqual([]);
  });

  it('counts what is in Review, and names stores that now ask', () => {
    settledHousehold();
    expect(todo({ reviewCount: 1 })).toEqual([
      { id: 'review', kind: 'review', text: '1 transaction to review', sub: 'New stores, stores that ask, and suggestions', action: { label: 'Review', href: PLACES.review.href } },
    ]);
    expect(todo({ reviewCount: 23, switched: [{ name: 'Amazon' }] }).map((line) => line.text)).toEqual(['23 transactions to review', 'Amazon now asks each time']);
    expect(todo({ switched: Array.from({ length: 12 }, (_, n) => ({ name: `Store ${n}` })) })).toEqual([
      {
        id: 'switched',
        kind: 'switched',
        text: '12 stores now ask each time',
        sub: 'You filed their purchases under more than one category.',
        action: { label: 'See them', href: PLACES.rules.href },
      },
    ]);
  });

  it('offers a bill due within the week or overdue, until it is paid', () => {
    settledHousehold();
    const water = s.item({ name: 'Water bill', kind: 'bill', vendor: 'City Hall' });
    const late = s.installment(water, '2026-12-03', 6400);
    const soon = s.installment(water, '2026-12-17', 6500);
    s.installment(water, '2026-12-18', 6600);
    expect(todo()).toEqual([
      { id: `bill:${late}`, kind: 'bill', text: 'Water bill, $64.00', sub: 'Was due Dec 3', action: { label: 'Mark paid', act: 'mark-paid', key: String(late) } },
      { id: `bill:${soon}`, kind: 'bill', text: 'Water bill, $65.00', sub: 'Due Dec 17', action: { label: 'Mark paid', act: 'mark-paid', key: String(soon) } },
    ]);
    s.row({ merchant: 'CITY HALL', date: '2026-12-04', cents: -6400 });
    expect(todo().map((line) => line.id)).toEqual([`bill:${soon}`]);
  });

  it('asks for the statements of accounts that have been quiet longer than usual, in one line', () => {
    settledHousehold();
    const visa = insertTestAccount(s.db, { name: 'Visa' });
    const mastercard = insertTestAccount(s.db, { name: 'Mastercard' });
    const never = insertTestAccount(s.db, { name: 'Never remind' });
    imported(visa, '2026-11-12');
    imported(mastercard, '2026-11-05');
    imported(never, '2026-01-05');
    s.db.run(sql`update accounts set expected_import_weeks = 0 where id = ${never}`);
    expect(todo()).toEqual([
      { id: 'import', kind: 'import', text: 'Time to import Mastercard and Visa', sub: 'Nothing since Nov 5', action: { label: 'Import', href: PLACES.import.href } },
    ]);
  });

  it('says a price went up once, and OK clears it', () => {
    settledHousehold();
    const ids = s.monthly('STREAMBOX', '2026-12-04', [1899, 1899, 1899, 2199]);
    const key = `creep:${ids[3]}`;
    expect(todo()).toEqual([
      { id: key, kind: 'price', text: 'STREAMBOX went up', sub: 'From $18.99 to $21.99 a month', action: { label: 'OK', act: 'dismiss', key } },
    ]);
    dismissInsight({ key, on: '2026-12-10' });
    expect(todo()).toEqual([]);
  });

  it('names a charge made twice and one far off the usual, three findings at most', () => {
    settledHousehold();
    for (const month of ['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11']) {
      for (const day of ['03', '13', '19']) s.row({ merchant: 'CORNER BISTRO', date: `${month}-${day}`, cents: -2000 - Number(day) });
    }
    const first = s.row({ merchant: 'TECHMART', date: '2026-12-06', cents: -8450 });
    const second = s.row({ merchant: 'TECHMART', date: '2026-12-06', cents: -8450 });
    const odd = s.row({ merchant: 'CORNER BISTRO', date: '2026-12-05', cents: -41000 });
    expect(todo()).toEqual([
      { id: `dupe:${first}:${second}`, kind: 'duplicate', text: 'TECHMART, charged twice?', sub: '$84.50 twice, the last on Dec 6', action: { label: 'OK', act: 'dismiss', key: `dupe:${first}:${second}` } },
      { id: `unusual:${odd}`, kind: 'unusual', text: 'CORNER BISTRO, $410.00', sub: expect.stringMatching(/^More than usual, on Dec 5/), action: { label: 'OK', act: 'dismiss', key: `unusual:${odd}` } },
    ]);
    for (const store of ['ALDER BOOKS', 'BIRCH TOYS', 'CEDAR TOOLS']) {
      s.row({ merchant: store, date: '2026-12-07', cents: -9900 });
      s.row({ merchant: store, date: '2026-12-07', cents: -9900 });
    }
    expect(kinds(todo())).toEqual(['duplicate', 'duplicate', 'duplicate']);
  });

  it('asks whether a loan balance is still right after three months without a word about it', () => {
    settledHousehold();
    const old = s.item({ name: 'Car loan', kind: 'loan', balanceCents: 900000, balanceAt: '2026-09-09T12:00:00.000Z' });
    s.item({ name: 'Home mortgage', kind: 'loan', balanceCents: 36_000_000, balanceAt: '2026-09-12T12:00:00.000Z' });
    s.item({ name: 'Paid off', kind: 'loan', balanceCents: 0, balanceAt: '2025-09-09T12:00:00.000Z' });
    expect(todo()).toEqual([
      { id: `loan:${old}`, kind: 'loan-balance', text: 'Check the balance of Car loan', sub: '$9,000.00, last updated Sep 9', action: { label: 'Still right', act: 'balance-checked', key: String(old) }, link: { label: 'Check the balance', href: `${PLACES.bills.href}/${old}` } },
    ]);
    const before = s.db.all(sql`select * from warranty_items`);
    expect(setLoanBalanceCheck({ itemId: old, on: '2026-12-10', checked: true })).toBe(true);
    expect(todo()).toEqual([]);
    // Three months later it asks again, and says when it was last looked at.
    imported(s.chequing, '2027-03-10');
    backupMadeOn('2027-03-11T07:00:00.000Z');
    const loans = todo({ now: new Date('2027-03-11T17:00:00.000Z') }).filter((line) => line.kind === 'loan-balance' && line.id === `loan:${old}`);
    expect(loans).toMatchObject([{ sub: '$9,000.00, last checked Dec 10, 2026' }]);
    setLoanBalanceCheck({ itemId: old, on: '2026-12-10', checked: false });
    expect(todo()).toMatchObject([{ id: `loan:${old}`, sub: '$9,000.00, last updated Sep 9' }]);
    // Nothing about the loan itself moved.
    expect(s.db.all(sql`select * from warranty_items`)).toEqual(before);
  });

  it('says the day of the balance itself, and does not ask about money we lent', () => {
    settledHousehold();
    // Stored at midnight UTC, which is still the day before in this household.
    s.item({ name: 'Car loan', kind: 'loan', balanceCents: 900000, balanceAt: '2026-08-15T00:00:00.000Z' });
    s.item({ name: 'Lent to Riley', kind: 'loan', direction: 'lent', balanceCents: 40000, balanceAt: '2026-08-15T00:00:00.000Z' });
    expect(todo().map((line) => [line.text, line.sub])).toEqual([['Check the balance of Car loan', '$9,000.00, last updated Aug 15']]);
  });

  it('says what is owed today, as the loan page does', () => {
    settledHousehold();
    const id = s.item({ name: 'Car loan', kind: 'loan', balanceCents: 900000, balanceAt: '2026-08-15T00:00:00.000Z' });
    s.db.run(sql`update warranty_items set purchase_date = '2026-08-01', interest_rate_bps = 1000, interest_rate_basis = 'apr_monthly' where id = ${id}`);
    addRateChange({ itemId: id, effectiveFrom: '2026-08-15', rateBps: 1000, basis: 'apr_monthly', actorUserId: null, at: NOW });
    setLoanAnchor({ itemId: id, asOfDate: '2026-08-15', balanceCents: 900000, source: 'form', actorUserId: null, at: NOW });
    const owing = loanDetail(id, '2026-12-10', s.household)!.summary.owingTodayCents!;
    expect(owing).toBeGreaterThan(900000);
    expect(todo()).toMatchObject([{ id: `loan:${id}`, sub: `${formatCents(owing)}, last updated Aug 15` }]);
  });

  it('tells an admin, and only an admin, when backups fail or are a week old', () => {
    settledHousehold();
    fs.rmSync(path.join(dataDir, 'backups'), { recursive: true });
    backupMadeOn('2026-12-04T07:00:00.000Z');
    expect(todo()).toEqual([]);
    const later = new Date('2026-12-13T17:00:00.000Z');
    expect(todo({ now: later })).toEqual([
      { id: 'backup', kind: 'backup', text: 'No backup for 9 days', sub: 'The last one is from Dec 4', action: { label: 'Open', href: PLACES.backups.href } },
    ]);
    setSetting(SETTING_BACKUP_LAST_FAILURE_AT, '2026-12-09T07:00:00.000Z');
    setSetting(SETTING_BACKUP_LAST_FAILURE_REASON, 'disk full');
    expect(todo()).toMatchObject([{ kind: 'backup', text: 'The last backup failed', sub: 'The last good one is from Dec 4' }]);
    expect(todo({ viewer: { id: s.sam, role: 'member', visibility: 'household' } })).toEqual([]);
  });

  it('starts a new household off with an account, then a statement, then a budget and backups', () => {
    s.db.run(sql`delete from accounts`);
    expect(todo()).toEqual([
      { id: 'setup:account', kind: 'setup', text: 'Add your first account', sub: 'Every statement goes into one', action: { label: 'Add account', href: PLACES.accounts.href } },
    ]);
    const account = insertTestAccount(s.db, { name: 'Chequing' });
    expect(todo()).toMatchObject([{ id: 'setup:import', kind: 'setup', action: { href: PLACES.import.href } }]);
    s.row({ date: '2026-12-08', cents: -2300, account });
    expect(todo().map((line) => [line.text, line.action])).toEqual([
      ['Set a budget', { label: 'Set budget', href: PLACES.budget.href }],
      ['Turn on backups', { label: 'Open', href: PLACES.backups.href }],
    ]);
    budgetSet();
    expect(todo().map((line) => line.text)).toEqual(['Turn on backups']);
    backupMadeOn('2026-12-10T07:00:00.000Z');
    expect(todo()).toEqual([]);
  });

  it('is in order, never more than five lines, and every address is a place', () => {
    imported(s.chequing, '2026-10-08');
    budgetSet();
    s.monthly('STREAMBOX', '2026-12-04', [1899, 1899, 1899, 2199]);
    const water = s.item({ name: 'Water bill', kind: 'bill' });
    const id = s.installment(water, '2026-12-12', 6400);
    s.item({ name: 'Car loan', kind: 'loan', balanceCents: 900000, balanceAt: '2026-08-09T12:00:00.000Z' });
    setSetting(SETTING_BACKUP_LAST_FAILURE_AT, '2026-12-09T07:00:00.000Z');
    expect(kinds(todo({ reviewCount: 3, switched: [{ name: 'Amazon' }] }))).toEqual(['review', 'switched', 'bill', 'import', 'price']);
    s.db.run(sql`update bill_installments set paid_at = ${nowIso(NOW)} where id = ${id}`);
    const lines = todo();
    expect(kinds(lines)).toEqual(['import', 'price', 'loan-balance', 'backup']);
    const places = Object.values(PLACES).map((place) => place.href);
    for (const line of [...lines, ...todo({ reviewCount: 3, switched: [{ name: 'Amazon' }] })]) {
      if ('href' in line.action) expect(places.some((href) => (line.action as { href: string }).href.startsWith(href))).toBe(true);
    }
  });

  it('names the stores that now ask to an admin only, who can open the list', () => {
    settledHousehold();
    const member = { id: s.sam, role: 'member', visibility: 'household' } as const;
    expect(kinds(todo({ viewer: member, reviewCount: 3, switched: [{ name: 'Amazon' }] }))).toEqual(['review']);
  });

  it('gives a self-only member nothing', () => {
    imported(s.chequing, '2026-10-08');
    s.row({ date: '2026-12-08', cents: -2300, person: s.sam });
    expect(todo({ viewer: s.selfOnly(s.sam), reviewCount: 4, switched: [{ name: 'Amazon' }] })).toEqual([]);
  });
});
