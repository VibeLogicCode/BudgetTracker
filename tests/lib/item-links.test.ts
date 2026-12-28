import { describe, expect, it } from 'vitest';
import { itemHref, itemPlace, itemWord, ownTypeName } from '@/lib/item-links';

describe('item links', () => {
  it('gives an item one address and lists it on one tab', () => {
    expect(itemHref(12)).toBe('/bills/12');
    expect((['subscription', 'contract', 'bill', 'loan', 'warranty'] as const).map(itemPlace)).toEqual(['bills', 'bills', 'bills', 'loans', 'warranties']);
  });

  it('calls a subscription and a contract a bill', () => {
    expect((['subscription', 'contract', 'bill', 'loan', 'warranty'] as const).map(itemWord)).toEqual(['Bill', 'Bill', 'Bill', 'Loan', 'Warranty']);
  });

  it("keeps a household's own word for an item, and drops one that only repeats the kind", () => {
    expect(ownTypeName('Mortgage', 'loan')).toBe('Mortgage');
    expect(ownTypeName('Laptop', 'warranty')).toBe('Laptop');
    expect(ownTypeName('loan', 'loan')).toBeNull();
    expect(ownTypeName('Loan (2)', 'loan')).toBeNull();
    expect(ownTypeName('Subscription', 'subscription')).toBeNull();
    expect(ownTypeName(null, 'warranty')).toBeNull();
  });
});
