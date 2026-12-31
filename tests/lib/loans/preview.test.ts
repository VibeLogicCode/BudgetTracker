import { afterEach, describe, expect, it } from 'vitest';
import { setupLoanTest, type LoanTestContext } from './fixtures';
import { HOUSEHOLD_VIEWER } from '@/lib/auth/viewer';
import { addRateChange, assignTransactionToLoan, loanHistory, loanOnDay, previewPayment, setLoanAnchor, whatItDid } from '@/lib/loans';

/** What the page says a payment or a balance will do, before anybody saves it (v2.3.0). */
let c: LoanTestContext;
afterEach(() => c.t.cleanup());

const noon = (day: string) => new Date(`${day}T17:00:00.000Z`);
const TODAY = '2026-09-18';

/** $2,000 from Jul 1 at 6% a year worked out daily, added on the 1st. */
function loan(over: { direction?: 'owed' | 'lent'; rate?: boolean } = {}): number {
  c = setupLoanTest();
  const { itemId } = c.seedLoan({ balanceCents: null, direction: over.direction ?? 'owed' });
  c.t.sqlite.prepare("update warranty_items set purchase_date = '2026-07-01', posting_day = 1 where id = ?").run(itemId);
  setLoanAnchor({ itemId, asOfDate: '2026-07-01', balanceCents: 200_000, source: 'form', actorUserId: c.userId, at: noon('2026-07-01') });
  if (over.rate !== false) addRateChange({ itemId, effectiveFrom: '2026-07-01', rateBps: 600, basis: 'apr_daily', actorUserId: c.userId, at: noon(TODAY) });
  return itemId;
}
const owing = (itemId: number, day = TODAY) => loanHistory(itemId, day, HOUSEHOLD_VIEWER)!.owingCents;
const pay = (itemId: number, cents: number, day: string) => {
  const txnId = c.spend('LENDER', cents, { date: day });
  assignTransactionToLoan({ txnId, itemId, viewer: HOUSEHOLD_VIEWER, at: noon(TODAY) });
  return txnId;
};

describe('previewPayment', () => {
  it('says what saving it then does, and writes nothing', () => {
    const itemId = loan();
    const said = previewPayment({ itemId, date: '2026-09-10', cents: -50_000, after: true, today: TODAY })!;
    expect(c.t.sqlite.prepare('select count(*) as n from loan_payments').get()).toEqual({ n: 0 });
    const txnId = pay(itemId, -50_000, '2026-09-10');
    const row = loanHistory(itemId, TODAY, HOUSEHOLD_VIEWER)!.rows.find((one) => one.id === txnId)!;
    expect(said).toEqual({ appliedCents: 50_000, interestCents: row.detail!.paidToInterestCents, owingCents: owing(itemId), insideBalanceOf: null, balanceOn: null });
    expect(said.interestCents).toBeGreaterThan(0);
  });

  it('takes no more than all of it, interest so far included', () => {
    const itemId = loan();
    const all = owing(itemId);
    expect(previewPayment({ itemId, date: TODAY, cents: -999_900, after: true, today: TODAY })).toMatchObject({ appliedCents: all, owingCents: 0 });
  });

  it('knows a payment that is in a balance already, and asks about one on the day of it', () => {
    const itemId = loan();
    setLoanAnchor({ itemId, asOfDate: '2026-09-15', balanceCents: 150_000, source: 'reconcile', actorUserId: c.userId, at: noon(TODAY) });
    const on = (date: string, after: boolean) => previewPayment({ itemId, date, cents: -10_000, after, today: TODAY });
    expect(on('2026-09-10', true)).toMatchObject({ insideBalanceOf: '2026-09-15', balanceOn: null, owingCents: owing(itemId) });
    expect(on('2026-09-15', false)).toMatchObject({ insideBalanceOf: '2026-09-15', balanceOn: '2026-09-15', owingCents: owing(itemId) });
    expect(on('2026-09-15', true)).toMatchObject({ insideBalanceOf: null, balanceOn: '2026-09-15' });
    expect(on('2026-09-15', true)!.owingCents).toBeLessThan(owing(itemId));
  });

  it('leaves out the payment that is being changed', () => {
    const itemId = loan({ rate: false });
    const txnId = pay(itemId, -50_000, '2026-09-10');
    expect(previewPayment({ itemId, date: '2026-09-10', cents: -60_000, after: true, without: txnId, today: TODAY })).toMatchObject({ owingCents: 140_000 });
  });

  it('says nothing for a loan nobody gave a balance', () => {
    c = setupLoanTest();
    const { itemId } = c.seedLoan({ balanceCents: null });
    expect(previewPayment({ itemId, date: TODAY, cents: -1_000, after: true, today: TODAY })).toBeNull();
  });
});

describe('loanOnDay', () => {
  it('gives the app’s own figure for a day, without a balance typed in for that day', () => {
    const itemId = loan();
    const before = loanOnDay(itemId, '2026-09-15');
    expect(before).toEqual({ owingCents: owing(itemId, '2026-09-15'), accruedCents: loanHistory(itemId, '2026-09-15', HOUSEHOLD_VIEWER)!.accruedCents, hasBalance: false, newerOn: null });
    expect(before.accruedCents).toBeGreaterThan(0);
    setLoanAnchor({ itemId, asOfDate: '2026-09-15', balanceCents: 150_000, source: 'reconcile', actorUserId: c.userId, at: noon(TODAY) });
    expect(loanOnDay(itemId, '2026-09-15')).toEqual({ ...before, hasBalance: true });
    expect(loanOnDay(itemId, '2026-09-12')).toMatchObject({ hasBalance: false, newerOn: '2026-09-15' });
  });

  it('has no figure before the first balance, or for the first one itself', () => {
    const itemId = loan();
    expect(loanOnDay(itemId, '2026-07-01')).toEqual({ owingCents: null, accruedCents: 0, hasBalance: true, newerOn: null });
  });
});

describe('whatItDid', () => {
  const said = (itemId: number, cents: number, day: string) => whatItDid({ itemId, txnId: pay(itemId, cents, day), today: TODAY });

  it('says what came off, and when that was the end of it', () => {
    const itemId = loan({ rate: false });
    expect(said(itemId, -50_000, '2026-09-10')).toBe('Saved. $500.00 came off what you owe.');
    expect(said(itemId, 20_000, '2026-09-11')).toBe('Saved. $200.00 was added to what you owe.');
    expect(said(itemId, -170_000, '2026-09-12')).toBe('Saved. $1,700.00 came off, and the loan is paid off.');
    expect(said(itemId, -1_000, '2026-09-13')).toBe('Saved. Nothing was owed on Sep 13, so nothing came off.');
  });

  it('says it when more was paid than was owed', () => {
    const itemId = loan({ rate: false });
    expect(said(itemId, -250_000, '2026-09-10')).toBe('Saved. $2,000.00 of the $2,500.00 came off, because that was all that was owed. The loan is paid off.');
  });

  it('says it when the money is in a balance already, or has not moved yet', () => {
    const itemId = loan({ direction: 'lent', rate: false });
    setLoanAnchor({ itemId, asOfDate: '2026-09-15', balanceCents: 150_000, source: 'reconcile', actorUserId: c.userId, at: noon(TODAY) });
    expect(said(itemId, 10_000, '2026-09-10')).toBe('Saved. It is already in the balance of Sep 15, so what is owed stays the same.');
    expect(said(itemId, 10_000, '2026-09-16')).toBe('Saved. $100.00 came off what they owe.');
    expect(said(itemId, 10_000, '2026-10-05')).toBe('Saved. It counts from Oct 5.');
  });

  it('says it when nobody gave the loan a balance', () => {
    c = setupLoanTest();
    const { itemId } = c.seedLoan({ balanceCents: null });
    expect(said(itemId, -10_000, '2026-09-10')).toBe('Saved. This loan has no balance yet, so nothing moved.');
  });
});
