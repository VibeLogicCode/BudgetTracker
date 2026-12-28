import { afterEach, describe, expect, it } from 'vitest';
import { household, type Household } from '../helpers/ledger';
import { SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { setNextTime } from '@/lib/categorize/next-time';
import { recentChanges, undoChanges } from '@/lib/changes';
import { NEXT_TIME_NEEDS_CATEGORY_ERROR, pickForRows, type RowPick } from '@/lib/pick-rows';
import { createWarrantyItem } from '@/lib/warranty/items';
import { createItemType } from '@/lib/warranty/types';

let h: Household | null = null;
afterEach(() => {
  h?.t.cleanup();
  h = null;
});
const start = () => (h = household());
const AT = new Date('2026-03-10T14:00:00.000Z');
const SOON = new Date('2026-03-10T14:05:00.000Z');

function pick(rowIds: number[], choice: RowPick) {
  const result = pickForRows({ viewer: (h as Household).alex, rowIds, pick: choice, at: AT });
  if (!result.ok) throw new Error(result.error);
  return result;
}

describe('one answer for purchases, waiting or filed', () => {
  it('files a waiting purchase the way Review does: its store remembers, a store that asks goes on asking', () => {
    const { alex, add, row, memories, category } = start();
    const [bistro, parcel] = [add('CORNER BISTRO'), add('PARCEL BARN')];
    setNextTime({ viewer: alex, normalizedMerchant: 'PARCEL BARN', nextTime: { mode: 'ask' }, at: AT });
    pick([bistro, parcel], { categoryId: category('Gifts') });
    for (const id of [bistro, parcel]) expect(row(id)).toMatchObject({ categoryId: category('Gifts'), source: 'manual' });
    expect(memories()).toMatchObject([
      { pattern: 'CORNER BISTRO', kind: 'category', categoryId: category('Gifts') },
      { pattern: 'PARCEL BARN', kind: 'always_ask' },
    ]);
  });

  it('a filed purchase moves alone, unless next time is said too', () => {
    const { add, row, memories, category } = start();
    const [a, b] = [1, 2].map(() => add('CORNER BISTRO', -900, { categoryId: category('Groceries'), source: 'manual' })) as [number, number];
    pick([a], { categoryId: category('Restaurants') });
    expect(memories()).toEqual([]);
    pick([b], { categoryId: category('Restaurants'), nextTime: 'file' });
    expect(row(b).categoryId).toBe(category('Restaurants'));
    expect(memories()).toMatchObject([{ pattern: 'CORNER BISTRO', categoryId: category('Restaurants') }]);
    pick([a, b], { nextTime: 'ask' });
    expect(memories()).toMatchObject([{ pattern: 'CORNER BISTRO', kind: 'always_ask' }]);
  });

  it('one Undo takes back everything one press did, on waiting and filed purchases together', () => {
    const { sam, add, state, category } = start();
    // Training rows exist already, so the undo has nothing to leave behind.
    pick([add('ELSEWHERE'), add('ELSEWHERE')], { categoryId: category('Gifts') });
    const ids = [add('CORNER BISTRO'), add('LAKE OUTFITTERS', -4200, { categoryId: category('Shopping'), source: 'manual' }), add('FUEL STOP')];
    const before = state();
    const done = pick(ids, { categoryId: category('Gifts'), personId: sam.id, nextTime: 'file' });
    expect(done).toMatchObject({ changed: 3, skipped: 0 });
    expect(state()).not.toEqual(before);
    expect(undoChanges({ viewer: (h as Household).alex, changeIds: done.changeIds, now: SOON })).toMatchObject({ ok: true });
    expect(state()).toEqual(before);
  });

  it('counts what it could not change, and says which store it made ask', () => {
    const { alex, add, category } = start();
    const transfer = add('TO SAVINGS', -900, { isTransfer: true });
    setNextTime({ viewer: alex, normalizedMerchant: 'CORNER BISTRO', nextTime: { mode: 'file', categoryId: category('Groceries') }, at: AT });
    const [a, b] = [1, 2].map(() => add('CORNER BISTRO', -900, { categoryId: category('Groceries'), source: 'rule' })) as [number, number];
    expect(pick([a, transfer, 99_999], { categoryId: category('Restaurants') })).toMatchObject({ changed: 1, skipped: 2, switched: [] });
    expect(pick([b], { categoryId: category('Restaurants') }).switched).toMatchObject([{ key: 'CORNER BISTRO', fromCategoryId: category('Groceries') }]);
  });

  it('writes nothing at all when any part is refused', () => {
    const { alex, sam, add, rule, state, category } = start();
    const filed = add('CORNER BISTRO', -900, { categoryId: category('Groceries'), source: 'manual' });
    const waiting = add('LAKE OUTFITTERS');
    rule('CORNER BISTRO', 'exact', 'category', { categoryId: category('Groceries'), by: alex });
    const before = state();
    const result = pickForRows({ viewer: sam, rowIds: [waiting, filed], pick: { categoryId: category('Gifts'), nextTime: 'file' }, at: AT });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Alex') });
    expect(state()).toEqual(before);
    expect(pickForRows({ viewer: alex, rowIds: [filed], pick: { nextTime: 'file' }, at: AT })).toEqual({ ok: false, error: NEXT_TIME_NEEDS_CATEGORY_ERROR });
  });

  it('is one change however many stores it names, and says what it did', () => {
    const { alex, add, state, rules, category } = start();
    const stores = Array.from({ length: 150 }, (_, i) => `STORE ${String.fromCharCode(65 + (i % 26))}${i}`);
    const ids = stores.map((name, i) => add(name, -900, i % 2 === 0 ? { categoryId: category('Shopping'), source: 'manual' } : {}));
    pick(ids.slice(0, 2), { categoryId: category('Gifts') });
    const before = state();
    const news = () => recentChanges({ viewer: alex, now: AT })[0];

    const filed = pick(ids, { categoryId: category('Gifts'), nextTime: 'file' });
    expect(filed.changeIds).toHaveLength(1);
    expect(rules()).toHaveLength(150);
    expect(news()).toMatchObject({ label: '150 transactions: filed as Gifts', detail: 'Next time: File as Gifts' });
    expect(undoChanges({ viewer: alex, changeIds: filed.changeIds, now: SOON })).toMatchObject({ ok: true });
    expect(state()).toEqual(before);

    const asked = pick(ids, { nextTime: 'ask' });
    expect(asked.changeIds).toHaveLength(1);
    expect(news()).toMatchObject({ label: '150 stores: ask from now on', detail: '' });
    expect(undoChanges({ viewer: alex, changeIds: asked.changeIds, now: SOON })).toMatchObject({ ok: true });
    expect(state()).toEqual(before);
  });

  it('puts the person, the kind, the note and the loan in the same change', () => {
    const { t, alex, sam, add, rows, category } = start();
    const ids = [add('CORNER BISTRO'), add('LAKE OUTFITTERS', -4200, { categoryId: category('Shopping'), source: 'manual' })];
    const before = rows();
    const all = pick(ids, { categoryId: category('Gifts'), personId: sam.id, note: 'trip' });
    expect(all.changeIds).toHaveLength(1);
    expect(recentChanges({ viewer: alex, now: AT })[0]).toMatchObject({
      label: '2 transactions: filed as Gifts, person set to Sam, note changed',
      detail: 'Next time: File as Gifts',
    });
    expect(undoChanges({ viewer: alex, changeIds: all.changeIds, now: SOON })).toMatchObject({ ok: true });
    expect(rows()).toEqual(before);

    const loan = createWarrantyItem({
      name: 'Car loan', vendor: null, model: null, serial: null, purchaseDate: '2026-01-05', warrantyMonths: null, isLifetime: false, priceCents: null,
      transactionId: null, typeId: createItemType('Loan of ours', 'loan').id, notes: null, ownerUserId: alex.id, currentBalanceCents: 500_000,
    });
    const tied = pick(ids, { kind: 'spending', note: 'car', loanId: loan });
    expect(tied.changeIds).toHaveLength(1);
    expect(t.sqlite.prepare('select count(*) as n from loan_payments').get()).toEqual({ n: 2 });
    expect(undoChanges({ viewer: alex, changeIds: tied.changeIds, now: SOON })).toMatchObject({ ok: true });
    expect(t.sqlite.prepare('select count(*) as n from loan_payments').get()).toEqual({ n: 0 });
    expect(rows()).toEqual(before);
  });

  it('one purchase reads as Review says it, and one store by its name', () => {
    const { alex, add, category } = start();
    const [a, b] = [add('CORNER BISTRO'), add('CORNER BISTRO')];
    const news = () => recentChanges({ viewer: alex, now: AT }).map((one) => [one.label, one.detail])[0];
    pick([a], { categoryId: category('Restaurants') });
    expect(news()).toEqual(['CORNER BISTRO: filed as Restaurants', 'Next time: File as Restaurants']);
    pick([a], { categoryId: category('Gifts'), nextTime: 'ask' });
    expect(news()).toEqual(['CORNER BISTRO: Restaurants to Gifts', 'Next time: Ask me']);
    pick([a, b], { nextTime: 'file', categoryId: category('Gifts') });
    expect(news()).toEqual(['CORNER BISTRO, 2 purchases: filed as Gifts', 'Next time: File as Gifts']);
    pick([a, b], { nextTime: 'ask' });
    expect(news()).toEqual(['CORNER BISTRO: asks from now on', '']);
  });

  it('a self-only member files their own purchase and teaches no store', () => {
    const { riley, add, row, memories, category } = start();
    const mine = add('SNACK SHACK', -500, { person: riley.id });
    const as = (choice: RowPick) => pickForRows({ viewer: riley, rowIds: [mine], pick: choice, at: AT });
    expect(as({ categoryId: category('Gifts'), nextTime: 'file' })).toEqual({ ok: false, error: SELF_ONLY_ERROR });
    expect(as({ personId: null })).toEqual({ ok: false, error: SELF_ONLY_ERROR });
    expect(as({ categoryId: category('Gifts') })).toMatchObject({ ok: true, changed: 1 });
    expect(row(mine)).toMatchObject({ categoryId: category('Gifts'), person: riley.id });
    expect(memories()).toEqual([]);
  });
});
