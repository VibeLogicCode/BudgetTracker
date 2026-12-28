import { afterEach, describe, expect, it } from 'vitest';
import { household, type Household } from '../helpers/ledger';
import { NOT_YOURS_ERROR, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { archiveCategory } from '@/lib/categories';
import { ARCHIVED_NEXT_TIME_ERROR, UNKNOWN_CATEGORY_ERROR } from '@/lib/categorize/next-time';
import { recentChanges, undoChange } from '@/lib/changes';
import { reviewStores } from '@/lib/review';
import { editRows, NO_EDIT_ERROR, NO_ROWS_ERROR, NOTE_TOO_LONG_ERROR, type RowEdit } from '@/lib/row-edits';
import { UNKNOWN_SPLIT_PERSON_ERROR } from '@/lib/splits';

let h: Household | null = null;
afterEach(() => {
  h?.t.cleanup();
  h = null;
});
const start = () => (h = household());
const AT = new Date('2026-03-10T14:00:00.000Z');

describe('editRows', () => {
  it('changes several things at once as one change, and says what it did', () => {
    const { alex, sam, add, row, state, category } = start();
    const [general, restaurants] = [category('Shopping'), category('Restaurants')];
    const id = add('CORNER BISTRO', -900, { categoryId: general, source: 'manual' });
    const before = state();
    const edited = editRows({ viewer: alex, rowIds: [id], edit: { categoryId: restaurants, personId: sam.id, note: ' lunch ' }, at: AT });
    expect(edited).toEqual({ ok: true, changeId: expect.any(Number), skipped: 0, switched: [] });
    expect(row(id)).toMatchObject({ categoryId: restaurants, source: 'manual', person: sam.id, notes: 'lunch' });
    expect(recentChanges({ viewer: alex, now: AT })[0]?.label).toBe('CORNER BISTRO: Shopping to Restaurants, person set to Sam, note changed');
    // The fixture row was never taught, so taking the lesson back starts from an empty count.
    if (edited.ok) expect(undoChange({ viewer: alex, changeId: edited.changeId as number, now: AT }).ok).toBe(true);
    expect(state().rows).toEqual(before.rows);
  });

  it('writes no rule for a category, a person or a kind', () => {
    const { alex, sam, add, rules, category } = start();
    const ids = [add('CORNER BISTRO'), add('CORNER BISTRO')];
    for (const edit of [{ categoryId: category('Restaurants') }, { personId: sam.id }, { kind: 'transfer' }, { kind: 'spending' }] as RowEdit[]) {
      expect(editRows({ viewer: alex, rowIds: ids, edit, at: AT }).ok).toBe(true);
    }
    expect(rules()).toEqual([]);
  });

  it('gives a list of rows one line', () => {
    const { alex, add, category } = start();
    const label = (rowIds: number[], edit: RowEdit) => {
      editRows({ viewer: alex, rowIds, edit, at: AT });
      return recentChanges({ viewer: alex, now: AT, limit: 1 })[0]?.label;
    };
    const [a, b, c] = [add('CORNER BISTRO'), add('CORNER BISTRO'), add('LAKE OUTFITTERS')];
    expect(label([a, b], { categoryId: category('Restaurants') })).toBe('CORNER BISTRO, 2 purchases: filed as Restaurants');
    expect(label([a, b, c], { categoryId: category('Gifts') })).toBe('3 transactions: filed as Gifts');
    expect(label([a, b, c], { note: 'trip' })).toBe('Note added to 3');
    expect(label([a, b, c], { note: '' })).toBe('Note removed from 3');
    expect(label([c], { kind: 'transfer' })).toBe('LAKE OUTFITTERS: marked as a transfer');
    expect(label([c], { kind: 'spending' })).toBe('LAKE OUTFITTERS: counted as spending');
    expect(label([a], { categoryId: null })).toBe('CORNER BISTRO: back to Review');
  });

  it('a purchase whose category is taken away waits in Review again', () => {
    const { alex, add, row, category } = start();
    const id = add('CORNER BISTRO', -900, { categoryId: category('Restaurants'), source: 'manual' });
    editRows({ viewer: alex, rowIds: [id], edit: { categoryId: null }, at: AT });
    expect(row(id)).toMatchObject({ categoryId: null, source: 'none' });
    expect(reviewStores(alex).waiting).toBe(1);
  });

  it('a purchase of a new store keeps waiting when only its person or note changed, and leaves with a category', () => {
    const { alex, sam, rule, importRows, row, category } = start();
    const restaurants = category('Restaurants');
    rule('BISTRO', 'word', 'category', { categoryId: restaurants });
    const [id] = importRows(['CORNER BISTRO']) as [number];
    editRows({ viewer: alex, rowIds: [id], edit: { personId: sam.id, note: 'team lunch' }, at: AT });
    expect(row(id).newStore).toBe(1);
    // The same category still counts: the person has now said so.
    editRows({ viewer: alex, rowIds: [id], edit: { categoryId: restaurants }, at: AT });
    expect(row(id)).toMatchObject({ newStore: 0, source: 'manual', categoryId: restaurants });
    expect(reviewStores(alex).waiting).toBe(0);
  });

  it('counts the rows it could not change', () => {
    const { t, alex, add, row, category } = start();
    const [groceries, gifts] = [category('Groceries'), category('Gifts')];
    const plain = add('CORNER MARKET', -1000);
    const split = add('CORNER MARKET', -1000);
    t.sqlite
      .prepare("insert into transaction_splits (txn_id, category_id, amount_cents, created_at) values (?, ?, -400, '2026-03-10'), (?, ?, -600, '2026-03-10')")
      .run(split, groceries, split, gifts);
    const transfer = add('MAPLE SAVINGS', -1000, { isTransfer: true });
    expect(editRows({ viewer: alex, rowIds: [plain, split, transfer, 99999], edit: { categoryId: gifts }, at: AT })).toMatchObject({ ok: true, skipped: 3 });
    expect([row(plain).categoryId, row(split).categoryId, row(transfer).categoryId]).toEqual([gifts, null, null]);
    expect(editRows({ viewer: alex, rowIds: [split], edit: { kind: 'transfer' }, at: AT })).toMatchObject({ ok: true, changeId: null, skipped: 1 });
  });

  it('refuses what is not there to use, and changes nothing', () => {
    const { alex, add, state, category } = start();
    const id = add('CORNER BISTRO');
    const coffee = category('Coffee');
    archiveCategory(coffee, true);
    const before = state();
    const error = (rowIds: number[], edit: RowEdit) => {
      const result = editRows({ viewer: alex, rowIds, edit, at: AT });
      return result.ok ? null : result.error;
    };
    expect(error([], { note: 'x' })).toBe(NO_ROWS_ERROR);
    expect(error([id], {})).toBe(NO_EDIT_ERROR);
    expect(error([id], { note: 'x'.repeat(2001) })).toBe(NOTE_TOO_LONG_ERROR);
    expect(error([id], { categoryId: 99999 })).toBe(UNKNOWN_CATEGORY_ERROR);
    expect(error([id], { categoryId: coffee })).toBe(ARCHIVED_NEXT_TIME_ERROR);
    expect(error([id], { personId: 99999 })).toBe(UNKNOWN_SPLIT_PERSON_ERROR);
    expect(state()).toEqual(before);
  });

  it('lets a self-only member set a category and a note on their own purchases only', () => {
    const { riley, sam, add, row, rules, state, category } = start();
    const own = add('CORNER BISTRO', -900, { person: riley.id });
    const other = add('CORNER BISTRO', -900, { person: sam.id });
    const restaurants = category('Restaurants');
    expect(editRows({ viewer: riley, rowIds: [own], edit: { categoryId: restaurants, note: 'lunch' }, at: AT })).toMatchObject({ ok: true, switched: [] });
    expect(row(own)).toMatchObject({ categoryId: restaurants, notes: 'lunch' });
    expect(rules()).toEqual([]);

    const before = state();
    expect(editRows({ viewer: riley, rowIds: [own, other], edit: { categoryId: restaurants }, at: AT })).toEqual({ ok: false, error: NOT_YOURS_ERROR });
    expect(editRows({ viewer: riley, rowIds: [own], edit: { personId: sam.id }, at: AT })).toEqual({ ok: false, error: SELF_ONLY_ERROR });
    expect(editRows({ viewer: riley, rowIds: [own], edit: { kind: 'transfer' }, at: AT })).toEqual({ ok: false, error: SELF_ONLY_ERROR });
    expect(state()).toEqual(before);
  });
});
