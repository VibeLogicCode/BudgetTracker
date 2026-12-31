import { afterEach, describe, expect, it } from 'vitest';
import { setupLoanTest, type LoanTestContext } from './fixtures';
import { HOUSEHOLD_VIEWER } from '@/lib/auth/viewer';
import { setLoanBalanceCheck } from '@/lib/loan-balance-checks';
import { assignTransactionToLoan, itemLedger, listLoanAnchors, listRateHistory, loanDetail, loanHistory, releaseLoanNames, setLoanAnchor, typedPaymentsOn } from '@/lib/loans';
import { setLoanPart } from '@/lib/splits';
import { createManualTransaction } from '@/lib/transactions';
import { createWarrantyItem, deleteWarrantyItem, getWarrantyItem, updateWarrantyItem, type WarrantyInput } from '@/lib/warranty/items';

/** What editing or deleting a loan does to it (v2.3.0). */
let c: LoanTestContext;
afterEach(() => c.t.cleanup());

const viewer = HOUSEHOLD_VIEWER;
const at = (day: string) => `${day}T17:00:00.000Z`;
const TODAY = '2026-09-18';

/** $10,000 at 12% by the month from Jul 1, unless said otherwise. */
function input(over: Partial<WarrantyInput> = {}): WarrantyInput {
  return {
    name: 'Tool loan',
    vendor: null,
    model: null,
    serial: null,
    purchaseDate: '2026-07-01',
    warrantyMonths: null,
    isLifetime: false,
    priceCents: null,
    ownerUserId: c.userId,
    transactionId: null,
    typeId: c.typeId,
    notes: null,
    principalCents: 1_000_000,
    interestRateBps: 1200,
    interestRateBasis: 'apr_monthly',
    ...over,
  };
}
const add = (over: Partial<WarrantyInput> = {}) => createWarrantyItem(input({ currentBalanceCents: 1_000_000, ...over }), [], at(TODAY));
const edit = (id: number, over: Partial<WarrantyInput>) => updateWarrantyItem(id, input(over), at(TODAY));
const pay = (itemId: number, cents: number, day: string) => {
  const txnId = c.spend('LENDER', cents, { date: day });
  assignTransactionToLoan({ txnId, itemId, viewer, at: new Date(at(TODAY)) });
  return txnId;
};
const owing = (itemId: number) => loanHistory(itemId, TODAY, viewer)!.owingCents;
const start = () => {
  c = setupLoanTest();
};

describe('editing a loan', () => {
  it('never moves its balance', () => {
    start();
    const id = add();
    pay(id, -200_000, '2026-09-10');
    const before = { stored: c.balanceOf(id), owing: owing(id), checks: listLoanAnchors(id) };
    edit(id, { name: 'Workshop loan', currentBalanceCents: 1, balanceAsOfDate: '2026-09-01' });
    expect(getWarrantyItem(id, viewer)!.name).toBe('Workshop loan');
    expect({ stored: c.balanceOf(id), owing: owing(id), checks: listLoanAnchors(id) }).toEqual(before);
  });

  it('works the interest out again when the day it is added changes', () => {
    start();
    const id = add();
    edit(id, { postingDay: 15 });
    // Half of July and two whole months, with nothing left on the old day.
    const days = c.t.sqlite.prepare('select period_end as day from loan_postings where item_id = ? order by period_end').all(id);
    expect(days).toEqual([{ day: '2026-07-15' }, { day: '2026-08-15' }, { day: '2026-09-15' }]);
    expect(c.balanceOf(id)).toBe(loanHistory(id, TODAY, viewer)!.postedBalanceCents);
  });

  it('works it out again when it is charged on another original amount', () => {
    start();
    const id = add({ interestRateBasis: 'simple_on_principal' });
    expect(c.balanceOf(id)).toBe(1_020_000);
    edit(id, { interestRateBasis: 'simple_on_principal', principalCents: 2_000_000 });
    expect(c.balanceOf(id)).toBe(1_040_000);
  });

  it('takes the first balance and the first rate along when the start day is put right', () => {
    start();
    const id = add();
    edit(id, { purchaseDate: '2026-06-01' });
    expect(listLoanAnchors(id).map((row) => row.asOfDate)).toEqual(['2026-06-01']);
    expect(listRateHistory(id).map((row) => row.effectiveFrom)).toEqual(['2026-06-01']);
    // June, July and August at 1%.
    expect(c.balanceOf(id)).toBe(1_030_301);
    expect(getWarrantyItem(id, viewer)!.balanceUpdatedAt!.slice(0, 10)).toBe('2026-06-01');
  });

  it('leaves a balance that is not from the start day where it is', () => {
    start();
    const id = add({ balanceAsOfDate: '2026-08-10' });
    edit(id, { purchaseDate: '2026-06-01' });
    expect(listLoanAnchors(id).map((row) => row.asOfDate)).toEqual(['2026-08-10']);
  });

  it('does not start after a payment or a later balance, and saves nothing then', () => {
    start();
    const id = add();
    pay(id, -200_000, '2026-07-20');
    expect(() => edit(id, { name: 'Other', purchaseDate: '2026-08-01' })).toThrow(/payment from Jul 20/);
    expect(getWarrantyItem(id, viewer)).toMatchObject({ name: 'Tool loan', purchaseDate: '2026-07-01' });
    const other = add();
    setLoanAnchor({ itemId: other, asOfDate: '2026-08-01', balanceCents: 900_000, source: 'reconcile', actorUserId: null, at: new Date(at(TODAY)) });
    expect(() => edit(other, { purchaseDate: '2026-08-05' })).toThrow(/balance from Aug 1/);
  });

  it('keeps who owes once there is a payment on it', () => {
    start();
    const id = add();
    edit(id, { loanDirection: 'lent' });
    expect(getWarrantyItem(id, viewer)!.loanDirection).toBe('lent');
    pay(id, 200_000, '2026-09-10');
    expect(() => edit(id, { loanDirection: 'owed' })).toThrow('Who owes cannot change once there are payments on the loan.');
    expect(getWarrantyItem(id, viewer)!.loanDirection).toBe('lent');
  });
});

describe('a first rate', () => {
  it('counts from the day the form says', () => {
    start();
    const id = add({ interestRateBps: null, interestRateBasis: null });
    edit(id, { rateEffectiveFrom: '2026-09-01' });
    expect(c.balanceOf(id)).toBe(1_000_000);
    expect(listRateHistory(id).map((row) => row.effectiveFrom)).toEqual(['2026-09-01']);
  });
});

describe('deleting a loan', () => {
  it('gives its transactions the bank’s name back', () => {
    start();
    const id = add();
    const txnId = pay(id, -200_000, '2026-09-10');
    const name = () => c.t.sqlite.prepare('select display_description as name, display_source as source from transactions where id = ?').get(txnId);
    expect(name()).toEqual({ name: 'Payment to Tool loan', source: 'loan' });
    expect(releaseLoanNames(id, at(TODAY))).toEqual([txnId]);
    expect(name()).toEqual({ name: null, source: null });
    expect(deleteWarrantyItem(id)).toBe(true);
  });

  it('knows which payments were typed in here', () => {
    start();
    const id = add();
    pay(id, -200_000, '2026-09-10');
    c.t.sqlite.prepare("update transactions set origin = 'csv'").run();
    const typed = createManualTransaction({ accountId: c.accountId, date: '2026-09-11', description: 'Cash', amountCents: -5_000, categoryId: null, attributedUserId: null, userId: c.userId, actorRole: 'admin' });
    assignTransactionToLoan({ txnId: typed, itemId: id, viewer, at: new Date(at(TODAY)) });
    expect(typedPaymentsOn(id, viewer)).toEqual([typed]);
  });

  it('never counts a typed transaction that is only partly on it', () => {
    start();
    const id = add({ loanDirection: 'lent' });
    // Pay typed in by hand, with a repayment in it: deleting the loan must not delete the pay.
    const pay = createManualTransaction({ accountId: c.accountId, date: '2026-09-11', description: 'ACME TOOLS INC', amountCents: 210_000, categoryId: null, attributedUserId: null, userId: c.userId, actorRole: 'admin' });
    setLoanPart({ txnId: pay, itemId: id, amountCents: 30_000, viewer, at: new Date(at(TODAY)) });
    expect(itemLedger(id, viewer).rows).toEqual([expect.objectContaining({ txnId: pay, amountCents: 30_000, wholeCents: 210_000, typed: false })]);
    expect(typedPaymentsOn(id, viewer)).toEqual([]);
  });
});

describe('what the summary says', () => {
  it('is not paid off while there is interest to pay', () => {
    start();
    const id = add({ interestRateBasis: 'apr_daily' });
    pay(id, -c.balanceOf(id)!, '2026-09-10');
    const { summary, history } = loanDetail(id, TODAY, viewer)!;
    expect(c.balanceOf(id)).toBe(0);
    expect(summary.owingTodayCents).toBe(history!.owingCents);
    expect(summary.accruedCents).toBeGreaterThan(0);
    expect(summary.payoffFraction).toBeLessThan(1);
  });

  it('asks nobody to check money the household lent', () => {
    start();
    const lent = add({ loanDirection: 'lent' });
    const owed = add();
    expect(loanDetail(lent, '2026-12-18', viewer)!.summary).toMatchObject({ checkedOn: '2026-07-01', checkIsOld: false });
    expect(loanDetail(owed, '2026-12-18', viewer)!.summary.checkIsOld).toBe(true);
    // "Still right" on Home answers it here as well, for as long as a balance would.
    setLoanBalanceCheck({ itemId: owed, on: '2026-12-01', checked: true });
    expect(loanDetail(owed, '2026-12-18', viewer)!.summary.checkIsOld).toBe(false);
    expect(loanDetail(owed, '2027-03-18', viewer)!.summary.checkIsOld).toBe(true);
  });
});
