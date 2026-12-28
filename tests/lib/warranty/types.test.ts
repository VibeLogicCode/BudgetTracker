import { describe, it, expect, afterEach } from 'vitest';
import { createTestDb, insertTestUser, type TestDb } from '../../helpers/db';
import { createItemType, findItemType, listItemTypes, typeIdForNewItem } from '@/lib/warranty/types';

let current: TestDb | null = null;

afterEach(() => {
  current?.cleanup();
  current = null;
});

function setup(): { userId: number } {
  current = createTestDb();
  return { userId: insertTestUser(current.db, { name: 'Alice', username: 'alice', role: 'admin' }) };
}

describe('listItemTypes', () => {
  it('returns the seeded types (including v1.2.2 Contract/Loan and v1.27.0 Bill) ordered case-insensitively by name', () => {
    setup();
    createItemType('zebra', 'warranty');
    createItemType('Anvil', 'warranty');
    expect(listItemTypes().map((t) => t.name)).toEqual([
      'Anvil',
      'Appliance',
      'Bill',
      'Contract',
      'Laptop',
      'Loan',
      'Subscription',
      'zebra',
    ]);
  });

  it('maps is_subscription to a boolean', () => {
    setup();
    expect(listItemTypes().find((t) => t.name === 'Subscription')!.isSubscription).toBe(true);
    expect(listItemTypes().find((t) => t.name === 'Laptop')!.isSubscription).toBe(false);
  });

  it('returns kind for every seeded type, including the v1.2.2 backfill and additions', () => {
    setup();
    const byName = Object.fromEntries(listItemTypes().map((t) => [t.name, t.kind]));
    expect(byName).toEqual({
      Laptop: 'warranty',
      Appliance: 'warranty',
      Subscription: 'subscription',
      Contract: 'contract',
      Loan: 'loan',
      Bill: 'bill',
    });
  });
});

describe('createItemType', () => {
  it('trims the name and stores the kind, keeping is_subscription in lockstep', () => {
    setup();
    const created = createItemType('  Streaming service  ', 'subscription');
    expect(created.name).toBe('Streaming service');
    expect(created.kind).toBe('subscription');
    expect(created.isSubscription).toBe(true);
    expect(findItemType(created.id)).toMatchObject({ name: 'Streaming service', kind: 'subscription', isSubscription: true });
  });

  it('stores a contract and a loan with is_subscription false', () => {
    setup();
    const contract = createItemType('Gym membership', 'contract');
    expect(contract.kind).toBe('contract');
    expect(contract.isSubscription).toBe(false);
    const loan = createItemType('Car loan', 'loan');
    expect(loan.kind).toBe('loan');
    expect(loan.isSubscription).toBe(false);
  });

  it('rejects an empty name and one over 60 characters', () => {
    setup();
    expect(() => createItemType('   ', 'warranty')).toThrowError(/name is required/i);
    expect(() => createItemType('x'.repeat(61), 'warranty')).toThrowError(/60/);
    expect(createItemType('x'.repeat(60), 'warranty').name).toHaveLength(60);
  });

  it('rejects an unknown kind (zod backstop behind the CHECK constraint)', () => {
    setup();
    const invalidKind = 'lease' as unknown as Parameters<typeof createItemType>[1];
    expect(() => createItemType('Whatever', invalidKind)).toThrow();
  });

  it('rejects a duplicate that differs only in case, with a readable message', () => {
    setup();
    const before = listItemTypes().length;
    expect(() => createItemType('laptop', 'warranty')).toThrowError(/already exists/i);
    expect(() => createItemType('LAPTOP', 'warranty')).toThrowError(/Laptop/);
    // The point is that the rejected attempts left no phantom row behind -- compare against
    // the seeded baseline captured above, not a hardcoded count that the next seeded type
    // (e.g. migration 0020's Bill) would otherwise make stale.
    expect(listItemTypes()).toHaveLength(before);
  });
});

describe('typeIdForNewItem', () => {
  it('files a warranty with no type, and the others under the plain name of their kind', () => {
    setup();
    expect(typeIdForNewItem('warranty')).toBeNull();
    const loan = typeIdForNewItem('loan')!;
    expect(findItemType(loan)).toMatchObject({ name: 'Loan', kind: 'loan' });
    expect(typeIdForNewItem('loan')).toBe(loan);
  });

  it("never files a new loan under the household's own word for another one", () => {
    setup();
    const mortgage = createItemType('Mortgage', 'loan');
    expect(typeIdForNewItem('loan')).not.toBe(mortgage.id);
  });

  it('finds another name when the plain one was given to something else', () => {
    setup();
    typeIdForNewItem('loan');
    current!.sqlite.prepare("update warranty_item_types set kind = 'contract' where name = 'Loan'").run();
    expect(findItemType(typeIdForNewItem('loan')!)).toMatchObject({ name: 'Loan (2)', kind: 'loan' });
  });
});
