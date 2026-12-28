import { afterEach, describe, expect, it } from 'vitest';
import { household, type Household } from '../helpers/ledger';
import { SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { setNextTime } from '@/lib/categorize/next-time';
import { undoChanges } from '@/lib/changes';
import { NEXT_TIME_NEEDS_CATEGORY_ERROR, pickForRows, type RowPick } from '@/lib/pick-rows';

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
