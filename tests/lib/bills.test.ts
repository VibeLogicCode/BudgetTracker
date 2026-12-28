import { describe, it, expect, afterEach } from 'vitest';
import { sql } from 'drizzle-orm';
import type { Db } from '@/db/client';
import { createSeededTestDb, categoryIdByName, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { nowIso } from '@/lib/clock';
import type { Viewer } from '@/lib/auth/viewer';
import { budgetProgress, setRollover, upsertBudget } from '@/lib/budgets';
import { sinkingFundsFor } from '@/lib/bills';
import { addInstallment, markInstallmentPaid } from '@/lib/warranty/installments';
import { setBudgetCategory } from '@/lib/warranty/items';

const HOUSEHOLD: Viewer = { id: 1, role: 'admin', visibility: 'household' };

let current: TestDb | null = null;
afterEach(() => {
  current?.cleanup();
  current = null;
});

function insertItemType(db: Db, name: string): number {
  return db.get<{ id: number }>(sql`
    insert into warranty_item_types (name, kind, is_subscription, created_at)
    values (${name}, 'bill', 0, ${nowIso()})
    returning id`).id;
}

function insertItem(db: Db, over: { name: string; ownerUserId: number; typeId: number }): number {
  return db.get<{ id: number }>(sql`
    insert into warranty_items (name, purchase_date, is_lifetime, owner_user_id, type_id, created_at, updated_at)
    values (${over.name}, '2024-01-15', 0, ${over.ownerUserId}, ${over.typeId}, ${nowIso()}, ${nowIso()})
    returning id`).id;
}

describe('sinkingFundsFor', () => {
  it('maps a linked bill onto its budget category', () => {
    current = createSeededTestDb();
    const db = current.db;
    const owner = insertTestUser(db, { username: 'owner' });
    const joint = insertTestAccount(db, { name: 'Joint Chequing' });
    const propertyTaxCategoryId = categoryIdByName(db, 'Property Tax');
    const billType = insertItemType(db, 'Property tax bill');
    const itemId = insertItem(db, { ownerUserId: owner, typeId: billType, name: 'Property tax' });
    setBudgetCategory(itemId, propertyTaxCategoryId);
    addInstallment({ itemId, dueDate: '2026-06-30', amountCents: 180000 });

    // Two months of rollover carry: base 100000, spend 55000, each month -- carry lands on
    // exactly 90000 by 2026-08 (max(0, 0 + 100000 - 55000) = 45000, then max(0, 45000 +
    // 100000 - 55000) = 90000).
    upsertBudget({ scope: 'household', userId: null, categoryId: propertyTaxCategoryId, month: '2026-06', amountCents: 100000 });
    setRollover({ scope: 'household', userId: null, categoryId: propertyTaxCategoryId, enabled: true, startMonth: '2026-06' });
    const spend = (date: string, amountCents: number) => {
      db.get<{ id: number }>(sql`
        insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, category_id, categorization_source, is_transfer, created_by, created_at, updated_at)
        values (${joint}, ${date}, 'X', 'X', ${amountCents}, ${propertyTaxCategoryId}, 'manual', 0, ${owner}, ${nowIso()}, ${nowIso()})
        returning id`);
    };
    spend('2026-06-10', -55000);
    spend('2026-07-10', -55000);

    const rows = budgetProgress('2026-08');
    const funds = sinkingFundsFor({ month: '2026-08', today: '2026-08-27', rows, viewer: HOUSEHOLD });
    expect(funds.get(propertyTaxCategoryId)).toEqual({
      categoryId: propertyTaxCategoryId,
      itemId,
      itemName: 'Property tax',
      dueDate: '2026-06-30',
      targetCents: 180000,
      carriedCents: 90000,
    });
  });

  it('an unlinked bill and a fully-paid schedule both produce no entry', () => {
    current = createSeededTestDb();
    const db = current.db;
    const owner = insertTestUser(db, { username: 'owner' });
    const propertyTaxCategoryId = categoryIdByName(db, 'Property Tax');
    const billType = insertItemType(db, 'Property tax bill');

    // Unlinked: budgetCategoryId is never set.
    const unlinkedItem = insertItem(db, { ownerUserId: owner, typeId: billType, name: 'Unlinked bill' });
    addInstallment({ itemId: unlinkedItem, dueDate: '2026-06-30', amountCents: 50000 });

    // Linked, but every installment is paid -- nothing unpaid left to point at.
    const paidItem = insertItem(db, { ownerUserId: owner, typeId: billType, name: 'Paid off bill' });
    setBudgetCategory(paidItem, propertyTaxCategoryId);
    const paidId = addInstallment({ itemId: paidItem, dueDate: '2026-06-30', amountCents: 50000 });
    markInstallmentPaid(paidId);

    upsertBudget({ scope: 'household', userId: null, categoryId: propertyTaxCategoryId, month: '2026-06', amountCents: 100000 });
    setRollover({ scope: 'household', userId: null, categoryId: propertyTaxCategoryId, enabled: true, startMonth: '2026-06' });

    const funds = sinkingFundsFor({
      month: '2026-08',
      today: '2026-08-27',
      rows: budgetProgress('2026-08'),
      viewer: HOUSEHOLD,
    });
    expect(funds.size).toBe(0);
  });
});
