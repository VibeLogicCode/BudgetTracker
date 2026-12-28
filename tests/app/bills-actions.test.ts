import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSeededTestDb, insertTestUser, type TestDb } from '../helpers/db';
import { createCategory } from '@/lib/categories';
import { NOT_YOURS_ERROR } from '@/lib/auth/viewer';
import { createWarrantyItem, getWarrantyItem, setBudgetCategory } from '@/lib/warranty/items';
import { createItemType } from '@/lib/warranty/types';

let currentUser: { id: number; name: string; username: string; role: 'admin' | 'member'; visibility: 'household' | 'self' } = {
  id: 1,
  name: 'Admin',
  username: 'admin',
  role: 'admin',
  visibility: 'household',
};
let originHeaders = { origin: 'http://nas.local:3000', host: 'nas.local:3000' };

vi.mock('@/lib/auth/session', () => ({
  requireUser: vi.fn(async () => currentUser),
}));

vi.mock('next/headers', () => ({
  headers: async () => new Headers(originHeaders),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

// CRITICAL: a 'use server' file may export only async functions -- CROSS_ORIGIN_ERROR is
// imported directly from its canonical home rather than re-exported by actions.ts.
import { CROSS_ORIGIN_ERROR } from '@/lib/auth/csrf';
import { setBillCategoryAction } from '@/app/(app)/bills/actions';

let current: TestDb | null = null;
let dataDir: string;
let originalDataDir: string | undefined;
let adminId: number;
let itemId: number;
let propertyTaxCategoryId: number;

function formData(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-bills-actions-'));
  originalDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
  originHeaders = { origin: 'http://nas.local:3000', host: 'nas.local:3000' };

  current = createSeededTestDb();
  adminId = insertTestUser(current.db, { name: 'Admin', username: 'admin', role: 'admin' });

  const billType = createItemType(`Bill ${randomUUID()}`, 'bill');
  propertyTaxCategoryId = createCategory({ name: `Property tax ${randomUUID()}`, parentId: null });

  itemId = createWarrantyItem({
    name: 'Property tax',
    vendor: null,
    model: null,
    serial: null,
    purchaseDate: '2026-01-01',
    warrantyMonths: null,
    isLifetime: false,
    priceCents: null,
    ownerUserId: adminId,
    transactionId: null,
    typeId: billType.id,
    notes: null,
  });

  currentUser = { id: adminId, name: 'Admin', username: 'admin', role: 'admin', visibility: 'household' };
});

afterEach(() => {
  current?.cleanup();
  current = null;
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('setBillCategoryAction (ruling R11)', () => {
  it('links and unlinks', async () => {
    const link = await setBillCategoryAction({}, formData({ itemId: String(itemId), categoryId: String(propertyTaxCategoryId) }));
    expect(link.message).toBeTruthy();
    expect(getWarrantyItem(itemId, currentUser)?.budgetCategoryId).toBe(propertyTaxCategoryId);

    const clear = await setBillCategoryAction({}, formData({ itemId: String(itemId), categoryId: '' }));
    expect(clear.message).toBeTruthy();
    expect(getWarrantyItem(itemId, currentUser)?.budgetCategoryId).toBeNull();
  });

  it('refuses on an item belonging to another person (ruling R3)', async () => {
    const otherMemberId = insertTestUser(current!.db, { name: 'Bob', username: 'bob', role: 'member' });
    currentUser = { id: otherMemberId, name: 'Bob', username: 'bob', role: 'member', visibility: 'household' };

    const result = await setBillCategoryAction({}, formData({ itemId: String(itemId), categoryId: String(propertyTaxCategoryId) }));
    expect(result.error).toBe(NOT_YOURS_ERROR);
  });

  it('rejects a cross-origin request', async () => {
    originHeaders = { origin: 'http://evil.example', host: 'nas.local:3000' };
    const result = await setBillCategoryAction({}, formData({ itemId: String(itemId), categoryId: String(propertyTaxCategoryId) }));
    expect(result.error).toBe(CROSS_ORIGIN_ERROR);
  });

  // v1.13.0 whole-branch review, item M-a. A categoryId that parses fine but names no real row
  // (deleted between page load and submit, or hand-crafted) used to reach setBudgetCategory
  // unchecked and throw a raw foreign-key error instead of a normal form message.
  it('returns {error} for a categoryId that names no real category, instead of throwing', async () => {
    const before = getWarrantyItem(itemId, currentUser)?.budgetCategoryId ?? null;
    const result = await setBillCategoryAction({}, formData({ itemId: String(itemId), categoryId: '999999' }));

    expect(result.error).toBe('That category no longer exists.');
    expect(result.message).toBeUndefined();
    expect(getWarrantyItem(itemId, currentUser)?.budgetCategoryId).toBe(before);
  });
});
