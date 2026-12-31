import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import { openDatabase, setDbForTests, type DbInstance } from '@/db/client';
import { householdFigures } from './household-figures';

/**
 * An invented household exactly as 2.0.1 left it on disk, at migration 0035: whole links to loans
 * owed and lent, money out and in, one payment on two loans, splits with and without a person, a
 * statement, posted interest, a rate change, loans started from a purchase, a bill, budgets, tax.
 * household-2.0.1-figures.json is every figure 2.0.1 itself read from it on TODAY.
 */
export const HOUSEHOLD_TODAY = '2026-03-20';
export const HOUSEHOLD_NOW = `${HOUSEHOLD_TODAY}T15:00:00.000Z`;

const FIXTURES = path.join(process.cwd(), 'tests/fixtures');
const DRIZZLE = path.join(process.cwd(), 'drizzle');
const LAST_MIGRATION = 35;

export interface OpenHousehold extends DbInstance {
  file: string;
  cleanup(): void;
}

/** The file 2.0.1 wrote, not opened by this version yet. */
export function writeHousehold(): { file: string; cleanup(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-tracker-household-'));
  const stage = path.join(dir, 'drizzle');
  fs.mkdirSync(path.join(stage, 'meta'), { recursive: true });
  const journal = JSON.parse(fs.readFileSync(path.join(DRIZZLE, 'meta/_journal.json'), 'utf8')) as { entries: { idx: number; tag: string }[] };
  const entries = journal.entries.filter((entry) => entry.idx <= LAST_MIGRATION);
  for (const { tag } of entries) fs.copyFileSync(path.join(DRIZZLE, `${tag}.sql`), path.join(stage, `${tag}.sql`));
  fs.writeFileSync(path.join(stage, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));

  const file = path.join(dir, 'budget.db');
  const before = process.env.BUDGET_MIGRATIONS_DIR;
  process.env.BUDGET_MIGRATIONS_DIR = stage;
  try {
    const { sqlite } = openDatabase(file);
    const rows = fs.readFileSync(path.join(FIXTURES, 'household-2.0.1.sql'), 'utf8');
    sqlite.pragma('foreign_keys = OFF');
    // What the migrations themselves seed is in the file too.
    for (const [, table] of rows.matchAll(/^insert into "(\w+)"/gm)) sqlite.exec(`delete from "${table}"`);
    sqlite.exec(rows);
    sqlite.close();
  } finally {
    if (before === undefined) delete process.env.BUDGET_MIGRATIONS_DIR;
    else process.env.BUDGET_MIGRATIONS_DIR = before;
  }
  return { file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }) };
}

/** The same household opened by this version, every migration since then applied. */
export function openHousehold(): OpenHousehold {
  const { file, cleanup } = writeHousehold();
  const opened = openDatabase(file);
  setDbForTests(opened);
  return {
    ...opened,
    file,
    cleanup() {
      setDbForTests(null);
      opened.sqlite.close();
      cleanup();
    },
  };
}

/** Alex sees everything, Sam looks at their own part, Riley sees only what is theirs. */
export const HOUSEHOLD_PEOPLE = {
  alexHousehold: { viewer: { id: 1, role: 'admin', visibility: 'household' }, person: null },
  alexOwn: { viewer: { id: 1, role: 'admin', visibility: 'household' }, person: 1 },
  samOwn: { viewer: { id: 2, role: 'member', visibility: 'household' }, person: 2 },
  rileyOwn: { viewer: { id: 3, role: 'member', visibility: 'self' }, person: 3 },
} as const;
export type HouseholdWho = keyof typeof HOUSEHOLD_PEOPLE;

/**
 * The three things that may read differently: the names the app gives a purchase on a loan the
 * household owes (migration 0036), that a loan's payment also says how large its transaction is, and
 * that a loan's ledger also has its days and what will be posted next.
 */
const RENAMED: [RegExp, string][] = [
  [/Payment to (Car loan|Line of credit|Tool loan)/g, 'Repayment from $1'],
  [/Loan from (Family loan|Line of credit)/g, 'Loan to $1'],
];
function as201(value: unknown): unknown {
  const text = JSON.stringify(value, (_key, one: unknown) => {
    if (typeof one !== 'object' || one === null) return one;
    if ('nextPostingDate' in one) {
      const { days: _days, nextPostingDate: _next, expectedPostingCents: _expected, ...ledger } = one as Record<string, unknown>;
      return ledger;
    }
    if (!('wholeCents' in one)) return one;
    const { wholeCents, ...payment } = one as { wholeCents: number; amountCents: number };
    expect(wholeCents).toBe(payment.amountCents);
    return payment;
  });
  return JSON.parse(RENAMED.reduce((out, [now, then]) => out.replace(now, then), text));
}

/** Everything 2.0.1 read for this person, read by this version: the same figures. */
export function expectFiguresAsBefore(who: HouseholdWho): void {
  const now = householdFigures({ today: HOUSEHOLD_TODAY, ...HOUSEHOLD_PEOPLE[who] });
  const then = (JSON.parse(fs.readFileSync(path.join(FIXTURES, 'household-2.0.1-figures.json'), 'utf8')) as Record<HouseholdWho, Record<string, unknown>>)[who];
  expect(Object.keys(now)).toEqual(Object.keys(then));
  for (const figure of Object.keys(then)) expect(as201(now[figure]), figure).toEqual(then[figure]);
}
