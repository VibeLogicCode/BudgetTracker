import { afterEach, describe, expect, it } from 'vitest';
import { setupLoanTest, type LoanTestContext } from './fixtures';
import { HOUSEHOLD_VIEWER } from '@/lib/auth/viewer';
import {
  addRateChange,
  applyPaymentMatchers,
  assignTransactionToLoan,
  backfillLoanRule,
  createLoanFromTransaction,
  debtOverTime,
  listLoanAnchors,
  loanHistory,
  loanLedger,
  payoffProjection,
  postAllDueInterest,
  restoreLoanAnchor,
  retractLoanAnchor,
  reverseLoanLinksForTransactions,
  saveLoanRule,
  setAfterBalance,
  setLoanAnchor,
  setPaymentsOf,
  unassignTransactionFromLoan,
} from '@/lib/loans';
import { saveEmailTarget, saveSmtp } from '@/lib/notify/config';

/**
 * v2.3.0. Every way a payment, a balance or a rate can reach a loan ends in the same walk, so what is
 * stored, what the page reads and what each payment did can never be three answers.
 */
let c: LoanTestContext;
afterEach(() => c?.t.cleanup());

const viewer = HOUSEHOLD_VIEWER;
const noon = (day: string) => new Date(`${day}T17:00:00.000Z`);

interface Loan {
  name?: string;
  start?: string;
  balance?: number;
  rate?: number | null;
  basis?: 'apr_monthly' | 'apr_daily' | 'simple_on_principal';
  direction?: 'owed' | 'lent';
  day?: number;
}

/** A loan set up on its first day: 12% a year by the month and added on the 1st, unless said otherwise. */
function loan(over: Loan = {}): number {
  c ??= setupLoanTest();
  const start = over.start ?? '2026-07-01';
  const balance = over.balance ?? 1_000_000;
  const { itemId } = c.seedLoan({ name: over.name, balanceCents: null, principalCents: balance, direction: over.direction ?? 'owed' });
  c.t.sqlite.prepare('update warranty_items set purchase_date = ?, posting_day = ? where id = ?').run(start, over.day ?? 1, itemId);
  setLoanAnchor({ itemId, asOfDate: start, balanceCents: balance, source: 'form', actorUserId: c.userId, at: noon(start) });
  if (over.rate !== null) {
    addRateChange({ itemId, effectiveFrom: start, rateBps: over.rate ?? 1200, basis: over.basis ?? 'apr_monthly', actorUserId: c.userId, at: noon(start) });
  }
  return itemId;
}

const start = () => {
  c = setupLoanTest();
};
const applied = (txnId: number) =>
  c.t.sqlite.prepare('select item_id as itemId, applied_cents as applied, after_balance as after from loan_payments where txn_id = ? order by id').all(txnId) as {
    itemId: number;
    applied: number;
    after: number;
  }[];
const pay = (itemId: number, txnId: number, day: string, over: { afterBalance?: boolean } = {}) =>
  assignTransactionToLoan({ txnId, itemId, viewer, at: noon(day), ...over });
const owing = (itemId: number, day: string) => loanHistory(itemId, day, viewer)!.owingCents;
const interestRows = (itemId: number) =>
  c.t.sqlite.prepare('select period_end as day, interest_cents as cents from loan_postings where item_id = ? order by period_end').all(itemId);

describe('paying what the page says is owed', () => {
  it('closes the loan, this month’s interest included', () => {
    start();
    const itemId = loan({ balance: 200_000, basis: 'apr_daily', rate: 600 });
    const today = owing(itemId, '2026-07-21');
    expect(today).toBeGreaterThan(200_000);
    const txn = c.spend('PAYOUT', -today, { date: '2026-07-21' });
    expect(pay(itemId, txn, '2026-07-21').appliedCents).toBe(today);
    expect(c.balanceOf(itemId)).toBe(0);
    expect(owing(itemId, '2026-08-15')).toBe(0);
    postAllDueInterest('2026-08-15', noon('2026-08-15'));
    expect(c.balanceOf(itemId)).toBe(0);
  });

  it('says so once, when interest was the last of it', () => {
    start();
    saveSmtp({ preset: 'brevo', host: 'h', port: 587, security: 'starttls', username: 'u', password: 'p', fromEmail: 'f@e.com', fromName: 'Budget Tracker', enabled: true });
    saveEmailTarget({ userId: c.userId, destination: 'alex@example.com', enabled: true });
    const itemId = loan({ balance: 200_000, basis: 'apr_daily', rate: 600 });
    c.t.sqlite.prepare("update warranty_items set owner_user_id = ? where id = ?").run(c.userId, itemId);
    c.t.sqlite.prepare("delete from notification_outbox").run();
    const most = c.spend('MOST', -200_000, { date: '2026-07-21' });
    pay(itemId, most, '2026-07-21');
    const paidOff = () => c.t.sqlite.prepare("select count(*) as n from notification_outbox where event_id = 'loan_paid_off'").get() as { n: number };
    const interest = owing(itemId, '2026-07-21');
    expect(interest).toBeGreaterThan(0);
    expect(paidOff().n).toBe(0);

    const rest = c.spend('REST', -interest, { date: '2026-07-21' });
    pay(itemId, rest, '2026-07-21');
    expect(owing(itemId, '2026-07-21')).toBe(0);
    expect(paidOff().n).toBe(1);
    postAllDueInterest('2026-07-21', noon('2026-07-21'));
    expect(paidOff().n).toBe(1);
  });
});

describe('a payment on the day of a balance', () => {
  it('is in that balance unless somebody says it came after', () => {
    start();
    const itemId = loan({ balance: 80_000, rate: null });
    const inside = c.spend('BEFORE', -10_000, { date: '2026-07-01' });
    expect(pay(itemId, inside, '2026-07-01')).toMatchObject({ linked: true, appliedCents: 0, insideBalanceOf: '2026-07-01' });
    expect(c.balanceOf(itemId)).toBe(80_000);

    const later = c.spend('AFTER', -10_000, { date: '2026-07-01' });
    expect(pay(itemId, later, '2026-07-01', { afterBalance: true })).toMatchObject({ linked: true, appliedCents: 10_000, insideBalanceOf: null });
    expect(c.balanceOf(itemId)).toBe(70_000);
  });

  it('can be said afterwards, and taken back', () => {
    start();
    const itemId = loan({ balance: 80_000, rate: null });
    const txn = c.spend('PAID', -10_000, { date: '2026-07-01' });
    pay(itemId, txn, '2026-07-01');
    expect(setAfterBalance({ itemId, txnId: txn, after: true, viewer, at: noon('2026-07-01') })).toBe(true);
    expect(c.balanceOf(itemId)).toBe(70_000);
    setAfterBalance({ itemId, txnId: txn, after: false, viewer, at: noon('2026-07-01') });
    expect(c.balanceOf(itemId)).toBe(80_000);
  });

  it('a new balance for that day holds everything that day', () => {
    start();
    const itemId = loan({ balance: 80_000, rate: null });
    const txn = c.spend('PAID', -10_000, { date: '2026-07-01' });
    pay(itemId, txn, '2026-07-01', { afterBalance: true });
    setLoanAnchor({ itemId, asOfDate: '2026-07-01', balanceCents: 70_000, source: 'reconcile', actorUserId: c.userId, at: noon('2026-07-01') });
    expect(c.balanceOf(itemId)).toBe(70_000);
    expect(applied(txn)).toEqual([{ itemId, applied: 0, after: 0 }]);
  });
});

describe('interest follows every way a payment arrives', () => {
  /** $10,000 at 1% a month; $5,000 paid on Jul 17 halves what the second half of July costs. */
  const right = [
    { day: '2026-08-01', cents: 7_581 },
    { day: '2026-09-01', cents: 5_076 },
  ];

  it('a saved name on an import', () => {
    start();
    const itemId = loan();
    postAllDueInterest('2026-09-18', noon('2026-09-18'));
    saveLoanRule({ itemId, merchantContains: 'LENDER', accountId: null, enabled: true });
    const txn = c.spend('LENDER', -500_000, { date: '2026-07-17' });
    expect(applyPaymentMatchers([txn], noon('2026-09-18'))).toBe(1);
    expect(interestRows(itemId)).toEqual(right);
    expect(c.balanceOf(itemId)).toBe(1_000_000 - 500_000 + 7_581 + 5_076);
  });

  it('past payments found by name', () => {
    start();
    const itemId = loan();
    postAllDueInterest('2026-09-18', noon('2026-09-18'));
    c.spend('LENDER', -500_000, { date: '2026-07-17' });
    const rule = saveLoanRule({ itemId, merchantContains: 'LENDER', accountId: null, enabled: true });
    expect(backfillLoanRule(rule, { at: noon('2026-09-18') })).toMatchObject({ linked: 1, appliedCents: 500_000 });
    expect(interestRows(itemId)).toEqual(right);
  });

  it('parts of a transaction, and undo', () => {
    start();
    const itemId = loan();
    postAllDueInterest('2026-09-18', noon('2026-09-18'));
    const txn = c.spend('LENDER', -900_000, { date: '2026-07-17' });
    setPaymentsOf({ txnId: txn, payments: [{ itemId, amountCents: 500_000, source: 'manual' }], at: noon('2026-09-18').toISOString() });
    expect(interestRows(itemId)).toEqual(right);
    setPaymentsOf({ txnId: txn, payments: [], at: noon('2026-09-18').toISOString() });
    expect(c.balanceOf(itemId)).toBe(1_020_100);
  });

  it('a deleted transaction', () => {
    start();
    const itemId = loan();
    const txn = c.spend('LENDER', -500_000, { date: '2026-07-17' });
    pay(itemId, txn, '2026-09-18');
    expect(interestRows(itemId)).toEqual(right);
    reverseLoanLinksForTransactions([txn], noon('2026-09-18'));
    expect(c.balanceOf(itemId)).toBe(1_020_100);
  });

  it('a payment taken off the loan by hand', () => {
    start();
    const itemId = loan();
    const txn = c.spend('LENDER', -500_000, { date: '2026-07-17' });
    pay(itemId, txn, '2026-09-18');
    unassignTransactionFromLoan({ txnId: txn, itemId, viewer, at: noon('2026-09-18') });
    expect(c.balanceOf(itemId)).toBe(1_020_100);
  });
});

describe('what is stored, read and counted is one answer', () => {
  it('after a rate that began earlier: the month is redone, with no correction beside it', () => {
    start();
    const itemId = loan();
    postAllDueInterest('2026-09-18', noon('2026-09-18'));
    addRateChange({ itemId, effectiveFrom: '2026-08-01', rateBps: 600, basis: 'apr_monthly', actorUserId: c.userId, at: noon('2026-09-18') });
    expect(interestRows(itemId)).toEqual([
      { day: '2026-08-01', cents: 10_000 },
      { day: '2026-09-01', cents: 5_050 },
    ]);
    expect(c.t.sqlite.prepare("select count(*) as n from loan_postings where kind = 'adjustment'").get()).toEqual({ n: 0 });
  });

  it('the sweep clears corrections an older version left, on a loan nobody touches', () => {
    start();
    const itemId = loan();
    postAllDueInterest('2026-09-18', noon('2026-09-18'));
    c.t.sqlite
      .prepare(
        `insert into loan_postings (item_id, kind, period_start, period_end, opening_cents, interest_cents, payments_cents, advances_cents, closing_cents, created_at)
         values (?, 'adjustment', '2026-08-01', '2026-09-10', 1020100, -55, 0, 0, 1020045, '2026-09-10T00:00:00.000Z')`,
      )
      .run(itemId);
    c.t.sqlite.prepare('update warranty_items set current_balance_cents = 1020045 where id = ?').run(itemId);
    postAllDueInterest('2026-09-18', noon('2026-09-18'));
    expect(c.balanceOf(itemId)).toBe(1_020_100);
    expect(interestRows(itemId)).toHaveLength(2);
  });
});

describe('a checked balance is one line in the history', () => {
  it('keeps every payment before it, and says how far out the app was, interest included', () => {
    start();
    const itemId = loan({ basis: 'apr_daily', rate: 1200 });
    const txn = c.spend('LENDER', -500_000, { date: '2026-07-17' });
    pay(itemId, txn, '2026-07-20');
    const had = owing(itemId, '2026-07-25');
    const { anchorId } = setLoanAnchor({ itemId, asOfDate: '2026-07-25', balanceCents: had + 158, source: 'reconcile', actorUserId: c.userId, at: noon('2026-07-25') });

    const history = loanHistory(itemId, '2026-07-30', viewer)!;
    expect(history.rows.filter((row) => row.kind === 'payment')).toHaveLength(1);
    expect(history.rows.find((row) => row.kind === 'checked')).toMatchObject({ id: anchorId, changeCents: 158, balanceCents: had + 158 });
    expect(applied(txn)).toEqual([{ itemId, applied: 500_000, after: 0 }]);
    expect(listLoanAnchors(itemId).at(-1)).toMatchObject({ appBalanceCents: had, differenceCents: 158 });
  });

  it('what a bank shows leaves the interest so far out, and it goes on building up', () => {
    start();
    const itemId = loan({ basis: 'apr_daily', rate: 1200 });
    const before = loanHistory(itemId, '2026-07-25', viewer)!;
    setLoanAnchor({ itemId, asOfDate: '2026-07-25', balanceCents: 1_000_000, leavesOutInterest: true, source: 'reconcile', actorUserId: c.userId, at: noon('2026-07-25') });
    const after = loanHistory(itemId, '2026-07-25', viewer)!;
    expect(after.owingCents).toBe(before.owingCents);
    expect(listLoanAnchors(itemId).at(-1)).toMatchObject({ differenceCents: 0, leavesOutInterest: true });
  });

  it('a second balance for the same day replaces the first', () => {
    start();
    const itemId = loan({ rate: null });
    for (const cents of [900_000, 950_000]) {
      setLoanAnchor({ itemId, asOfDate: '2026-07-25', balanceCents: cents, source: 'reconcile', actorUserId: c.userId, at: noon('2026-07-25') });
    }
    expect(listLoanAnchors(itemId).filter((row) => row.retractedAt === null).map((row) => row.balanceCents)).toEqual([1_000_000, 950_000]);
    expect(c.balanceOf(itemId)).toBe(950_000);
  });

  it('the only balance stays; another can go and come back', () => {
    start();
    const itemId = loan({ rate: null });
    const only = listLoanAnchors(itemId)[0]!.id;
    expect(retractLoanAnchor({ anchorId: only, itemId, actorUserId: c.userId, at: noon('2026-07-25') })).toBe('only');
    expect(c.balanceOf(itemId)).toBe(1_000_000);

    const { anchorId } = setLoanAnchor({ itemId, asOfDate: '2026-07-25', balanceCents: 900_000, source: 'reconcile', actorUserId: c.userId, at: noon('2026-07-25') });
    expect(retractLoanAnchor({ anchorId, itemId, actorUserId: c.userId, at: noon('2026-07-26') })).toBe('done');
    expect(c.balanceOf(itemId)).toBe(1_000_000);
    expect(restoreLoanAnchor({ anchorId, itemId, at: noon('2026-07-26') })).toBe(true);
    expect(c.balanceOf(itemId)).toBe(900_000);
    expect(retractLoanAnchor({ anchorId: 9_999, itemId, actorUserId: c.userId })).toBe('gone');
  });
});

describe('one transaction, one loan', () => {
  it('choosing another loan moves the whole of it', () => {
    start();
    const riley = loan({ name: 'Loan to Riley', balance: 80_000, rate: null, direction: 'lent' });
    const sam = loan({ name: 'Sam', balance: 60_000, rate: null, direction: 'lent' });
    const txn = c.spend('E-TRANSFER', 12_000, { date: '2026-07-10' });
    pay(riley, txn, '2026-07-10');
    expect(c.balanceOf(riley)).toBe(68_000);
    pay(sam, txn, '2026-07-10');
    expect(c.balanceOf(riley)).toBe(80_000);
    expect(c.balanceOf(sam)).toBe(48_000);
    expect(applied(txn)).toEqual([{ itemId: sam, applied: 12_000, after: 0 }]);
  });
});

describe('a loan started from a purchase', () => {
  it('we owe: opens at what the purchase cost, on its day, and the store keeps its name', () => {
    start();
    const txn = c.spend('SOFA WORLD', -90_000, { date: '2026-07-10' });
    const made = createLoanFromTransaction({ txnId: txn, name: 'Sofa plan', direction: 'owed', at: noon('2026-07-12') }, { ...viewer, id: c.userId });
    expect(made.balanceAfterCents).toBe(90_000);
    expect(c.balanceOf(made.itemId)).toBe(90_000);
    expect(listLoanAnchors(made.itemId)).toMatchObject([{ asOfDate: '2026-07-10', balanceCents: 90_000 }]);
    expect(c.t.sqlite.prepare('select display_description as name from transactions where id = ?').get(txn)).toEqual({ name: null });

    unassignTransactionFromLoan({ txnId: txn, itemId: made.itemId, viewer, at: noon('2026-07-12') });
    expect(c.balanceOf(made.itemId)).toBe(0);
    pay(made.itemId, txn, '2026-07-12');
    expect(c.balanceOf(made.itemId)).toBe(90_000);
  });

  it('they owe: opens at nothing, and the money lent is its first line', () => {
    start();
    const txn = c.spend('E-TRANSFER', -50_000, { date: '2026-07-10' });
    const direction = 'lent';
    const made = createLoanFromTransaction({ txnId: txn, name: 'Riley', direction, at: noon('2026-07-12') }, { ...viewer, id: c.userId });
    expect(c.balanceOf(made.itemId)).toBe(50_000);
    expect(loanHistory(made.itemId, '2026-07-12', viewer)!.rows.map((row) => [row.kind, row.balanceCents])).toEqual([
      ['opening', 0],
      ['advance', 50_000],
    ]);
  });
});

describe('done by', () => {
  it('goes by the payment that was typed, for what they owe as well', () => {
    start();
    for (const direction of ['owed', 'lent'] as const) {
      const itemId = loan({ balance: 120_000, rate: null, direction });
      c.t.sqlite.prepare("update warranty_items set billing_cycle = 'monthly', billing_amount_cents = 10000 where id = ?").run(itemId);
      expect(payoffProjection(itemId, '2026-07-15')).toEqual({ monthlyAppliedCents: 10_000, projectedPayoffMonth: '2027-07' });
    }
  });

  it('without one, past payments count from the month the loan was set up', () => {
    start();
    const itemId = loan({ balance: 120_000, rate: null, start: '2026-05-10' });
    for (const month of ['05', '06']) pay(itemId, c.spend('PAID', -10_000, { date: `2026-${month}-20` }), '2026-07-15');
    // Two payments in two months, not in six.
    expect(payoffProjection(itemId, '2026-07-15')).toEqual({ monthlyAppliedCents: 10_000, projectedPayoffMonth: '2027-05' });
  });
});

describe('debt over time', () => {
  it('is what the loan page says was owed at the end of each month, and today for this one', () => {
    start();
    const itemId = loan({ basis: 'apr_daily', rate: 1200, start: '2026-07-10' });
    pay(itemId, c.spend('LENDER', -500_000, { date: '2026-08-17' }), '2026-09-18');
    expect(debtOverTime(4, { today: '2026-09-18' })).toEqual([
      { month: '2026-06', owedCents: 0, lentCents: null, interestCents: 0, flat: false },
      { month: '2026-07', owedCents: owing(itemId, '2026-07-31'), lentCents: null, interestCents: 0, flat: false },
      { month: '2026-08', owedCents: owing(itemId, '2026-08-31'), lentCents: null, interestCents: loanLedger(itemId, '2026-08-31', viewer)!.interestPostedSinceStartCents, flat: false },
      { month: '2026-09', owedCents: owing(itemId, '2026-09-18'), lentCents: null, interestCents: loanLedger(itemId, '2026-09-18', viewer)!.interestPostedSinceStartCents, flat: false },
    ]);
  });

  it('before the first balance it stays at that balance, and says so', () => {
    start();
    const itemId = loan({ rate: null, start: '2026-09-05', balance: 300_000 });
    c.t.sqlite.prepare("update warranty_items set purchase_date = '2026-07-20' where id = ?").run(itemId);
    expect(debtOverTime(4, { today: '2026-09-18' }).map((point) => [point.month, point.owedCents, point.flat])).toEqual([
      ['2026-06', 0, false],
      ['2026-07', 300_000, true],
      ['2026-08', 300_000, true],
      ['2026-09', 300_000, false],
    ]);
  });
});
