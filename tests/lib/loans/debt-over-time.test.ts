import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupLoanTest, type LoanTestContext } from './fixtures';
import { addRateChange, assignTransactionToLoan, debtOverTime, loanHistory, setLoanAnchor, unassignTransactionFromLoan } from '@/lib/loans';
import { HOUSEHOLD_VIEWER } from '@/lib/auth/viewer';

/**
 * What was owed at the end of each month, and today for this one: the loan page's own walk, asked
 * about another day. Every row here is made by the real write path.
 */
let c: LoanTestContext;
beforeEach(() => {
  c = setupLoanTest();
});
afterEach(() => {
  c.t.cleanup();
  vi.restoreAllMocks();
});

const viewer = HOUSEHOLD_VIEWER;
const noon = (day: string) => new Date(`${day}T17:00:00.000Z`);

/** A loan that began on `start`, with its first balance that day unless `asOf` says later. */
function loan(over: { start?: string; asOf?: string; balance?: number; rate?: number; direction?: 'owed' | 'lent' } = {}): number {
  const start = over.start ?? '2026-01-01';
  const asOf = over.asOf ?? start;
  const { itemId } = c.seedLoan({ balanceCents: null, direction: over.direction ?? 'owed' });
  c.t.sqlite.prepare('update warranty_items set purchase_date = ?, posting_day = 1 where id = ?').run(start, itemId);
  setLoanAnchor({ itemId, asOfDate: asOf, balanceCents: over.balance ?? 1_000_000, source: 'form', actorUserId: c.userId, at: noon(asOf) });
  if (over.rate !== undefined) {
    addRateChange({ itemId, effectiveFrom: asOf, rateBps: over.rate, basis: 'apr_monthly', actorUserId: c.userId, at: noon(asOf) });
  }
  return itemId;
}

/** A transaction dated `day`, put on the loan that day or, when `linked` says, later. */
function move(itemId: number, cents: number, day: string, linked: string = day): number {
  const txnId = c.spend('LENDER', cents, { date: day });
  assignTransactionToLoan({ txnId, itemId, viewer, at: noon(linked) });
  return txnId;
}

const series = (months: number, today = '2026-08-18') => debtOverTime(months, { today });
const owed = (months: number, today?: string) => series(months, today).map((point) => point.owedCents);
const lent = (months: number, today?: string) => series(months, today).map((point) => point.lentCents);

describe('what each month shows', () => {
  it('is nothing before the loan started, whenever it was typed in', () => {
    loan({ start: '2026-07-10', balance: 100_000 });
    expect(series(3).map((point) => [point.month, point.owedCents, point.flat])).toEqual([
      ['2026-06', 0, false],
      ['2026-07', 100_000, false],
      ['2026-08', 100_000, false],
    ]);
  });

  it('stays at the first balance between the start and that balance, and says so', () => {
    loan({ start: '2026-05-20', asOf: '2026-07-10', balance: 300_000 });
    expect(series(5).map((point) => [point.month, point.owedCents, point.flat])).toEqual([
      ['2026-04', 0, false],
      ['2026-05', 300_000, true],
      ['2026-06', 300_000, true],
      ['2026-07', 300_000, false],
      ['2026-08', 300_000, false],
    ]);
  });

  it('counts a payment in the month of its transaction, even when it is linked months later', () => {
    const itemId = loan();
    move(itemId, -20_000, '2026-06-05');
    move(itemId, -25_000, '2026-06-20', '2026-08-10');
    expect(owed(4)).toEqual([1_000_000, 955_000, 955_000, 955_000]);
  });

  it('leaves earlier months as they were when a newer balance is given', () => {
    const itemId = loan();
    move(itemId, -45_000, '2026-06-15');
    setLoanAnchor({ itemId, asOfDate: '2026-08-10', balanceCents: 900_000, source: 'reconcile', actorUserId: c.userId, at: noon('2026-08-10') });
    expect(owed(4)).toEqual([1_000_000, 955_000, 955_000, 900_000]);
  });

  it('adds money borrowed from its own month', () => {
    const itemId = loan();
    move(itemId, 200_000, '2026-08-01');
    expect(owed(2)).toEqual([1_000_000, 1_200_000]);
  });

  it('adds up two loans', () => {
    loan({ balance: 2_000_000 });
    loan({ start: '2026-07-10', balance: 455_000 });
    expect(owed(3)).toEqual([2_000_000, 2_455_000, 2_455_000]);
  });

  it('counts a loan with no balance as nothing', () => {
    c.seedLoan({ balanceCents: null });
    expect(owed(2)).toEqual([0, 0]);
    loan({ balance: 500_000 });
    expect(owed(2)).toEqual([500_000, 500_000]);
  });

  it('keeps what is owed and what is owed to us as two series', () => {
    const ours = loan({ balance: 200_000 });
    move(ours, -50_000, '2026-08-05');
    expect(lent(3)).toEqual([null, null, null]);

    const theirs = loan({ balance: 50_000, direction: 'lent' });
    move(theirs, 20_000, '2026-08-05');
    expect(owed(3)).toEqual([200_000, 200_000, 150_000]);
    expect(lent(3)).toEqual([50_000, 50_000, 30_000]);
  });

  it('has no figure for either when there are no loans', () => {
    expect(series(2)).toEqual([
      { month: '2026-07', owedCents: null, lentCents: null, interestCents: 0, flat: false },
      { month: '2026-08', owedCents: null, lentCents: null, interestCents: 0, flat: false },
    ]);
  });

  it('is exact after a payment is taken off again', () => {
    const itemId = loan({ balance: 10_000 });
    const borrowed = move(itemId, 60_000, '2026-06-15');
    move(itemId, -70_000, '2026-07-15');
    expect(owed(4)).toEqual([10_000, 70_000, 0, 0]);

    unassignTransactionFromLoan({ txnId: borrowed, itemId, viewer, at: noon('2026-08-18') });
    expect(owed(4)).toEqual([10_000, 10_000, 0, 0]);
    expect(c.balanceOf(itemId)).toBe(0);
  });
});

describe('interest', () => {
  /*
    $10,000 at 10% a year by the month, added on the 1st. July adds 8,333 and August 8,403. A month
    end holds 30 of 31 days (8,065, then 8,132), and Sep 18 holds 17 of 30 (4,801).
  */
  it('is in what is owed, and added up month after month', () => {
    loan({ start: '2026-07-01', rate: 1000 });
    expect(series(3, '2026-09-18').map((point) => [point.month, point.owedCents, point.interestCents])).toEqual([
      ['2026-07', 1_008_065, 0],
      ['2026-08', 1_016_465, 8_333],
      ['2026-09', 1_021_537, 16_736],
    ]);
  });

  it('keeps the interest from before the months asked for', () => {
    loan({ start: '2026-07-01', rate: 1000 });
    expect(series(1, '2026-09-18').map((point) => point.interestCents)).toEqual([16_736]);
  });

  it('adds up across loans', () => {
    loan({ start: '2026-07-01', balance: 500_000, rate: 1200 });
    loan({ start: '2026-07-01', balance: 300_000, rate: 1200 });
    expect(series(1).map((point) => point.interestCents)).toEqual([8_000]);
  });
});

describe('one walk', () => {
  it('ends on what the loan page says is owed today', () => {
    const itemId = loan({ start: '2026-07-01', rate: 1000 });
    move(itemId, -500_000, '2026-07-15');
    expect(series(3).at(-1)!.owedCents).toBe(loanHistory(itemId, '2026-08-18', viewer)!.owingCents);
  });

  it('reads the database as often for 24 months as for 3', () => {
    loan({ rate: 1000 });
    loan({ balance: 500_000 });
    let prepared = 0;
    const original = c.t.sqlite.prepare.bind(c.t.sqlite);
    vi.spyOn(c.t.sqlite, 'prepare').mockImplementation(((text: string) => {
      prepared += 1;
      return original(text);
    }) as typeof c.t.sqlite.prepare);

    series(3);
    const short = prepared;
    series(24);
    expect(short).toBeGreaterThan(0);
    expect(prepared - short).toBe(short);
  });
});
