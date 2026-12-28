import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearBudget, upsertBudget } from '@/lib/budgets';
import { nowIso } from '@/lib/clock';
import { onboardingSteps } from '@/lib/onboarding';
import { insertTestAccount } from '../helpers/db';
import { moneyFixture, type MoneyFixture } from '../helpers/money-fixture';

/** What is left of setting up, in the order it can be done. Now is noon on 2026-12-10. */
const NOW = new Date('2026-12-10T17:00:00.000Z');

let s: MoneyFixture;
let dataDir: string;
let realDataDir: string | undefined;
beforeEach(() => {
  realDataDir = process.env.DATA_DIR;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboarding-'));
  process.env.DATA_DIR = dataDir;
  s = moneyFixture();
  s.db.run(sql`delete from accounts`);
});
afterEach(() => {
  s.cleanup();
  if (realDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = realDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const steps = (admin = true) => onboardingSteps({ admin, now: NOW }).map((step) => step.key);
const imported = (account: number) =>
  s.db.run(sql`insert into imports (account_id, profile_id, filename, imported_by, created_at) values (${account}, null, 'statement.csv', ${s.alex}, ${nowIso(NOW)})`);
const budget = { scope: 'household' as const, userId: null, month: '2026-12' };

describe('onboardingSteps', () => {
  it('asks for an account, then a statement, then a budget and a backup together', () => {
    expect(steps()).toEqual(['account']);
    const account = insertTestAccount(s.db, { name: 'Chequing' });
    expect(steps()).toEqual(['import']);
    imported(account);
    expect(steps()).toEqual(['budget', 'backup']);
    upsertBudget({ ...budget, categoryId: s.cat('Groceries'), amountCents: 90000 });
    expect(steps()).toEqual(['backup']);
    fs.mkdirSync(path.join(dataDir, 'backups'));
    fs.writeFileSync(path.join(dataDir, 'backups', 'budget-2026-12-10.tar.gz'), 'x');
    expect(steps()).toEqual([]);
  });

  it('counts purchases typed in by hand as started', () => {
    const account = insertTestAccount(s.db, { name: 'Cash' });
    s.row({ date: '2026-12-08', cents: -2300, account, origin: 'manual' });
    expect(steps()).toEqual(['budget', 'backup']);
  });

  it('does not ask a member for what only an admin can do', () => {
    expect(steps(false)).toEqual([]);
    imported(insertTestAccount(s.db, { name: 'Chequing' }));
    expect(steps(false)).toEqual(['budget']);
  });

  it('stays finished when Review fills up again or the last budget is taken away', () => {
    const account = insertTestAccount(s.db, { name: 'Chequing' });
    imported(account);
    const groceries = { ...budget, categoryId: s.cat('Groceries') };
    upsertBudget({ ...groceries, amountCents: 90000 });
    clearBudget(groceries);
    s.row({ date: '2026-12-09', cents: -1200, account, category: null });
    expect(steps(false)).toEqual([]);
  });
});
