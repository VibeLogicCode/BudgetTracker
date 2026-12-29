import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { recomputeLoanBalance } from '@/lib/loans';
import { figuresNow, figuresThen, HOUSEHOLD_NOW, HOUSEHOLD_PEOPLE, openHousehold, type HouseholdWho, type OpenHousehold } from '../helpers/household-2-0-1';

/**
 * A household that never puts part of a purchase on a loan reads the same figures as before,
 * everywhere. The right-hand side was written by 2.0.1 itself, so this test may never be "fixed" by
 * recording it again: a figure that moved is a figure somebody's household sees move.
 */

/**
 * The two things that may read differently: the names the app gives a purchase on a loan the
 * household owes (migration 0036), and that a loan's payment also says how large its transaction is.
 */
const RENAMED: [RegExp, string][] = [
  [/Payment to (Car loan|Line of credit|Tool loan)/g, 'Repayment from $1'],
  [/Loan from (Family loan|Line of credit)/g, 'Loan to $1'],
];
function as201(value: unknown): unknown {
  const text = JSON.stringify(value, (_key, one: unknown) => {
    if (typeof one !== 'object' || one === null || !('wholeCents' in one)) return one;
    const { wholeCents, ...payment } = one as { wholeCents: number; amountCents: number };
    expect(wholeCents).toBe(payment.amountCents);
    return payment;
  });
  return JSON.parse(RENAMED.reduce((out, [now, then]) => out.replace(now, then), text));
}

let household: OpenHousehold;
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(HOUSEHOLD_NOW) });
  household = openHousehold();
});
afterAll(() => {
  household.cleanup();
  vi.useRealTimers();
});

describe('a household from 2.0.1, opened by this version', () => {
  for (const who of Object.keys(HOUSEHOLD_PEOPLE) as HouseholdWho[]) {
    it(`reads every figure as before: ${who}`, () => {
      const now = figuresNow(who);
      const then = figuresThen(who);
      expect(Object.keys(now)).toEqual(Object.keys(then));
      for (const figure of Object.keys(then)) expect(as201(now[figure]), figure).toEqual(then[figure]);
    });
  }

  it('works every loan out again to the balance it has', () => {
    const balances = () =>
      household.sqlite.prepare('select id, current_balance_cents as cents from warranty_items where current_balance_cents is not null order by id').all() as { id: number; cents: number }[];
    const applied = () => household.sqlite.prepare('select txn_id, item_id, amount_cents, applied_cents from loan_payments order by id').all();
    const before = { balances: balances(), applied: applied() };
    expect(before.balances).toHaveLength(7);
    for (const { id } of before.balances) recomputeLoanBalance(id);
    expect({ balances: balances(), applied: applied() }).toEqual(before);
  });
});
