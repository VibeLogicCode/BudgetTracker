import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { categoryIdByName, createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { CROSS_ORIGIN_ERROR } from '@/lib/auth/csrf';
import type { SessionUser } from '@/lib/auth/session';
import { NOT_YOURS_ERROR, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { leftToSpend } from '@/lib/left-to-spend';
import { createWarrantyItem, setBudgetCategory } from '@/lib/warranty/items';
import { addInstallment, listInstallments } from '@/lib/warranty/installments';
import { typeIdForNewItem } from '@/lib/warranty/types';
import { markBillPaidAction, undoBillPaidAction } from '@/app/(app)/bills/pay-actions';

let user: SessionUser;
let origin = 'http://nas.local:3000';
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => user }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin, host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const NOW = new Date('2026-12-28T17:00:00.000Z');
const WATER = {
  name: 'Water',
  vendor: null,
  model: null,
  serial: null,
  purchaseDate: '2026-01-01',
  warrantyMonths: null,
  isLifetime: false,
  priceCents: null,
  transactionId: null,
  notes: null,
};
let t: TestDb;
let alex: number;
let sam: number;
let account: number;
let bill: number;
let due: number;

const as = (id: number, over: Partial<SessionUser> = {}) => {
  user = { id, name: 'Alex', username: 'alex', role: 'member', visibility: 'household', ...over };
};
const form = (fields: Record<string, string | number>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, String(value));
  return data;
};
const pay = (fields: Record<string, string | number> = {}) => markBillPaidAction({}, form({ installmentId: due, paidOn: '2026-12-28', ...fields }));
const undo = (fields: Record<string, string | number> = {}) => undoBillPaidAction({}, form({ installmentId: due, ...fields }));
const row = () => listInstallments(bill, '2026-12-28', 30)[0]!;
const transactions = () => t.sqlite.prepare('select id, date, amount_cents, account_id from transactions').all();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  origin = 'http://nas.local:3000';
  t = createSeededTestDb();
  alex = insertTestUser(t.db, { name: 'Alex', username: 'alex', role: 'member' });
  sam = insertTestUser(t.db, { name: 'Sam', username: 'sam', role: 'member' });
  account = insertTestAccount(t.db, { type: 'chequing', ownerUserId: null });
  bill = createWarrantyItem({ ...WATER, ownerUserId: alex, typeId: typeIdForNewItem('bill') });
  due = addInstallment({ itemId: bill, dueDate: '2026-12-30', amountCents: 84_10 });
  as(alex);
});
afterEach(() => {
  t.cleanup();
  vi.useRealTimers();
});

describe('markBillPaidAction', () => {
  it('marks it paid on the day given and adds no transaction: the bank sends that', async () => {
    const result = await pay({ paidOn: '2026-12-20' });
    expect(result).toEqual({ message: 'Water marked paid.', installmentId: due });
    expect(row().paidAt!.slice(0, 10)).toBe('2026-12-20');
    expect(transactions()).toEqual([]);
  });

  it('adds the transaction when asked, from the account chosen, on the day it was paid', async () => {
    const result = await pay({ paidOn: '2026-12-20', addTransaction: 'on', accountId: account });
    expect(result.message).toBe('Water marked paid, and a $84.10 transaction added.');
    expect(transactions()).toEqual([{ id: result.txnId, date: '2026-12-20', amount_cents: -8410, account_id: account }]);
    expect(row().paidTxnId).toBe(result.txnId);
  });

  it('adds a transfer for a card bill, so nothing is spent, no rule is made and the next bill stays out of what is due', async () => {
    insertTestAccount(t.db, { name: 'Maple Visa', type: 'credit', ownerUserId: null });
    const card = createWarrantyItem({ ...WATER, name: 'Maple Visa', ownerUserId: alex, typeId: typeIdForNewItem('bill') });
    setBudgetCategory(card, categoryIdByName(t.db, 'Groceries'));
    const [first, next] = ['2026-12-29', '2026-12-31'].map((dueDate) => addInstallment({ itemId: card, dueDate, amountCents: 300_00 }));
    const home = () => leftToSpend({ month: '2026-12', today: '2026-12-28', ownerUserId: null, viewer: user });
    const before = home();
    expect(before).toMatchObject({ spentCents: 0, dueCents: 84_10 });

    for (const installmentId of [first, next]) {
      const result = await pay({ installmentId, addTransaction: 'on', accountId: account });
      expect(result.message).toBe('Maple Visa marked paid, and a $300.00 transfer added.');
      expect(t.sqlite.prepare('select amount_cents, is_transfer, category_id from transactions where id = ?').get(result.txnId)).toEqual({
        amount_cents: -300_00,
        is_transfer: 1,
        category_id: null,
      });
      expect(home()).toEqual(before);
    }
    expect(t.sqlite.prepare('select pattern from merchant_rules').all()).toEqual([]);

    // Undo takes the transfer back out, and a bill that is spending still adds spending.
    const added = t.sqlite.prepare('select paid_txn_id from bill_installments where id = ?').pluck().get(next) as number;
    expect((await undo({ installmentId: next, txnId: added })).error).toBeUndefined();
    expect(transactions()).toHaveLength(1);
    await pay({ addTransaction: 'on', accountId: account });
    expect(home()).toMatchObject({ spentCents: 84_10, dueCents: 0 });
  });

  it('refuses a day after today, a missing day, and one already paid', async () => {
    expect((await pay({ paidOn: '2026-12-29' })).error).toBe('The day it was paid cannot be after today.');
    expect((await pay({ paidOn: '' })).error).toBe('Enter the day it was paid.');
    await pay();
    expect((await pay()).error).toBe('That one is already marked paid.');
  });

  it("lets anyone in the household mark a bill, but only its owner add a transaction in the owner's name", async () => {
    as(sam);
    expect((await pay({ addTransaction: 'on', accountId: account })).error).toBe(NOT_YOURS_ERROR);
    expect(transactions()).toEqual([]);
    expect((await pay()).message).toBe('Water marked paid.');
  });

  it('refuses another site and a self-only member, for the mark and for its undo', async () => {
    as(alex, { visibility: 'self' });
    expect((await pay()).error).toBe(SELF_ONLY_ERROR);
    expect((await undo()).error).toBe(SELF_ONLY_ERROR);
    origin = 'http://evil.example';
    expect((await pay()).error).toBe(CROSS_ORIGIN_ERROR);
    expect((await undo()).error).toBe(CROSS_ORIGIN_ERROR);
    expect(row().paidAt).toBeNull();
  });
});

describe('undoBillPaidAction', () => {
  it('takes the mark back, and the transaction it added with it', async () => {
    await pay();
    expect((await undo()).message).toBe('Water is not marked paid any more.');
    expect(row().paidAt).toBeNull();

    const { txnId } = await pay({ addTransaction: 'on', accountId: account });
    expect((await undo({ txnId: txnId! })).error).toBeUndefined();
    expect(transactions()).toEqual([]);
    expect(row()).toMatchObject({ paidAt: null, paidTxnId: null });
  });

  it('never deletes a transaction it did not add, nor one from more than 15 minutes ago', async () => {
    const { txnId } = await pay({ addTransaction: 'on', accountId: account });
    expect((await undo({ txnId: txnId! + 1 })).error).toBe('Nothing to undo.');
    expect((await undo()).error).toBe('Nothing to undo.');
    vi.setSystemTime(new Date(NOW.getTime() + 16 * 60_000));
    expect((await undo({ txnId: txnId! })).error).toMatch(/more than 15 minutes old/);
    t.sqlite.prepare("update transactions set origin = 'csv'").run();
    expect((await undo({ txnId: txnId! })).error).toBe('Nothing to undo.');
    expect(transactions()).toHaveLength(1);
  });
});
