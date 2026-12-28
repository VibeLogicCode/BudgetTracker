import { describe, it, expect, vi, afterEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { categoryIdByName, createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { nowIso } from '@/lib/clock';

let currentUser = { id: 1, name: 'Alex', username: 'alex', role: 'admin' as const };
const requestHeaders = vi.hoisted(() => ({ origin: 'http://nas.local:3000' }));

vi.mock('@/lib/auth/session', () => ({ requireAdmin: vi.fn(async () => currentUser) }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ origin: requestHeaders.origin, host: 'nas.local:3000' }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { requireAdmin } from '@/lib/auth/session';
import { revalidatePath } from 'next/cache';
import { archiveCategoryAction, createCategoryAction, updateCategoryAction } from '@/app/(app)/settings/categories/actions';
import { CATEGORY_RENDERING_ROUTES } from '@/app/(app)/settings/categories/revalidation-routes';

let current: TestDb | null = null;
afterEach(() => {
  requestHeaders.origin = 'http://nas.local:3000';
  current?.cleanup();
  current = null;
});

function formData(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

function setup() {
  current = createSeededTestDb();
  const userId = insertTestUser(current.db, { name: 'Alex', username: 'alex' });
  currentUser = { id: userId, name: 'Alex', username: 'alex', role: 'admin' };
  return { db: current.db, userId };
}

describe('category actions revalidate every page that shows categories', () => {
  it('createCategoryAction revalidates every route that renders categories', async () => {
    setup();
    vi.mocked(revalidatePath).mockClear();
    const result = await createCategoryAction({}, formData({ name: 'Education', parentId: '' }));
    expect(result.message).toBeTruthy();
    const calls = vi.mocked(revalidatePath).mock.calls.map((call) => call[0]);
    for (const route of CATEGORY_RENDERING_ROUTES) expect(calls).toContain(route);
  });

  it('updateCategoryAction revalidates every route that renders categories', async () => {
    const { db } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    vi.mocked(revalidatePath).mockClear();
    const result = await updateCategoryAction({}, formData({ categoryId: String(coffee), name: 'Coffee Shops' }));
    expect(result.message).toBeTruthy();
    const calls = vi.mocked(revalidatePath).mock.calls.map((call) => call[0]);
    for (const route of CATEGORY_RENDERING_ROUTES) expect(calls).toContain(route);
  });

  it('updateCategoryAction says a name is taken by a neighbour, and changes nothing', async () => {
    const { db } = setup();
    // "Coffee" and "Restaurants" are both seeded under "Food" -- same parent, so renaming one
    // to the other's name hits categories_name_parent_uq (name, COALESCE(parent_id, 0)).
    const coffee = categoryIdByName(db, 'Coffee');
    const result = await updateCategoryAction({}, formData({ categoryId: String(coffee), name: 'Restaurants' }));
    expect(result.error).toBeTruthy();
    expect(result.message).toBeUndefined();
    // The category must be untouched -- a failed rename must not have partially applied.
    const row = current!.sqlite.prepare('select name from categories where id = ?').get(coffee) as { name: string };
    expect(row.name).toBe('Coffee');
  });

  it('archiveCategoryAction revalidates every route that renders categories', async () => {
    const { db } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    vi.mocked(revalidatePath).mockClear();
    const result = await archiveCategoryAction({}, formData({ categoryId: String(coffee), archived: '1' }));
    expect(result.message).toBeTruthy();
    const calls = vi.mocked(revalidatePath).mock.calls.map((call) => call[0]);
    for (const route of CATEGORY_RENDERING_ROUTES) expect(calls).toContain(route);
  });

  it('archiving re-files the guesses already sitting in that category, and leaves hand picks alone', async () => {
    const { db, userId } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const accountId = insertTestAccount(db);
    const add = (merchant: string, source: 'bayes' | 'manual') =>
      db.get<{ id: number }>(sql`
        insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, category_id, categorization_source, confidence, created_by, created_at, updated_at)
        values (${accountId}, '2026-03-02', ${merchant}, ${merchant}, -1200, ${coffee}, ${source}, ${source === 'bayes' ? 2.5 : null}, ${userId}, ${nowIso()}, ${nowIso()})
        returning id`).id;
    const guessed = add('BEAN BARN', 'bayes');
    const picked = add('BEAN BARN', 'manual');

    await archiveCategoryAction({}, formData({ categoryId: String(coffee), archived: '1' }));
    const read = (id: number) =>
      current!.sqlite.prepare('select category_id, categorization_source from transactions where id = ?').get(id) as {
        category_id: number | null;
        categorization_source: string;
      };
    expect(read(guessed).category_id).not.toBe(coffee);
    expect(read(picked)).toEqual({ category_id: coffee, categorization_source: 'manual' });
  });
});

describe('updateCategoryAction', () => {
  it('flags a category tax-relevant and persists it', async () => {
    const { db } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const result = await updateCategoryAction({}, formData({ categoryId: String(coffee), name: 'Coffee', taxRelevant: 'on' }));
    expect(result.error).toBeUndefined();
    expect(result.message).toBeTruthy();
    const row = current!.sqlite.prepare('select tax_relevant from categories where id = ?').get(coffee) as {
      tax_relevant: number;
    };
    expect(row.tax_relevant).toBe(1);
  });

  it('unflags a category when the checkbox field is absent (an unchecked checkbox submits nothing)', async () => {
    const { db } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    await updateCategoryAction({}, formData({ categoryId: String(coffee), name: 'Coffee', taxRelevant: 'on' }));
    const result = await updateCategoryAction({}, formData({ categoryId: String(coffee), name: 'Coffee' }));
    expect(result.error).toBeUndefined();
    const row = current!.sqlite.prepare('select tax_relevant from categories where id = ?').get(coffee) as {
      tax_relevant: number;
    };
    expect(row.tax_relevant).toBe(0);
  });

  it('rejects an unknown category id instead of silently no-op-ing', async () => {
    setup();
    const result = await updateCategoryAction({}, formData({ categoryId: '999999', name: 'Coffee', taxRelevant: 'on' }));
    expect(result.error).toBeTruthy();
  });

  it('rejects an invalid categoryId', async () => {
    setup();
    const result = await updateCategoryAction({}, formData({ categoryId: 'nope', name: 'Coffee', taxRelevant: 'on' }));
    expect(result.error).toBeTruthy();
  });

  it('refuses a non-admin caller', async () => {
    const { db } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    vi.mocked(requireAdmin).mockRejectedValueOnce(new Error('not admin'));
    await expect(
      updateCategoryAction({}, formData({ categoryId: String(coffee), name: 'Coffee', taxRelevant: 'on' })),
    ).rejects.toThrow(/not admin/);
    const row = current!.sqlite.prepare('select tax_relevant from categories where id = ?').get(coffee) as {
      tax_relevant: number;
    };
    expect(row.tax_relevant).toBe(0);
  });

  it('revalidates every route that renders categories', async () => {
    const { db } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    vi.mocked(revalidatePath).mockClear();
    await updateCategoryAction({}, formData({ categoryId: String(coffee), name: 'Coffee', taxRelevant: 'on' }));
    const calls = vi.mocked(revalidatePath).mock.calls.map((call) => call[0]);
    for (const route of CATEGORY_RENDERING_ROUTES) expect(calls).toContain(route);
  });

  it('refuses a request from another site', async () => {
    const { db } = setup();
    const coffee = String(categoryIdByName(db, 'Coffee'));
    requestHeaders.origin = 'http://elsewhere.test';
    const fields = formData({ categoryId: coffee, name: 'Tea', parentId: '', archived: '1' });
    for (const act of [createCategoryAction, updateCategoryAction, archiveCategoryAction]) {
      expect((await act({}, fields)).error).toMatch(/cross-origin/i);
    }
    const row = current!.sqlite.prepare('select name, is_archived from categories where id = ?').get(coffee);
    expect(row).toEqual({ name: 'Coffee', is_archived: 0 });
  });
});
