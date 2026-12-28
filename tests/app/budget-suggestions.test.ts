import { describe, it, expect, afterAll, vi, afterEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { createSeededTestDb, categoryIdByName, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { budgetProgress, budgetTotals, clearBudget, effectiveBudget, resolveBudget, saveBudgetRow, setRollover, upsertBudget } from '@/lib/budgets';
import { SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { nowIso } from '@/lib/clock';
import { addMonths, currentMonth } from '@/lib/dates';
import { readEnv } from '@/lib/env';

let currentUser: {
  id: number;
  name: string;
  username: string;
  role: 'admin' | 'member';
  /** Undefined reads as 'household' to ownerScope; only the refusal tests name 'self'. */
  visibility?: 'household' | 'self';
} = {
  id: 1,
  name: 'Alice',
  username: 'alice',
  role: 'member',
};
let mockHeaders = new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' });

vi.mock('@/lib/auth/session', () => ({
  requireUser: vi.fn(async () => currentUser),
}));

vi.mock('next/headers', () => ({
  headers: async () => mockHeaders,
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

import { applyAllSuggestionsAction, undoSuggestionsAction } from '@/app/(app)/budgets/actions';

const SAME_ORIGIN = new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' });
const CROSS_ORIGIN = new Headers({ origin: 'http://evil.local', host: 'nas.local:3000' });

let current: TestDb | null = null;
afterEach(() => {
  current?.cleanup();
  current = null;
  mockHeaders = SAME_ORIGIN;
});

function formData(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

// Pin Date (only) so a run that crosses local midnight or a month end cannot disagree with itself.
vi.useFakeTimers({ now: new Date('2026-03-18T16:00:00.000Z'), toFake: ['Date'] });
afterAll(() => vi.useRealTimers());

/**
 * Six flat months of spend for a category, ending the month before TARGET, which follows the frozen
 * clock because the actions refuse any month but the current one.
 */
const TARGET = currentMonth(new Date(), readEnv().tz);
const WINDOW_MONTHS = [6, 5, 4, 3, 2, 1].map((back) => addMonths(TARGET, -back));
/** The month immediately before TARGET -- the last month of WINDOW_MONTHS. */
const PREV_MONTH = addMonths(TARGET, -1);
/** A month EARLIER than the whole six-month window, for "leaves earlier rows alone" cases. */
const BEFORE_WINDOW = addMonths(TARGET, -7);

function setup() {
  current = createSeededTestDb();
  const alice = insertTestUser(current.db, { name: 'Alice', username: 'alice', role: 'member' });
  const bob = insertTestUser(current.db, { name: 'Bob', username: 'bob', role: 'member' });
  currentUser = { id: alice, name: 'Alice', username: 'alice', role: 'member' };
  const joint = insertTestAccount(current.db, { name: 'Joint Chequing' });
  const spend = (over: { categoryId: number; amountCents: number; date: string; attributedUserId?: number | null }) => {
    current!.db.run(sql`
      insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, category_id, categorization_source, is_transfer, attributed_user_id, created_by, created_at, updated_at)
      values (${joint}, ${over.date}, 'X', 'X', ${over.amountCents}, ${over.categoryId}, 'manual', 0, ${over.attributedUserId ?? null}, ${alice}, ${nowIso()}, ${nowIso()})`);
  };
  const flatSix = (categoryId: number, cents: number, attributedUserId?: number) => {
    for (const month of WINDOW_MONTHS) spend({ categoryId, amountCents: -cents, date: `${month}-10`, attributedUserId });
  };
  return { db: current.db, alice, bob, spend, flatSix };
}

const household = (month = TARGET) => formData({ scope: 'household', userId: '', month });

describe('Use all suggested', () => {
  it('uses every suggestion, over a typed figure too, and says how many', async () => {
    const { db, flatSix } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const restaurants = categoryIdByName(db, 'Restaurants');
    const food = categoryIdByName(db, 'Food');
    flatSix(groceries, 60000);
    flatSix(restaurants, 30000);
    // Everything is spent in the two children, so Food's own row has nothing left to suggest.
    upsertBudget({ scope: 'household', userId: null, categoryId: restaurants, month: addMonths(TARGET, -2), amountCents: 11100 });

    const state = await applyAllSuggestionsAction({}, household());

    expect(state.message).toBe('Used 2 suggestions');
    expect(resolveBudget('household', null, groceries, TARGET)).toBe(60000);
    expect(resolveBudget('household', null, food, TARGET)).toBeNull();
    expect(resolveBudget('household', null, restaurants, TARGET)).toBe(30000);
    expect(resolveBudget('household', null, restaurants, PREV_MONTH)).toBe(11100);
  });

  it('works the amounts out itself: one in the form is ignored', async () => {
    const { db, flatSix } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    flatSix(groceries, 60000);
    const form = household();
    form.set('amount', '999999');
    await applyAllSuggestionsAction({}, form);
    expect(resolveBudget('household', null, groceries, TARGET)).toBe(60000);
  });

  it('budgets every dollar once: the parent row gets only what no child row covers', async () => {
    const { db, flatSix, spend } = setup();
    flatSix(categoryIdByName(db, 'Groceries'), 60000);
    flatSix(categoryIdByName(db, 'Food'), 10000);
    spend({ categoryId: categoryIdByName(db, 'Food'), amountCents: -500, date: `${TARGET}-02` });

    const state = await applyAllSuggestionsAction({}, household());

    expect(state.message).toBe('Used 2 suggestions');
    const rows = budgetProgress(TARGET);
    expect(rows.find((row) => row.categoryName === 'Food')?.everythingElse?.limitCents).toBe(10000);
    expect(budgetTotals(rows).budgetedLimitCents).toBe(70000);
  });

  it('leaves out an "Everything else" row the page does not show: no budget and nothing spent yet', async () => {
    const { db, flatSix } = setup();
    const food = categoryIdByName(db, 'Food');
    flatSix(food, 10000);
    expect((await applyAllSuggestionsAction({}, household())).filled).toBeUndefined();
    expect(resolveBudget('household', null, food, TARGET)).toBeNull();
  });

  it('gives a family one figure when its own row already covers the unbudgeted children', async () => {
    const { db, flatSix } = setup();
    flatSix(categoryIdByName(db, 'Groceries'), 60000);
    saveBudgetRow({ scope: 'household', userId: null, categoryId: categoryIdByName(db, 'Food'), month: TARGET, amountCents: 80000 });

    const state = await applyAllSuggestionsAction({}, household());

    expect(state.message).toBe('Used 1 suggestion');
    expect(resolveBudget('household', null, categoryIdByName(db, 'Groceries'), TARGET)).toBeNull();
    expect(budgetTotals(budgetProgress(TARGET)).budgetedLimitCents).toBe(60000);
  });

  it('sets nothing the second time', async () => {
    const { db, flatSix } = setup();
    flatSix(categoryIdByName(db, 'Groceries'), 60000);
    flatSix(categoryIdByName(db, 'Restaurants'), 30000);

    expect((await applyAllSuggestionsAction({}, household())).message).toBe('Used 2 suggestions');
    expect(await applyAllSuggestionsAction({}, household())).toEqual({ message: 'Every budget is already what is suggested.' });
  });

  it('writes from this month on and leaves the months before as they were', async () => {
    const { db, flatSix } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    flatSix(groceries, 60000);
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: BEFORE_WINDOW, amountCents: 12345 });
    clearBudget({ scope: 'household', userId: null, categoryId: groceries, month: TARGET });

    await applyAllSuggestionsAction({}, household());

    expect(resolveBudget('household', null, groceries, PREV_MONTH)).toBe(12345);
    expect(resolveBudget('household', null, groceries, TARGET)).toBe(60000);
  });

  it('suggests nothing with under three months of history', async () => {
    const { db, spend } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    spend({ categoryId: groceries, amountCents: -60000, date: `${addMonths(TARGET, -2)}-10` });
    spend({ categoryId: groceries, amountCents: -60000, date: `${PREV_MONTH}-10` });

    await applyAllSuggestionsAction({}, household());
    expect(resolveBudget('household', null, groceries, TARGET)).toBeNull();
  });

  it('neither sets nor counts an archived category', async () => {
    const { db, flatSix } = setup();
    const kids = categoryIdByName(db, 'Kids');
    upsertBudget({ scope: 'household', userId: null, categoryId: kids, month: TARGET, amountCents: 5000 });
    db.run(sql`update categories set is_archived = 1 where id = ${kids}`);
    flatSix(categoryIdByName(db, 'Groceries'), 60000);
    flatSix(kids, 6000);

    expect((await applyAllSuggestionsAction({}, household())).message).toBe('Used 1 suggestion');
    expect(resolveBudget('household', null, kids, TARGET)).toBe(5000);
  });

  it('writes the suggestion itself, never raised by money rolled over', async () => {
    const { db, flatSix } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    flatSix(groceries, 60000);
    setRollover({ scope: 'household', userId: null, categoryId: groceries, enabled: true, startMonth: PREV_MONTH });
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: PREV_MONTH, amountCents: 160000 });
    clearBudget({ scope: 'household', userId: null, categoryId: groceries, month: TARGET });
    expect(effectiveBudget('household', null, groceries, TARGET).carryCents).toBe(100000);

    await applyAllSuggestionsAction({}, household());

    expect(resolveBudget('household', null, groceries, TARGET)).toBe(60000);
  });

  it('goes by the figure as typed, whatever has rolled over on top of it', async () => {
    const { db, flatSix } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    flatSix(groceries, 60000);
    setRollover({ scope: 'household', userId: null, categoryId: groceries, enabled: true, startMonth: PREV_MONTH });
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: PREV_MONTH, amountCents: 160000 });
    upsertBudget({ scope: 'household', userId: null, categoryId: groceries, month: TARGET, amountCents: 60000 });

    expect((await applyAllSuggestionsAction({}, household())).message).toBe('Every budget is already what is suggested.');
    expect(resolveBudget('household', null, groceries, TARGET)).toBe(60000);
  });

  it.each([
    ['the next month', addMonths(TARGET, 1)],
    ['a past month', PREV_MONTH],
  ])('refuses %s, rolling over or not', async (_name, month) => {
    const { db, flatSix } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    flatSix(groceries, 60000);
    setRollover({ scope: 'household', userId: null, categoryId: groceries, enabled: true, startMonth: BEFORE_WINDOW });

    const state = await applyAllSuggestionsAction({}, household(month));
    expect(state.error).toBe('Suggestions are only available for the current month.');
    expect(resolveBudget('household', null, groceries, month)).toBeNull();
  });
});

describe('taking "Use all suggested" back', () => {
  const undo = (filled: string) => {
    const form = household();
    form.set('filled', filled);
    return undoSuggestionsAction({}, form);
  };

  it('puts back what each row held, a typed figure or none, "Everything else" included', async () => {
    const { db, flatSix } = setup();
    const id = (name: string) => categoryIdByName(db, name);
    const save = (name: string, amountCents: number) => saveBudgetRow({ scope: 'household', userId: null, categoryId: id(name), month: TARGET, amountCents });
    flatSix(id('Groceries'), 60000);
    flatSix(id('Restaurants'), 30000);
    flatSix(id('Food'), 10000);
    flatSix(id('Gas'), 8000);
    save('Restaurants', 31234);
    save('Food', 5);
    const held = () => budgetProgress(TARGET).flatMap((row) => [row, ...row.children, ...(row.everythingElse ? [row.everythingElse] : [])].map((one) => [one.categoryName, one.baseLimitCents]));
    const before = held();

    const state = await applyAllSuggestionsAction({}, household());
    expect(state.message).toBe('Used 3 suggestions');
    expect(held()).not.toEqual(before);

    expect((await undo(state.filled ?? '')).message).toBe('3 budgets are back as they were.');
    expect(held()).toEqual(before);
  });

  it('keeps a row somebody has changed since', async () => {
    const { db, flatSix } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const restaurants = categoryIdByName(db, 'Restaurants');
    flatSix(groceries, 60000);
    flatSix(restaurants, 30000);
    const state = await applyAllSuggestionsAction({}, household());
    saveBudgetRow({ scope: 'household', userId: null, categoryId: groceries, month: TARGET, amountCents: 70000 });

    expect((await undo(state.filled ?? '')).message).toBe('1 budget is back as it was.');
    expect(resolveBudget('household', null, groceries, TARGET)).toBe(70000);
    expect(resolveBudget('household', null, restaurants, TARGET)).toBeNull();
  });

  it.each(['', 'x', '1:2', '1:2;3', '1:-2:', '1:2:x'])('refuses a malformed list: %j', async (filled) => {
    setup();
    expect((await undo(filled)).error).toBe('Invalid request.');
  });
});

describe('who may use them', () => {
  const both = [
    ['applyAllSuggestionsAction', applyAllSuggestionsAction],
    ['undoSuggestionsAction', undoSuggestionsAction],
  ] as const;

  it.each(both)('%s: refuses another site', async (_name, action) => {
    const { db, flatSix } = setup();
    flatSix(categoryIdByName(db, 'Groceries'), 60000);
    mockHeaders = CROSS_ORIGIN;
    expect((await action({}, household())).error).toBe('Cross-origin request rejected');
    expect(resolveBudget('household', null, categoryIdByName(db, 'Groceries'), TARGET)).toBeNull();
  });

  it.each(both)("%s: refuses a member on somebody else's budget", async (_name, action) => {
    const { db, bob, flatSix } = setup();
    flatSix(categoryIdByName(db, 'Groceries'), 60000, bob);
    const form = formData({ scope: 'personal', userId: String(bob), month: TARGET, filled: '1:1:' });
    expect((await action({}, form)).error).toBe('You can only edit your own personal budgets.');
    expect(resolveBudget('personal', bob, categoryIdByName(db, 'Groceries'), TARGET)).toBeNull();
  });

  it("lets an admin fill in somebody else's", async () => {
    const { db, bob, flatSix } = setup();
    flatSix(categoryIdByName(db, 'Groceries'), 60000, bob);
    currentUser = { ...currentUser, role: 'admin' };
    await applyAllSuggestionsAction({}, formData({ scope: 'personal', userId: String(bob), month: TARGET }));
    expect(resolveBudget('personal', bob, categoryIdByName(db, 'Groceries'), TARGET)).toBe(60000);
  });

  // The household's figures are what a self-only member may not read, so no figure or count comes back.
  it.each(both)('%s: refuses a self-only member, their own budget included, and says no figure', async (_name, action) => {
    const { db, alice, flatSix } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    flatSix(groceries, 60000, alice);
    currentUser = { ...currentUser, visibility: 'self' };

    for (const scope of ['household', 'personal']) {
      const state = await action({}, formData({ scope, userId: '', month: TARGET, filled: '1:1:' }));
      expect(state).toEqual({ error: SELF_ONLY_ERROR });
    }
    expect(resolveBudget('household', null, groceries, TARGET)).toBeNull();
    expect(resolveBudget('personal', alice, groceries, TARGET)).toBeNull();
  });
});
