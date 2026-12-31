import { describe, expect, it } from 'vitest';
import type { DayFigure, ItemLedgerRow, LookedBack, PaymentPreview } from '@/lib/loans';
import { buildHistory, type HistoryInput, type LedgerMonth } from '@/lib/loans/ledger';
import type { LoanLine } from '@/lib/loans/lines';
import { checkWords, lineNote, lineTitle, lineWorking, lookedBackWords, nowWords, periodLabel, previewWords, signedMoney } from '@/app/(app)/bills/loan-words';
import { payoffWords } from '@/app/(app)/bills/words';

const today = '2026-12-31';
const line = (over: Partial<LoanLine>): LoanLine => ({ key: 'k', kind: 'payment', state: 'counted', date: '2026-12-12', changeCents: -500_00, balanceCents: 1_005_18, interestCents: 0, onCheckDay: false, ...over });
const payment = (over: Partial<ItemLedgerRow> = {}): ItemLedgerRow => ({
  txnId: 1,
  date: '2026-12-12',
  merchant: 'Repayment from Sam',
  accountName: 'Joint Chequing',
  accountId: 1,
  amountCents: 500_00,
  wholeCents: 500_00,
  appliedCents: 500_00,
  source: 'manual',
  typed: true,
  notes: null,
  afterBalance: true,
  ...over,
});
const loan = { direction: 'lent', name: 'Loan to Sam', firstBalanceOn: '2026-11-10', today } as const;

describe('a line of the history', () => {
  it('is called the same thing everywhere, by which way the loan goes', () => {
    const titles = (direction: 'lent' | 'owed') => (['opening', 'advance', 'payment', 'interest', 'checked'] as const).map((kind) => lineTitle(line({ kind }), direction));
    expect(titles('lent')).toEqual(['Owed at the start', 'You lent', 'They paid', 'Interest added', 'Balance checked']);
    expect(titles('owed')).toEqual(['Owed at the start', 'Borrowed', 'Payment', 'Interest added', 'Balance checked']);
  });

  it('says what a payment covered, or else where it came from', () => {
    expect(lineNote(line({ interestCents: 5_18, payment: payment() }), loan)).toBe('$5.18 interest, $494.82 off the loan');
    expect(lineNote(line({ payment: payment() }), loan)).toBe('Joint Chequing');
    // A name the app gave it says nothing the title does not.
    expect(lineNote(line({ payment: payment({ merchant: 'MAPLE LENDING', typed: false }) }), loan)).toBe('MAPLE LENDING, Joint Chequing');
  });

  it('says so when only a part of the money is on the loan', () => {
    expect(lineNote(line({ payment: payment({ wholeCents: 2_000_00 }) }), loan)).toBe('Joint Chequing, part of $2,000.00');
    expect(lineNote(line({ changeCents: -300_00, payment: payment({ appliedCents: 300_00 }) }), loan)).toBe('$300.00 of the $500.00, which was all that was owed');
  });

  it('says why a payment has no balance beside it', () => {
    expect(lineNote(line({ state: 'inside', balanceCents: null, payment: payment() }), loan)).toBe('Already in the balance of Nov 10');
    expect(lineNote(line({ state: 'ahead', date: '2027-01-05', balanceCents: null, payment: payment() }), loan)).toBe('Counts from Jan 5, 2027');
  });

  it('says how many days of interest, and at what rate', () => {
    const interest = (detail: LoanLine['detail']) => lineNote(line({ kind: 'interest', changeCents: 5_18, detail }), loan);
    expect(interest({ rateBps: 600, basis: 'apr_daily', daysCounted: 21, cycleDays: 30 })).toBe('21 days at 6%');
    expect(interest({ rateBps: 695, basis: 'apr_daily', daysCounted: 1, cycleDays: 30 })).toBe('1 day at 6.95%');
    expect(interest({ rateBps: 100, basis: 'per_month', daysCounted: 30, cycleDays: 30 })).toBe('30 days at 1% a month');
    expect(interest({ rateBps: 600, basis: 'apr_daily', daysCounted: 30, cycleDays: 30, rateFrom: '2026-11-18' })).toBe('At 6% from Nov 18');
  });

  it('shows the sum behind a charge', () => {
    const working = (changeCents: number, detail: LoanLine['detail'], balanceCents = 1_500_00 + changeCents) => lineWorking(line({ kind: 'interest', changeCents, balanceCents, detail }));
    const base = { rateBps: 600, daysCounted: 21, cycleDays: 30, averageDailyBalanceCents: 1_500_00 };
    expect(working(5_18, { ...base, basis: 'apr_daily' })).toBe('Worked out daily on $1,500.00. That is about 25 cents a day.');
    expect(working(72_00, { ...base, basis: 'apr_daily', averageDailyBalanceCents: 20_000_00 })).toBe('Worked out daily on an average of $20,000.00. That is about $3.43 a day.');
    expect(working(5_25, { ...base, basis: 'apr_monthly' })).toBe('A twelfth of 6% on $1,500.00, for 21 of the month’s 30 days.');
    expect(working(7_50, { ...base, basis: 'apr_monthly', daysCounted: 30 })).toBe('A twelfth of 6% on $1,500.00.');
    expect(working(5_18, { ...base, basis: 'apr_daily', carriedCents: 2_00 })).toContain('$2.00 of it had built up before the balance was checked.');
    expect(working(5_18, { ...base, basis: 'apr_daily', settledCents: 1_00 })).toContain('Another $1.00 was covered by a payment before.');
    expect(lineWorking(line({}))).toBeNull();
  });

  it('says how far a checked balance moved it', () => {
    const checked = (changeCents: number) => lineNote(line({ kind: 'checked', changeCents }), loan);
    expect(checked(1_58)).toBe('$1.58 more than the app had');
    expect(checked(-1_58)).toBe('$1.58 less than the app had');
    expect(checked(0)).toBe('The app had the same');
  });

  it('puts the sign in front of the dollars', () => {
    expect([200_00, -500_00, 0].map(signedMoney)).toEqual(['+$200.00', '−$500.00', '$0.00']);
  });
});

describe('a period', () => {
  const month = (from: string, to: string, open = false) => periodLabel({ from, to, open } as LedgerMonth, today);
  it('is a month where it is one, and two days where it is not', () => {
    expect(month('2026-11-01', '2026-12-01')).toBe('November');
    expect(month('2025-11-01', '2025-12-01')).toBe('November 2025');
    expect(month('2026-11-10', '2026-12-01')).toBe('Nov 10 to Dec 1');
    expect(month('2026-12-01', today, true)).toBe('Dec 1 to today');
  });
});

describe('the line under the figure', () => {
  const input = (over: Partial<HistoryInput> = {}): HistoryInput => ({
    checks: [{ date: '2026-11-10', balanceCents: 1_500_00, leavesOutInterest: false }],
    principalCents: null,
    postingDay: 1,
    rateHistory: [{ effectiveFrom: '2026-11-10', rateBps: 600, basis: 'apr_daily' }],
    movements: [],
    today,
    ...over,
  });
  const words = (over: Partial<HistoryInput> = {}) => {
    const facts = input(over);
    const rate = facts.rateHistory.at(-1);
    return nowWords({ history: buildHistory(facts), rateBps: rate?.rateBps ?? null, basis: rate?.basis ?? null, today: facts.today });
  };

  it('says what is in it, when the interest joins, and the rate', () => {
    expect(words()).toMatch(/^\$1,505\.18, plus \$7\.\d\d interest so far this month\. It is added on Jan 1\. The rate is 6% a year\.$/);
  });

  it('counts from the day it really counts from', () => {
    expect(words({ today: '2026-11-25' })).toContain('interest since Nov 10. It is added on Dec 1.');
    const checked = [input().checks[0]!, { date: '2026-12-10', balanceCents: 1_500_00, leavesOutInterest: false }];
    expect(words({ checks: checked })).toContain('interest since Dec 10.');
    // One that leaves the interest out goes on from the first of the month.
    expect(words({ checks: [checked[0]!, { ...checked[1]!, leavesOutInterest: true }] })).toContain('interest so far this month.');
    expect(words({ rateHistory: [{ effectiveFrom: '2026-12-18', rateBps: 600, basis: 'apr_daily' }] })).toContain('interest since Dec 18.');
  });

  it('never promises to add nothing', () => {
    expect(words({ today: '2026-12-01' })).toBe('Interest is added on Jan 1. The rate is 6% a year.');
    expect(words({ checks: [{ date: '2026-11-10', balanceCents: 0, leavesOutInterest: false }] })).toBe('Paid off.');
  });

  it('is short on a loan without interest', () => {
    expect(words({ rateHistory: [] })).toBe('');
    expect(words({ rateHistory: [{ effectiveFrom: '2026-11-10', rateBps: 0, basis: 'none' }] })).toBe('No interest.');
    expect(words({ rateHistory: [{ effectiveFrom: '2026-11-10', rateBps: 100, basis: 'per_month' }] })).toContain('The rate is 1% a month.');
  });
});

describe('what a payment will do', () => {
  const preview = (over: Partial<PaymentPreview> = {}): PaymentPreview => ({ appliedCents: 500_00, interestCents: 5_18, owingCents: 1_005_18, insideBalanceOf: null, balanceOn: null, ...over });
  const say = (over: Partial<PaymentPreview>, amountCents = 500_00, isPayment = true) => previewWords(preview(over), { amountCents, isPayment, date: '2026-12-12', today });

  it('says what is left, and what it covered', () => {
    expect(say({})).toEqual({ title: 'That leaves $1,005.18.', note: '$494.82 off the loan and $5.18 interest.' });
    expect(say({ interestCents: 0 })).toEqual({ title: 'That leaves $1,005.18.', note: 'All of it comes off the loan.' });
    expect(say({ interestCents: 500_00 }).note).toBe('All of it is interest.');
  });

  it('says when it pays the loan off, and when it is too much', () => {
    expect(say({ owingCents: 0 }).title).toBe('This pays off the loan.');
    expect(say({ owingCents: 0 }, 800_00)).toEqual({ title: 'This pays off the loan.', note: '$494.82 off the loan and $5.18 interest. The other $300.00 is more than was owed.' });
    expect(say({ appliedCents: 0, interestCents: 0, owingCents: 0 })).toEqual({ title: 'Nothing was owed on Dec 12.', note: 'So nothing comes off.' });
  });

  it('says when a balance has it already', () => {
    expect(say({ appliedCents: 0, insideBalanceOf: '2026-12-15' })).toEqual({ title: 'What is owed stays the same.', note: 'It is already in the balance of Dec 15.' });
  });

  it('says what more money makes it', () => {
    expect(say({ interestCents: 0, owingCents: 2_005_18 }, 500_00, false)).toEqual({ title: 'That makes it $2,005.18.', note: null });
  });
});

describe('what a checked balance will do', () => {
  const figure = (over: Partial<DayFigure> = {}): DayFigure => ({ owingCents: 4_234_52, accruedCents: 22_82, hasBalance: false, newerOn: null, ...over });
  const say = (typedCents: number | null, over: Partial<DayFigure> = {}, leavesOutInterest = false) => checkWords({ typedCents, figure: figure(over), leavesOutInterest, date: '2026-12-28', today });

  it('holds it against what the app has for that day', () => {
    expect(say(null)).toEqual({ title: 'The app has $4,234.52 for Dec 28.', note: null });
    expect(say(4_236_10)).toEqual({ title: 'The app has $4,234.52 for Dec 28.', note: '$1.58 more goes in as one line. Everything before it stays.' });
    expect(say(4_230_00).note).toBe('$4.52 less goes in as one line. Everything before it stays.');
    expect(say(4_234_52).note).toBe('That is the same.');
  });

  it('leaves the interest so far out of both, when it is not in the balance', () => {
    expect(say(4_211_70, {}, true)).toEqual({ title: 'The app has $4,211.70 for Dec 28, without $22.82 interest so far.', note: 'That is the same.' });
  });

  it('says when a newer balance still decides, and when it takes the place of one', () => {
    expect(say(4_236_10, { newerOn: '2026-12-30' }).note).toBe('$1.58 more goes in as one line. What is owed today still counts from the balance of Dec 30.');
    expect(say(4_236_10, { hasBalance: true }).note).toContain('It takes the place of the balance already there for that day.');
  });

  it('says what the first one is', () => {
    expect(say(4_236_10, { owingCents: null, accruedCents: 0 })).toEqual({ title: 'This is the first balance.', note: 'The loan counts from it. Payments before Dec 28 are taken as already in it.' });
    expect(say(4_236_10, { owingCents: null, accruedCents: 0, newerOn: '2026-12-30' }).title).toBe('The app has nothing for Dec 28.');
  });
});

describe('what looking back for past payments did', () => {
  const back = (over: Partial<LookedBack> = {}): LookedBack => ({ linked: 4, appliedCents: 7_380_00, inBalance: 0, txnIds: [1, 2, 3, 4], ...over });

  it('says how many, what they took off, and which the balance had already', () => {
    expect(lookedBackWords(back(), 'owed')).toBe('4 past payments linked, $7,380.00 taken off the balance.');
    expect(lookedBackWords(back({ linked: 1 }), 'owed')).toBe('1 past payment linked, $7,380.00 taken off the balance.');
    expect(lookedBackWords(back({ linked: 6, inBalance: 2 }), 'owed')).toBe('6 past payments linked, $7,380.00 taken off the balance. 2 were in it already.');
    expect(lookedBackWords(back({ linked: 5, inBalance: 1 }), 'owed')).toBe('5 past payments linked, $7,380.00 taken off the balance. 1 was in it already.');
    expect(lookedBackWords(back({ linked: 2, inBalance: 2, appliedCents: 0 }), 'owed')).toBe('2 past payments linked. The balance has them already.');
    expect(lookedBackWords(back({ linked: 0, appliedCents: 0 }), 'owed')).toBe('Nothing from the last 12 months was found.');
  });

  it('is more lent, not less, on money we lent', () => {
    expect(lookedBackWords(back(), 'lent')).toBe('4 past transactions linked, $7,380.00 added to the balance.');
  });
});

describe('how much is paid off', () => {
  it('is never all of it while something is owed', () => {
    expect(payoffWords(0.9999, null)).toBe('99% paid off');
    expect(payoffWords(1, null)).toBe('100% paid off');
  });
});
