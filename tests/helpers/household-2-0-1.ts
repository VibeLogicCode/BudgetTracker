import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import type { Viewer } from '@/lib/auth/viewer';
import { openDatabase, setDbForTests, type DbInstance } from '@/db/client';
import { debtOverTime, listLoanAnchors } from '@/lib/loans';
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
  [/Borrowed from (Family loan|Line of credit)/g, 'Loan to $1'],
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

type Read = Record<string, any>;
type Figures = Record<HouseholdWho, Record<string, any>>;

/*
  What 2.3.0 reads differently on purpose. Each projection below checks the new figure against what
  follows from the old one, and leaves everything else to be equal. Nothing is recorded again.
*/

/** A loan in the list: the interest and balance-history blocks became four plain fields. */
function summaryAsBefore(now: Read, then: Read): void {
  const { accruedCents, checkedOn, checkIsOld, payoffFraction, payoffProjection, ...same } = now;
  const { interest, reconciliation, payoffFraction: fractionThen, payoffProjection: projectionThen, ...was } = then;
  expect(same, now.name).toEqual(was);
  // The interest nobody had paid is all from this month, the same amount under its new name.
  expect(accruedCents).toBe(interest?.potCents ?? 0);
  expect(checkedOn).toBe(reconciliation.newest?.asOfDate ?? null);
  // Money the household lent has no lender's figures to check against, so it is never old.
  expect(checkIsOld).toBe(reconciliation.stale && now.loanDirection === 'owed');
  // How much is paid off counts the interest so far as still owed.
  if (accruedCents === 0) expect(payoffFraction).toBe(fractionThen);
  else expect(payoffFraction).toBeCloseTo(1 - now.owingTodayCents / now.principalCents, 10);
  // "Done by" goes by the payment that was typed. 2.0.1 averaged months that included ones a balance had hidden.
  if (projectionThen !== null && now.billingAmountCents !== null) {
    expect(projectionThen).toEqual({ monthlyAppliedCents: 23_750, projectedPayoffMonth: '2031-09' });
    // $13,625.46 at 4.99% and $412.50 a month is 36 more months.
    expect(payoffProjection).toEqual({ monthlyAppliedCents: now.billingAmountCents, projectedPayoffMonth: '2029-03' });
  } else if (projectionThen !== null && now.name === 'Tool loan') {
    // Nobody has paid anything on it. The $90 that made it "done by September" is the purchase it is for.
    expect(projectionThen).toEqual({ monthlyAppliedCents: 1_500, projectedPayoffMonth: '2026-09' });
    expect(payoffProjection).toBeNull();
  } else {
    expect(payoffProjection).toEqual(projectionThen);
  }
  // The balances themselves are all still there. The one new column is off for every old row.
  expect(listLoanAnchors(now.itemId)).toEqual(reconciliation.anchors.map((anchor: Read) => ({ ...anchor, leavesOutInterest: false })));
}

/** A ledger row without its wording and without what says how a payment divided. */
function money({ id: _id, description, detail, ...row }: Read): Read {
  const { paidToInterestCents: _paid, ...rest } = detail ?? {};
  return { ...row, description: description.split('. ')[0], detail: row.kind === 'accrued' ? {} : rest };
}

/** The loan page: the whole history now, of which 2.0.1 showed the stretch from the newest balance. */
function detailAsBefore(now: Read, then: Read): void {
  summaryAsBefore(now.summary, then.summary);
  if (then.ledger === null) {
    expect(now.history?.owingCents ?? null).toBe(then.summary.owingTodayCents);
    return;
  }
  const newest = now.history.rows.findLastIndex((row: Read) => row.kind === 'checked');
  expect(now.history.rows[newest].balanceCents).toBe(then.ledger.rows[0].balanceCents);
  const since: Read[] = now.history.rows.slice(newest + 1);
  // The line for the interest so far now says the rate and days it was worked out from.
  expect(since.at(-1)!.detail).toEqual({ rateBps: 499, basis: 'apr_monthly', daysCounted: 10, cycleDays: 31 });
  expect(since.map(money)).toEqual(then.ledger.rows.slice(1).map(money));
  /*
    A payment now says itself how much interest it covered, and covers only what was on the loan when
    it was made: $49.66 to the Dec 31 check and $23.04 added Jan 10, then each month's as it is added.
  */
  expect(since.filter((row) => row.kind === 'payment').map((row) => row.detail.paidToInterestCents)).toEqual([7_270, 0, 6_808, 5_950, 0]);
  for (const key of ['postedBalanceCents', 'accruedCents', 'owingCents', 'interestThisPeriodCents', 'yearAtThisBalanceCents']) {
    expect(now.history[key], key).toBe(then.ledger[key]);
  }
}

/** A payment row says more now: its account, its note, whether it was typed, and if it came after a balance. */
function paymentsAsBefore(now: Read, then: Read): void {
  const rows = now.rows.map(({ accountId: _account, notes: _notes, typed: _typed, afterBalance, ...row }: Read) => {
    expect(afterBalance).toBe(false);
    return row;
  });
  expect(as201({ ...now, rows })).toEqual(then);
}

/*
  Debt over time is the loan page's walk now. The car loan's 2025 payments count although a later
  balance holds them, and the interest up to that Dec 31 check is added, which together leave the
  running interest 75.41 short of 2.0.1's from then on.
*/
function debtAsBefore(now: Read[], then: Read[]): void {
  expect(now.map((point) => point.month)).toEqual(then.map((point) => point.month));
  const at = (month: string) => now.find((point) => point.month === month)!;
  // Before the first balances: held at them, where 2.0.1 showed nothing owed.
  expect(at('2024-12')).toEqual({ month: '2024-12', owedCents: 2_500_000, lentCents: 60_000, interestCents: 0, flat: true });
  // $20,000 and its January interest, less $412.50, and $5,000 on the line of credit.
  expect(at('2025-01')).toMatchObject({ owedCents: 2_467_497, interestCents: 2_656 });
  // February charges 89.86 on what is left after that payment, where 2.0.1 charged 91.62.
  expect(at('2025-02').interestCents).toBe(11_642);
  for (const [index, was] of then.entries()) {
    if (was.month >= '2025-12') expect(now[index]!.interestCents, was.month).toBe(was.interestCents - 7_541);
    else expect(now[index]!.interestCents, was.month).toBeLessThanOrEqual(was.interestCents);
  }
  // Today: the same, with the car loan's interest so far (18.51) now counted as owed.
  const last = then.at(-1)!;
  expect(now.at(-1)).toMatchObject({ owedCents: last.owedCents + 1_851, lentCents: last.lentCents, flat: false });
}

/** Net worth takes both sides from debt over time, so only what that moved may move. */
function netWorthAsBefore(now: Read[], then: Read[], debtThen: Read[], viewer: Viewer): void {
  // Riley sees only their own loan, which had a figure for every month it still has one for.
  if (viewer.visibility === 'self') return void expect(now).toEqual(then);
  const debtNow = debtOverTime(18, { endMonth: HOUSEHOLD_TODAY.slice(0, 7), today: HOUSEHOLD_TODAY });
  const expected = then.map((point) => {
    const debt = debtNow.find((one) => one.month === point.month)!;
    const was = debtThen.find((one) => one.month === point.month)!;
    const assetsCents = point.assetsCents + debt.lentCents! - was.lentCents;
    return { ...point, assetsCents, debtsCents: debt.owedCents, netCents: assetsCents - debt.owedCents! };
  });
  expect(now).toEqual(expected);
}

/** Everything 2.0.1 read for this person, read by this version: the same figures, but for the ones above. */
export function expectFiguresAsBefore(who: HouseholdWho): void {
  const now = householdFigures({ today: HOUSEHOLD_TODAY, ...HOUSEHOLD_PEOPLE[who] }) as Record<string, any>;
  const all = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'household-2.0.1-figures.json'), 'utf8')) as Figures;
  const then = all[who];
  expect(Object.keys(now)).toEqual(Object.keys(then));
  const each = (figure: string, check: (now: Read, then: Read) => void) => {
    expect(now[figure].length, figure).toBe(then[figure].length);
    now[figure].forEach((one: Read, index: number) => check(one, then[figure][index]));
  };
  for (const figure of Object.keys(then)) {
    if (figure === 'loans') each(figure, summaryAsBefore);
    else if (figure === 'loanDetails') each(figure, detailAsBefore);
    else if (figure === 'loanPayments') each(figure, paymentsAsBefore);
    else if (figure === 'debt' && then.debt !== null) debtAsBefore(now.debt, then.debt);
    else if (figure === 'netWorth') netWorthAsBefore(now.netWorth, then.netWorth, all.alexHousehold.debt, HOUSEHOLD_PEOPLE[who].viewer);
    else expect(as201(now[figure]), figure).toEqual(then[figure]);
  }
}
