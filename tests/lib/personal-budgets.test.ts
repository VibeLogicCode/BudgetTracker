import { afterEach, describe, expect, it } from 'vitest';
import { personalBudgetsOn, setPersonalBudgets } from '@/lib/personal-budgets';
import { getSetting, setSetting } from '@/lib/settings';
import { createTestDb, type TestDb } from '../helpers/db';

let t: TestDb | null = null;
afterEach(() => {
  t?.cleanup();
  t = null;
});

describe('the personal budgets setting', () => {
  it('is off until somebody turns it on, and stored as on or off', () => {
    t = createTestDb();
    expect(personalBudgetsOn()).toBe(false);
    setPersonalBudgets(true);
    expect([personalBudgetsOn(), getSetting('personal_budgets')]).toEqual([true, 'on']);
    setPersonalBudgets(false);
    expect([personalBudgetsOn(), getSetting('personal_budgets')]).toEqual([false, 'off']);
    setSetting('personal_budgets', 'yes');
    expect(personalBudgetsOn()).toBe(false);
  });
});
