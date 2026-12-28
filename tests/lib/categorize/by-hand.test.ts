import { afterEach, describe, expect, it } from 'vitest';
import { household, type Household } from '../../helpers/ledger';
import { clearCategory, confirmCategory, fileRowsByHand } from '@/lib/categorize/engine';
import { setNextTime } from '@/lib/categorize/next-time';
import { undoChange } from '@/lib/changes';
import { undoImport } from '@/lib/import/commit';
import { editRows } from '@/lib/row-edits';
import { deleteTransaction } from '@/lib/transactions';

let h: Household | null = null;
afterEach(() => {
  h?.t.cleanup();
  h = null;
});
const start = () => (h = household());
const AT = new Date('2026-03-10T14:00:00.000Z');

/** What a purchase filed by hand taught the guess is taken back with it: all of that, and no more. */
describe('taking a filing back', () => {
  const BARN = 'PARCEL BARN';
  function barn() {
    const house = start();
    const gifts = house.category('Gifts');
    const file = (ids: number[], categoryId: number | null) => fileRowsByHand({ rowIds: ids, categoryId, matchPayments: false, at: AT });
    const nextTime = (nextTime: { mode: 'ask' } | { mode: 'file'; categoryId: number }) =>
      setNextTime({ viewer: house.alex, normalizedMerchant: BARN, nextTime, at: AT });
    return { ...house, gifts, file, nextTime };
  }
  type Barn = ReturnType<typeof barn>;

  const ways: [string, (house: Barn, id: number) => void][] = [
    ['back to Review', ({ file }, id) => file([id], null)],
    ['cleared', ({ alex }, id) => void clearCategory({ transactionId: id, userId: alex.id, deleteRule: false, at: AT })],
    ['deleted', ({ alex }, id) => void deleteTransaction({ txnId: id, userId: alex.id, viewer: alex, at: AT })],
    [
      'gone with its import',
      ({ t, account, alex }, id) => {
        const importId = Number(
          t.sqlite
            .prepare("insert into imports (account_id, filename, imported_by, created_at) values (?, 'march.csv', ?, '2026-03-09')")
            .run(account, alex.id).lastInsertRowid,
        );
        t.sqlite.prepare('update transactions set import_id = ? where id = ?').run(importId, id);
        t.sqlite.prepare("insert into transaction_imports (transaction_id, import_id, created_at) values (?, ?, '2026-03-09')").run(id, importId);
        undoImport(importId);
      },
    ],
  ];

  it.each(ways)('%s: one filed while its store asked taught nothing, whatever the store does now', (_name, takeBack) => {
    const house = barn();
    const { add, file, nextTime, training, gifts } = house;
    file([add(BARN), add(BARN)], gifts);
    const taught = training();
    nextTime({ mode: 'ask' });
    const third = add(BARN);
    file([third], gifts);
    expect(training()).toEqual(taught);
    nextTime({ mode: 'file', categoryId: gifts });
    takeBack(house, third);
    expect(training()).toEqual(taught);
  });

  it.each(ways)('%s: one filed while its store learned takes that back, though the store asks now', (_name, takeBack) => {
    const house = barn();
    const { add, file, nextTime, training, gifts } = house;
    file([add(BARN)], gifts);
    const taught = training();
    const second = add(BARN);
    file([second], gifts);
    expect(training()).not.toEqual(taught);
    nextTime({ mode: 'ask' });
    takeBack(house, second);
    expect(training()).toEqual(taught);
  });

  it('moved to another category, it takes back the first and teaches the second only if its store learns', () => {
    const { add, file, nextTime, training, gifts, category, alex } = barn();
    const groceries = category('Groceries');
    const teach = (id: number, categoryId: number) =>
      confirmCategory({ transactionId: id, categoryId, userId: alex.id, createRule: false, actorRole: 'admin', at: AT });
    const docs = () => new Map((training().totals as { category_id: number; doc_count: number }[]).map((row) => [row.category_id, row.doc_count]));
    const [a, b] = [add(BARN), add(BARN)];
    file([a], gifts);
    teach(b, gifts);
    nextTime({ mode: 'ask' });
    file([a], groceries);
    teach(b, groceries);
    expect([docs().get(gifts), docs().get(groceries) ?? 0]).toEqual([0, 0]);
    nextTime({ mode: 'file', categoryId: gifts });
    file([a], gifts);
    teach(b, gifts);
    expect(docs().get(gifts)).toBe(2);
  });

  it('an undo puts back what the purchase was known to have taught', () => {
    const { add, state, alex, gifts, category, nextTime } = barn();
    const id = add(BARN);
    const edit = (categoryId: number) => {
      const done = editRows({ viewer: alex, rowIds: [id], edit: { categoryId }, at: AT });
      return (done as { changeId: number }).changeId;
    };
    edit(gifts);
    nextTime({ mode: 'ask' });
    const before = state();
    const moved = edit(category('Groceries'));
    expect(undoChange({ viewer: alex, changeId: moved, now: AT }).ok).toBe(true);
    expect(state()).toEqual(before);
  });
});

/** A member who sees only their own files a purchase; the adults have still not seen its store. */
describe('a store only a self-only member has filed', () => {
  const SHACK = 'SNACK SHACK';
  function shack() {
    const house = start();
    const restaurants = house.category('Restaurants');
    house.rule('SHACK', 'word', 'category', { categoryId: restaurants, pack: true });
    const mine = house.importRows([SHACK], { person: house.riley.id })[0] as number;
    const edit = (viewer: Household['alex'], categoryId: number | null) => {
      const done = editRows({ viewer, rowIds: [mine], edit: { categoryId }, at: AT });
      if (!done.ok || done.changeId === null) throw new Error('fixture');
      return done.changeId;
    };
    const nextIsNew = () => house.row(house.importRows([SHACK])[0] as number).newStore === 1;
    return { ...house, restaurants, mine, edit, nextIsNew };
  }

  it('is still new to the household', () => {
    const { riley, row, mine, edit, nextIsNew, restaurants } = shack();
    edit(riley, restaurants);
    expect(row(mine)).toMatchObject({ categoryId: restaurants, source: 'manual', newStore: 0 });
    expect(nextIsNew()).toBe(true);
  });

  it('is known once an adult files that purchase, and new again when they take it back', () => {
    const { alex, riley, edit, nextIsNew, state, category, restaurants } = shack();
    edit(riley, restaurants);
    const before = state();
    const theirs = edit(alex, category('Gifts'));
    expect(state()).not.toEqual(before);
    expect(undoChange({ viewer: alex, changeId: theirs, now: AT }).ok).toBe(true);
    expect(state()).toEqual(before);
    edit(alex, category('Gifts'));
    expect(nextIsNew()).toBe(false);
  });

  it('stays known when the purchase had been filed before they moved it', () => {
    const { alex, riley, edit, nextIsNew, category, restaurants } = shack();
    edit(alex, restaurants);
    edit(riley, category('Gifts'));
    expect(nextIsNew()).toBe(false);
  });

  it('stays new however often they move it', () => {
    const { riley, edit, nextIsNew, category, restaurants } = shack();
    edit(riley, restaurants);
    edit(riley, category('Gifts'));
    edit(riley, null);
    edit(riley, restaurants);
    expect(nextIsNew()).toBe(true);
  });
});
