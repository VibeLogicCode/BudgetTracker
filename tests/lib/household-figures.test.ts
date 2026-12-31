import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { postAllDueInterest } from '@/lib/loans';
import { expectFiguresAsBefore, HOUSEHOLD_NOW, HOUSEHOLD_TODAY, HOUSEHOLD_PEOPLE, openHousehold, type HouseholdWho, type OpenHousehold } from '../helpers/household-2-0-1';

/**
 * A household that never puts part of a purchase on a loan reads the same figures as before,
 * everywhere. The right-hand side was written by 2.0.1 itself, so this test may never be "fixed" by
 * recording it again: a figure that moved is a figure somebody's household sees move.
 */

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
      expectFiguresAsBefore(who);
    });
  }

  it('works every loan out again to the balance it has', () => {
    const balances = () =>
      household.sqlite.prepare('select id, current_balance_cents as cents from warranty_items where current_balance_cents is not null order by id').all() as { id: number; cents: number }[];
    const applied = () =>
      household.sqlite
        .prepare('select p.txn_id, p.item_id, p.amount_cents, p.applied_cents, t.date from loan_payments p join transactions t on t.id = p.txn_id order by p.id')
        .all() as { item_id: number; amount_cents: number; applied_cents: number; date: string }[];
    const before = { balances: balances(), applied: applied() };
    expect(before.balances).toHaveLength(7);
    postAllDueInterest(HOUSEHOLD_TODAY);
    expect(balances()).toEqual(before.balances);
    // The car loan's 2025 payments say what they did on their day, though the year-end balance holds them.
    const hidden = (row: (typeof before.applied)[number]) => row.item_id === 1 && row.date < '2026-01-01';
    expect(before.applied.filter(hidden).map((row) => row.applied_cents)).toEqual(Array(12).fill(0));
    expect(applied()).toEqual(before.applied.map((row) => (hidden(row) ? { ...row, applied_cents: row.amount_cents } : row)));
  });
});
