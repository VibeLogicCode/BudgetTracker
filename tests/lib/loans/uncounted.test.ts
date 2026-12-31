import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addInstallment, listInstallments } from '@/lib/warranty/installments';
import { HOUSEHOLD_VIEWER } from '@/lib/auth/viewer';
import {
  assignTransactionToBill,
  assignTransactionToLoan,
  backfillLoanRule,
  listLoanRules,
  saveLoanRule,
  uncountedPayments,
  undoLoanRule,
} from '@/lib/loans';
import { createWarrantyItem, type WarrantyInput } from '@/lib/warranty/items';
import { setupLoanTest, type LoanTestContext } from './fixtures';

/** Payments of a loan that sit in the accounts and are not on it yet (v2.3.0). */
let c: LoanTestContext;
beforeEach(() => {
  c = setupLoanTest();
});
afterEach(() => c.t.cleanup());

const TODAY = '2026-12-18';
const NOW = new Date(`${TODAY}T17:00:00.000Z`);
const LENDER = 'MAPLE BANK MORTGAGE';

function loan(over: Partial<WarrantyInput> = {}): number {
  return createWarrantyItem(
    {
      name: 'Mortgage',
      vendor: null,
      model: null,
      serial: null,
      purchaseDate: '2025-03-01',
      warrantyMonths: null,
      isLifetime: false,
      priceCents: null,
      ownerUserId: c.userId,
      transactionId: null,
      typeId: c.typeId,
      notes: null,
      billingCycle: 'monthly',
      billingAmountCents: 184_500,
      currentBalanceCents: 24_000_000,
      balanceAsOfDate: '2026-09-01',
      ...over,
    },
    [],
    NOW.toISOString(),
  );
}
/** One payment on the 3rd of each month named. */
const paid = (months: string[], cents = -184_500, name = LENDER) => months.map((month) => c.spend(name, cents, { date: `${month}-03` }));

describe('payments that are not counted', () => {
  it('are the ones of the regular payment, to one name, since the newest balance', () => {
    const id = loan();
    expect(uncountedPayments(id, TODAY)).toBeNull();
    paid(['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
    paid(['2026-10'], -184_500, 'CORNER BISTRO');
    paid(['2026-11'], -9_900);
    expect(uncountedPayments(id, TODAY)).toEqual({ merchantContains: LENDER, count: 4, amountCents: 184_500 });
  });

  it('are not guessed at from one payment that happens to be that much', () => {
    const id = loan();
    paid(['2026-10']);
    expect(uncountedPayments(id, TODAY)).toBeNull();
    paid(['2026-08']);
    expect(uncountedPayments(id, TODAY)?.count).toBe(1);
  });

  it('are not offered once a name finds them, on money we lent, or without a regular payment', () => {
    paid(['2026-10', '2026-11', '2026-12']);
    expect(uncountedPayments(loan({ loanDirection: 'lent' }), TODAY)).toBeNull();
    expect(uncountedPayments(loan({ billingCycle: null, billingAmountCents: null }), TODAY)).toBeNull();
    const id = loan();
    expect(uncountedPayments(id, TODAY)?.count).toBe(3);
    saveLoanRule({ itemId: id, merchantContains: LENDER, accountId: null, enabled: true });
    expect(uncountedPayments(id, TODAY)).toBeNull();
  });

  it('leave out what is on a loan or a bill already, transfers, and money that came in', () => {
    const id = loan();
    const [first] = paid(['2026-09', '2026-10', '2026-11', '2026-12']);
    assignTransactionToLoan({ txnId: first!, itemId: loan({ name: 'Other' }), viewer: HOUSEHOLD_VIEWER, at: NOW });
    c.spend(LENDER, -184_500, { date: '2026-12-04', isTransfer: true });
    c.spend(LENDER, 184_500, { date: '2026-12-05' });
    expect(uncountedPayments(id, TODAY)?.count).toBe(3);
  });
});

describe('looking back for past payments', () => {
  const lookBack = (itemId: number, merchantContains = LENDER) => {
    const ruleId = saveLoanRule({ itemId, merchantContains, accountId: null, enabled: true });
    return { ruleId, ...backfillLoanRule(ruleId, { at: NOW }) };
  };

  it('says which were already in the balance', () => {
    const id = loan();
    const ids = paid(['2026-07', '2026-08', '2026-10', '2026-11']);
    expect(lookBack(id)).toMatchObject({ linked: 4, appliedCents: 369_000, inBalance: 2, txnIds: ids });
    expect(c.balanceOf(id)).toBe(24_000_000 - 369_000);
  });

  it('takes only what the name would take on its own: about the regular payment, and paying no bill', () => {
    const id = loan();
    const [, tax] = paid(['2026-10', '2026-11']);
    paid(['2026-12'], -1_200);
    const billType = c.t.sqlite.prepare(`select id from warranty_item_types where kind = 'bill' limit 1`).get() as { id: number };
    const bill = createWarrantyItem({ name: 'Property tax', vendor: null, model: null, serial: null, purchaseDate: '2026-01-01', warrantyMonths: null, isLifetime: false, priceCents: null, ownerUserId: c.userId, transactionId: null, typeId: billType.id, notes: null });
    addInstallment({ itemId: bill, dueDate: '2026-11-03', amountCents: 184_500 });
    expect(assignTransactionToBill({ txnId: tax!, itemId: bill }).linked).toBe(true);
    expect(lookBack(id)).toMatchObject({ linked: 1, appliedCents: 184_500 });
    expect(listInstallments(bill, TODAY, 7)[0]?.paidTxnId).toBe(tax);
  });

  it('does not take the purchase a loan was made from as a payment on it', () => {
    const bought = c.spend('ACME TOOLS INC', -90_000, { date: '2026-10-05' });
    const itemId = loan({ name: 'Table saw', transactionId: bought, purchaseDate: '2026-10-05', balanceAsOfDate: '2026-10-05', currentBalanceCents: 90_000, billingCycle: null, billingAmountCents: null });
    c.spend('ACME TOOLS INC', -15_000, { date: '2026-11-05' });
    expect(lookBack(itemId, 'ACME TOOLS')).toMatchObject({ linked: 1, appliedCents: 15_000, inBalance: 0 });
    expect(c.balanceOf(itemId)).toBe(75_000);
  });

  it('can be taken back whole: the name, and the payments it linked', () => {
    const id = loan();
    const [byHand] = paid(['2026-10', '2026-11', '2026-12']);
    assignTransactionToLoan({ txnId: byHand!, itemId: id, viewer: HOUSEHOLD_VIEWER, at: NOW });
    const { ruleId, txnIds } = lookBack(id);
    expect(txnIds).toHaveLength(2);
    expect(undoLoanRule({ ruleId, itemId: id, txnIds: [...txnIds, byHand!], at: NOW })).toBe(true);
    expect(listLoanRules(id)).toEqual([]);
    // What a person put there stays, whatever the request names.
    expect(c.balanceOf(id)).toBe(24_000_000 - 184_500);
    expect(undoLoanRule({ ruleId, itemId: id, txnIds, at: NOW })).toBe(false);
  });
});
