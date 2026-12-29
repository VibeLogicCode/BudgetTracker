import { afterEach, describe, expect, it } from 'vitest';
import { household, type Household } from '../../helpers/ledger';
import { SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { archiveCategory } from '@/lib/categories';
import { confirmCategory, fileRowsByHand } from '@/lib/categorize/engine';
import {
  acknowledgeSwitched,
  ARCHIVED_NEXT_TIME_ERROR,
  keepFiling,
  NO_STORE_ERROR,
  setNextTime,
  storeMemory,
  switchedStores,
  UNKNOWN_CATEGORY_ERROR,
} from '@/lib/categorize/next-time';
import { deleteRule, ruleOwnedError, setRuleDisabledFlag } from '@/lib/categorize/rules';
import { recentChanges, undoChange } from '@/lib/changes';
import { editRows } from '@/lib/row-edits';

let h: Household | null = null;
afterEach(() => {
  h?.t.cleanup();
  h = null;
});
const start = () => (h = household());

const AT = new Date('2026-03-10T14:00:00.000Z');
const LATER = new Date('2026-03-10T15:00:00.000Z');
const nextTimeOf = (text: string) => storeMemory([text]).get(text)?.nextTime;

describe('what a store does next time', () => {
  it('is set once and read back through any spelling of the store', () => {
    const { alex, rule, memories, category } = start();
    rule('AMZN MKTP', 'contains', 'rename', { renameTo: 'Amazon' });
    rule('AMAZON.CA', 'contains', 'rename', { renameTo: 'Amazon' });
    const shopping = category('Shopping');

    const set = setNextTime({ viewer: alex, normalizedMerchant: 'AMAZON.CA*AB1CD2EF3', nextTime: { mode: 'file', categoryId: shopping }, at: AT });

    expect(set).toEqual({ ok: true, changeId: expect.any(Number) });
    expect(memories()).toEqual([expect.objectContaining({ pattern: 'AMAZON', kind: 'category', categoryId: shopping, corrections: 0 })]);
    expect(nextTimeOf('AMZN MKTP CA*QW2ER3TY4')).toEqual({ mode: 'file', categoryId: shopping });
    expect(storeMemory(['AMZN MKTP CA']).get('AMZN MKTP CA')).toMatchObject({ key: 'AMAZON', name: 'Amazon', switchedFrom: null });
  });

  it('switched from file to ask and back leaves one rule', () => {
    const { alex, memories, category } = start();
    const groceries = category('Groceries');
    const set = (nextTime: { mode: 'file'; categoryId: number } | { mode: 'ask' }) =>
      setNextTime({ viewer: alex, normalizedMerchant: 'GREENLEAF GROCERY', nextTime, at: AT });
    set({ mode: 'file', categoryId: groceries });
    set({ mode: 'ask' });
    expect(memories().map((rule) => rule.kind)).toEqual(['always_ask']);
    expect(nextTimeOf('GREENLEAF GROCERY')).toEqual({ mode: 'ask' });
    set({ mode: 'file', categoryId: groceries });
    expect(memories().map((rule) => rule.kind)).toEqual(['category']);
  });

  it("removes the exact rules on the store's other spellings and leaves amount windows alone", () => {
    const { alex, rule, memories, category } = start();
    rule('MAPLE INS', 'contains', 'rename', { renameTo: 'Maple Insurance' });
    rule('MAPLE INS 0041', 'exact', 'category', { categoryId: category('General') });
    rule('MAPLE INS 0077', 'exact', 'always_ask');
    rule('MAPLE INS 0041', 'exact', 'category', { categoryId: category('Shopping'), min: 12500, max: 15500 });
    setNextTime({ viewer: alex, normalizedMerchant: 'MAPLE INS 0099', nextTime: { mode: 'file', categoryId: category('Groceries') }, at: AT });
    expect(memories().map((one) => [one.pattern, one.categoryId])).toEqual([
      ['MAPLE INS 0041', category('Shopping')],
      ['MAPLE INSURANCE', category('Groceries')],
    ]);
  });

  it('a store that sells everything asks with no rule stored, and an exact rule overrides it', () => {
    const { alex, memories, category } = start();
    expect(nextTimeOf('COSTCO WHOLESALE 0412')).toEqual({ mode: 'ask' });
    expect(memories()).toEqual([]);
    const groceries = category('Groceries');
    setNextTime({ viewer: alex, normalizedMerchant: 'COSTCO WHOLESALE 0412', nextTime: { mode: 'file', categoryId: groceries }, at: AT });
    expect(nextTimeOf('COSTCO WHOLESALE 0412')).toEqual({ mode: 'file', categoryId: groceries });
  });

  it("a store nobody decided about is unset when a pack files it, and a person's broader rule is an answer", () => {
    const { rule, memories, category } = start();
    rule('CORNER', 'word', 'category', { categoryId: category('Restaurants'), pack: true });
    expect(nextTimeOf('CORNER BISTRO')).toEqual({ mode: 'unset' });
    rule('BISTRO', 'word', 'category', { categoryId: category('Coffee') });
    expect(nextTimeOf('CORNER BISTRO')).toEqual({ mode: 'file', categoryId: category('Coffee') });
    expect(memories()).toEqual([]);
  });

  it("asking wins over the person's own broader rule, and filing again gives it back", () => {
    const { alex, rule, category } = start();
    const [shopping, groceries] = [category('Shopping'), category('Groceries')];
    rule('AMAZON', 'contains', 'category', { categoryId: shopping });
    expect(nextTimeOf('AMAZON.CA')).toEqual({ mode: 'file', categoryId: shopping });
    setNextTime({ viewer: alex, normalizedMerchant: 'AMAZON.CA', nextTime: { mode: 'ask' }, at: AT });
    expect(nextTimeOf('AMAZON.CA')).toEqual({ mode: 'ask' });
    setNextTime({ viewer: alex, normalizedMerchant: 'AMAZON.CA', nextTime: { mode: 'file', categoryId: groceries }, at: AT });
    expect(nextTimeOf('AMAZON.CA')).toEqual({ mode: 'file', categoryId: groceries });
  });

  it("refuses a member over another person's rule, and lets an admin write it", () => {
    const { alex, sam, rule, memories, category } = start();
    rule('GREENLEAF GROCERY', 'exact', 'category', { categoryId: category('Groceries') });
    const before = memories();
    const ask = { normalizedMerchant: 'GREENLEAF GROCERY', nextTime: { mode: 'ask' as const }, at: AT };
    expect(setNextTime({ viewer: sam, ...ask })).toEqual({ ok: false, error: ruleOwnedError('Alex', sam) });
    expect(memories()).toEqual(before);
    expect(recentChanges({ viewer: sam, now: AT })).toEqual([]);
    expect(setNextTime({ viewer: alex, ...ask }).ok).toBe(true);
  });

  it("a member cannot silence another person's rule on another spelling, but an order code's own rule is no obstacle", () => {
    const { sam, rule, memories, category } = start();
    rule('LAKE OUTFITTERS', 'contains', 'rename', { renameTo: 'Lake Outfitters' });
    rule('LAKE OUTFITTERS WEB*AB1CD2EF3', 'exact', 'category', { categoryId: category('Shopping') });
    const ask = { viewer: sam, normalizedMerchant: 'LAKE OUTFITTERS WEB*QW2ER3TY4', nextTime: { mode: 'ask' as const }, at: AT };
    expect(setNextTime(ask).ok).toBe(true);
    // The other person's rule on one past purchase stays; the store itself asks.
    expect(memories().map((one) => one.kind)).toEqual(['always_ask', 'category']);
    expect(nextTimeOf('LAKE OUTFITTERS WEB*QW2ER3TY4')).toEqual({ mode: 'ask' });

    rule('GREENLEAF', 'contains', 'rename', { renameTo: 'Greenleaf' });
    rule('GREENLEAF NORTH', 'exact', 'category', { categoryId: category('Groceries') });
    expect(setNextTime({ ...ask, normalizedMerchant: 'GREENLEAF SOUTH' }).ok).toBe(false);
  });

  it('refuses a self-only member, an empty name and a category that is gone or archived', () => {
    const { alex, riley, category, rules } = start();
    const groceries = category('Groceries');
    const file = (categoryId: number) => ({ mode: 'file' as const, categoryId });
    expect(setNextTime({ viewer: riley, normalizedMerchant: 'X', nextTime: { mode: 'ask' }, at: AT })).toEqual({ ok: false, error: SELF_ONLY_ERROR });
    expect(setNextTime({ viewer: alex, normalizedMerchant: '  ', nextTime: { mode: 'ask' }, at: AT })).toEqual({ ok: false, error: NO_STORE_ERROR });
    expect(setNextTime({ viewer: alex, normalizedMerchant: 'X', nextTime: file(99999), at: AT })).toEqual({ ok: false, error: UNKNOWN_CATEGORY_ERROR });
    archiveCategory(groceries, true);
    expect(setNextTime({ viewer: alex, normalizedMerchant: 'X', nextTime: file(groceries), at: AT })).toEqual({ ok: false, error: ARCHIVED_NEXT_TIME_ERROR });
    expect(rules()).toEqual([]);
  });

  it('saying the same thing again records nothing', () => {
    const { alex } = start();
    const ask = { viewer: alex, normalizedMerchant: 'CORNER BISTRO', nextTime: { mode: 'ask' as const }, at: AT };
    expect(setNextTime(ask)).toEqual({ ok: true, changeId: expect.any(Number) });
    expect(setNextTime(ask)).toEqual({ ok: true, changeId: null });
  });

  it('lists the two categories a store is filed under most, without guesses, transfers or archived ones', () => {
    const { add, category } = start();
    const [groceries, shopping, restaurants, coffee] = [category('Groceries'), category('Shopping'), category('Restaurants'), category('Coffee')];
    for (const categoryId of [shopping, shopping, shopping, groceries, groceries, coffee]) add('COSTCO', -100, { categoryId, source: 'manual' });
    for (let i = 0; i < 5; i += 1) add('COSTCO', -100, { categoryId: restaurants, source: 'bayes' });
    for (let i = 0; i < 5; i += 1) add('COSTCO', -100, { categoryId: restaurants, source: 'rule', newStore: true });
    for (let i = 0; i < 5; i += 1) add('COSTCO', -100, { categoryId: restaurants, source: 'manual', isTransfer: true });
    expect(storeMemory(['COSTCO']).get('COSTCO')?.usual).toEqual([
      { categoryId: shopping, count: 3 },
      { categoryId: groceries, count: 2 },
    ]);
    archiveCategory(shopping, true);
    expect(storeMemory(['COSTCO']).get('COSTCO')?.usual).toEqual([
      { categoryId: groceries, count: 2 },
      { categoryId: coffee, count: 1 },
    ]);
  });
});

describe('older ways of teaching a store write the same memory', () => {
  it('a taught pick writes one rule on the store, replacing the one on the spelling', () => {
    const { alex, rule, add, memories, category } = start();
    rule('GREENLEAF', 'contains', 'rename', { renameTo: 'Greenleaf' });
    rule('GREENLEAF 12', 'exact', 'category', { categoryId: category('General') });
    const id = add('GREENLEAF 12');
    confirmCategory({ transactionId: id, categoryId: category('Groceries'), userId: alex.id, createRule: true, actorRole: 'admin', at: AT });
    expect(memories()).toEqual([expect.objectContaining({ pattern: 'GREENLEAF', categoryId: category('Groceries') })]);
  });

  it('a store that sells everything learns only when the person says from now on', () => {
    const { alex, add, memories, training, category } = start();
    const pick = { transactionId: add('COSTCO'), categoryId: category('Groceries'), userId: alex.id, createRule: true, actorRole: 'admin' as const, at: AT };
    confirmCategory(pick);
    expect(memories()).toEqual([]);
    expect(training().tokens).toEqual([]);
    confirmCategory({ ...pick, categoryId: category('Shopping'), enableDisabledRule: true });
    expect(memories()).toEqual([expect.objectContaining({ pattern: 'COSTCO', categoryId: category('Shopping') })]);
  });

  it('filing rows by hand writes no rule and teaches nothing for a store that asks', () => {
    const { add, rules, training, row, category } = start();
    const [asks, plain] = [add('COSTCO'), add('CORNER BISTRO')];
    expect(fileRowsByHand({ rowIds: [asks, plain], categoryId: category('Restaurants'), matchPayments: false, at: AT })).toEqual({ filed: [asks, plain], skipped: [] });
    expect(rules()).toEqual([]);
    expect(row(asks)).toMatchObject({ categoryId: category('Restaurants'), source: 'manual' });
    expect((training().tokens as { token: string }[]).map((one) => one.token)).toEqual(['BISTRO', 'CORNER']);
  });
});

describe('the second correction', () => {
  function corrected() {
    const house = start();
    const [shopping, groceries, gifts] = [house.category('Shopping'), house.category('Groceries'), house.category('Gifts')];
    house.rule('LAKE OUTFITTERS', 'exact', 'category', { categoryId: shopping, by: house.sam });
    const ids = [1, 2, 3].map(() => house.add('LAKE OUTFITTERS', -4200, { categoryId: shopping, source: 'rule' }));
    const move = (id: number, categoryId: number, at = AT) => editRows({ viewer: house.alex, rowIds: [id], edit: { categoryId }, at });
    return { ...house, shopping, groceries, gifts, ids: ids as [number, number, number], move };
  }

  it('leaves the store the first time, and makes it ask the second time', () => {
    const { alex, sam, ids, move, memories, shopping, groceries, gifts } = corrected();
    expect(move(ids[0], groceries)).toMatchObject({ ok: true, switched: [] });
    expect(memories()).toEqual([expect.objectContaining({ kind: 'category', categoryId: shopping, corrections: 1 })]);

    const switched = [{ key: 'LAKE OUTFITTERS', name: 'LAKE OUTFITTERS', fromCategoryId: shopping }];
    expect(move(ids[1], gifts)).toMatchObject({ ok: true, switched });
    // It keeps the author the store's rule had.
    expect(memories()).toEqual([expect.objectContaining({ kind: 'always_ask', by: sam.id, switchedFrom: shopping })]);
    expect(storeMemory(['LAKE OUTFITTERS']).get('LAKE OUTFITTERS')).toMatchObject({ nextTime: { mode: 'ask' }, switchedFrom: shopping });
    expect(switchedStores(alex)).toEqual(switched);
  });

  it('counts a purchase once however often it is moved again, and never a move back', () => {
    const { ids, move, memories, shopping, groceries, gifts } = corrected();
    move(ids[0], groceries);
    move(ids[0], gifts);
    move(ids[0], shopping);
    expect(memories()).toEqual([expect.objectContaining({ kind: 'category', corrections: 1 })]);
  });

  it('counts one change once, however many purchases it moved', () => {
    const { alex, ids, memories, groceries } = corrected();
    editRows({ viewer: alex, rowIds: ids, edit: { categoryId: groceries }, at: AT });
    expect(memories()).toEqual([expect.objectContaining({ kind: 'category', corrections: 1 })]);
  });

  it('keepFiling puts it back, and the app never switches that store by itself again', () => {
    const { alex, sam, riley, add, ids, move, memories, shopping, groceries, gifts } = corrected();
    move(ids[0], groceries);
    move(ids[1], gifts);
    expect(keepFiling({ viewer: riley, storeKey: 'LAKE OUTFITTERS', at: AT })).toEqual({ ok: false });
    expect(keepFiling({ viewer: alex, storeKey: 'LAKE OUTFITTERS', at: AT })).toEqual({ ok: true });
    expect(memories()).toEqual([{ pattern: 'LAKE OUTFITTERS', kind: 'category', categoryId: shopping, by: sam.id, corrections: -1, switchedFrom: null }]);
    expect(keepFiling({ viewer: alex, storeKey: 'LAKE OUTFITTERS', at: AT })).toEqual({ ok: false });
    expect(switchedStores(alex)).toEqual([]);

    for (let i = 0; i < 4; i += 1) {
      expect(move(add('LAKE OUTFITTERS', -900, { categoryId: shopping, source: 'rule' }), groceries)).toMatchObject({ switched: [] });
    }
    expect(memories()).toEqual([expect.objectContaining({ kind: 'category', corrections: -1 })]);

    // Set anew, even to the same answer, and the app may notice again.
    setNextTime({ viewer: alex, normalizedMerchant: 'LAKE OUTFITTERS', nextTime: { mode: 'file', categoryId: shopping }, at: AT });
    expect(memories()).toEqual([expect.objectContaining({ kind: 'category', corrections: 0 })]);
  });

  it('is listed for each person until that person has seen it', () => {
    const { alex, sam, riley, ids, move, groceries, gifts } = corrected();
    move(ids[0], groceries);
    move(ids[1], gifts);
    expect(switchedStores(riley)).toEqual([]);
    acknowledgeSwitched(alex, LATER);
    expect(switchedStores(alex)).toEqual([]);
    expect(switchedStores(sam)).toHaveLength(1);
  });

  it('a self-only member moving their own purchase counts toward nothing', () => {
    const { riley, add, memories, shopping, groceries } = corrected();
    for (let i = 0; i < 3; i += 1) {
      const id = add('LAKE OUTFITTERS', -900, { categoryId: shopping, source: 'rule', person: riley.id });
      expect(editRows({ viewer: riley, rowIds: [id], edit: { categoryId: groceries }, at: AT })).toMatchObject({ ok: true, switched: [] });
    }
    expect(memories()).toEqual([expect.objectContaining({ kind: 'category', categoryId: shopping, corrections: 0 })]);
  });
});

describe('the second correction at a store a broad rule files', () => {
  const OAK = 'OAKRIDGE BOOKS 12';

  /** A store filed under Shopping by one rule that covers more than it, with nothing settled. */
  function filed(by: 'pack' | 'sam') {
    const house = start();
    const [shopping, groceries, gifts] = [house.category('Shopping'), house.category('Groceries'), house.category('Gifts')];
    const broad = house.rule('OAKRIDGE', 'contains', 'category', { categoryId: shopping, ...(by === 'pack' ? { pack: true } : { by: house.sam }) });
    const buy = (text = OAK, over: Parameters<Household['add']>[2] = {}) => house.add(text, -4200, { categoryId: shopping, source: 'rule', ...over });
    const move = (rowIds: number[], categoryId = groceries, viewer = house.alex) => {
      const edited = editRows({ viewer, rowIds, edit: { categoryId }, at: AT });
      if (!edited.ok) throw new Error(edited.error);
      return edited;
    };
    /** The one count there is, for the rule every store here is filed by. */
    const counted = (store = OAK) => [{ ruleId: broad, store, categoryId: shopping, corrections: 1 }];
    return { ...house, shopping, groceries, gifts, broad, buy, move, counted };
  }

  it.each(['pack', 'sam'] as const)('counts the first and asks from the second (rule from %s)', (by) => {
    const { alex, buy, move, importRows, row, memories, counts, counted, shopping, gifts } = filed(by);
    const ids = [buy(), buy()];

    const first = move([ids[0] as number]);
    expect(first.switched).toEqual([]);
    expect(counts()).toEqual(counted());
    expect(memories()).toEqual([]);
    // Nothing is said about it, and the store files as it did.
    expect(recentChanges({ viewer: alex, now: AT })).toEqual([expect.objectContaining({ label: `${OAK}: Shopping to Groceries`, detail: '' })]);
    expect(switchedStores(alex)).toEqual([]);
    const [next] = importRows([OAK]);
    expect(row(next as number)).toMatchObject({ categoryId: shopping, source: 'rule', newStore: 0 });

    const switched = [{ key: OAK, name: OAK, fromCategoryId: shopping }];
    expect(move([ids[1] as number], gifts).switched).toEqual(switched);
    expect(counts()).toEqual([]);
    expect(memories()).toEqual([{ pattern: OAK, kind: 'always_ask', categoryId: null, by: null, corrections: 0, switchedFrom: shopping }]);
    expect(switchedStores(alex)).toEqual(switched);
    expect(nextTimeOf(OAK)).toEqual({ mode: 'ask' });
  });

  it.each(['pack', 'sam'] as const)('is undone with the change that wrote it, before and after the switch (rule from %s)', (by) => {
    const { alex, buy, move, state, counts, counted, gifts } = filed(by);
    const ids = [buy(), buy()];
    const untouched = state();
    const first = move([ids[0] as number]);
    expect(undoChange({ viewer: alex, changeId: first.changeId as number, now: AT })).toMatchObject({ ok: true, rows: 1 });
    expect(state()).toEqual(untouched);

    const again = move([ids[0] as number]);
    const once = state();
    const second = move([ids[1] as number], gifts);
    expect(undoChange({ viewer: alex, changeId: second.changeId as number, now: AT })).toMatchObject({ ok: true, rows: 1 });
    expect(state()).toEqual(once);
    expect(counts()).toEqual(counted());
    expect(undoChange({ viewer: alex, changeId: again.changeId as number, now: AT })).toMatchObject({ ok: true, rows: 1 });
    expect(state()).toEqual(untouched);
  });

  it('counts one change once, however many purchases it moved', () => {
    const { buy, move, counts, counted } = filed('pack');
    expect(move([buy(), buy(), buy()]).switched).toEqual([]);
    expect(counts()).toEqual(counted());
    expect(move([buy(), buy()]).switched).toHaveLength(1);
  });

  it('leaves another store the same rule files to that rule, and shows it once as New', () => {
    const { buy, move, importRows, row, counts, counted, shopping } = filed('pack');
    move([buy()]);
    const [other] = importRows(['OAKRIDGE CAFE']);
    expect(row(other as number)).toMatchObject({ categoryId: shopping, source: 'rule', newStore: 1 });
    expect(counts()).toEqual(counted());
    expect(nextTimeOf('OAKRIDGE CAFE')).toEqual({ mode: 'unset' });
    // Nobody has decided about the store the count is for either.
    expect(nextTimeOf(OAK)).toEqual({ mode: 'unset' });
  });

  it('keeps the count on the store, whatever order code the bank prints', () => {
    const { buy, move, counts, counted, shopping } = filed('pack');
    move([buy('OAKRIDGE.CA*AB1CD2EF3')]);
    expect(counts()).toEqual(counted('OAKRIDGE.CA'));
    expect(move([buy('OAKRIDGE.CA*ZX9YW8VU7')]).switched).toEqual([{ key: 'OAKRIDGE.CA', name: 'OAKRIDGE.CA', fromCategoryId: shopping }]);
  });

  it("keeps the count on a pack's own rule for the store, which stays the pack's", () => {
    const { rule, rules, buy, move, shopping, groceries } = filed('pack');
    const own = rule('CEDAR STALL', 'exact', 'category', { categoryId: shopping, pack: true });
    move([buy('CEDAR STALL')]);
    expect(rules().find((one) => one.id === own)).toMatchObject({ corrections: 1, pack_source: 'canadian-merchants', category_id: shopping });
    expect(rules()).toHaveLength(2);
    expect(move([buy('CEDAR STALL')], groceries).switched).toHaveLength(1);
    expect(nextTimeOf('CEDAR STALL')).toEqual({ mode: 'ask' });
  });

  it("names nobody, so any adult can still decide about the store", () => {
    const { sam, buy, move, memories, counts, groceries, shopping } = filed('pack');
    move([buy()], groceries);
    expect(setNextTime({ viewer: sam, normalizedMerchant: OAK, nextTime: { mode: 'file', categoryId: groceries }, at: AT })).toMatchObject({ ok: true });
    expect(memories()).toEqual([expect.objectContaining({ categoryId: groceries, corrections: 0 })]);
    expect(counts()).toEqual([]);
    expect(shopping).not.toBe(groceries);
  });

  it.each(['changed', 'switched off', 'deleted'] as const)('leaves nothing behind when the broad rule is %s', (how) => {
    const { alex, t, broad, buy, move, importRows, row, memories, counts, shopping, gifts } = filed('sam');
    move([buy()]);
    if (how === 'changed') t.sqlite.prepare('update merchant_rules set category_id = ? where id = ?').run(gifts, broad);
    else if (how === 'switched off') setRuleDisabledFlag(broad, true, AT);
    else deleteRule(broad);
    const [next] = importRows([OAK]);
    expect(row(next as number).categoryId).toBe(how === 'changed' ? gifts : null);
    expect(memories()).toEqual([]);
    expect(nextTimeOf(OAK)).toEqual(how === 'changed' ? { mode: 'file', categoryId: gifts } : { mode: 'unset' });
    if (how === 'deleted') expect(counts()).toEqual([]);
    // What was counted against Shopping says nothing about a rule that files somewhere else.
    if (how === 'changed') {
      expect(move([buy(OAK, { categoryId: gifts })]).switched).toEqual([]);
      expect(counts()).toEqual([{ ruleId: broad, store: OAK, categoryId: gifts, corrections: 1 }]);
      expect(switchedStores(alex)).toEqual([]);
    }
    expect(shopping).not.toBe(gifts);
  });

  it('is not in the way of undoing an earlier change at the store', () => {
    const { alex, buy, move, counts } = filed('pack');
    const elsewhere = buy(OAK, { categoryId: null, source: 'none' });
    const earlier = move([elsewhere]);
    move([buy()]);
    expect(counts()).toHaveLength(1);
    expect(undoChange({ viewer: alex, changeId: earlier.changeId as number, now: AT })).toMatchObject({ ok: true, rows: 1 });
    expect(counts()).toHaveLength(1);
  });

  it('counts nothing for an amount window, a self-only member, or a purchase filed somewhere else', () => {
    const { rule, riley, buy, move, memories, counts, gifts, groceries } = filed('pack');
    rule('OAKRIDGE', 'contains', 'category', { categoryId: gifts, min: 4000, max: 5000, pack: true });
    move([buy(OAK, { categoryId: gifts })]);
    expect([memories(), counts()]).toEqual([[], []]);

    rule('MILL STREET', 'contains', 'category', { categoryId: gifts, pack: true });
    move([buy('MILL STREET DELI', { categoryId: gifts, person: riley.id })], groceries, riley);
    move([buy('MILL STREET DELI', { categoryId: groceries, source: 'manual' })], gifts);
    expect([memories(), counts()]).toEqual([[], []]);
  });

  it('never writes over a rule somebody has on the store, even one that is switched off', () => {
    const { sam, rule, rules, counts, counted, buy, move, gifts } = filed('pack');
    const off = rule(OAK, 'exact', 'category', { categoryId: gifts, by: sam });
    setRuleDisabledFlag(off, true, AT);
    const before = rules();
    for (let i = 0; i < 3; i += 1) expect(move([buy()]).switched).toEqual([]);
    expect(rules()).toEqual(before);
    expect(counts()).toEqual([]);
    deleteRule(off);
    move([buy()]);
    expect(counts()).toEqual(counted());
  });

  it('counts nothing where a rule on the store would change what the store does for another purchase', () => {
    const { rule, buy, move, memories, counts, shopping, gifts, groceries } = filed('pack');
    // Two spellings of one store that the pack files apart.
    rule('MILL MARKET', 'contains', 'category', { categoryId: shopping, pack: true });
    rule('MILL MARKET FUEL', 'contains', 'category', { categoryId: gifts, pack: true });
    rule('MILL MARKET', 'contains', 'rename', { renameTo: 'Mill Market' });
    buy('MILL MARKET FUEL', { categoryId: gifts });
    move([buy('MILL MARKET 7')]);
    // A store that asks, and the one spelling the pack files.
    rule('COSTCO', 'contains', 'rename', { renameTo: 'Costco', pack: true });
    rule('COSTCO GAS', 'contains', 'category', { categoryId: gifts, pack: true });
    move([buy('COSTCO GAS', { categoryId: gifts })]);
    // An amount the pack files elsewhere.
    rule('BIRCH INSURANCE', 'contains', 'category', { categoryId: shopping, pack: true });
    rule('BIRCH INSURANCE', 'contains', 'category', { categoryId: gifts, min: 12_000, max: 15_000, pack: true });
    move([buy('BIRCH INSURANCE')], groceries);
    expect([memories(), counts()]).toEqual([[], []]);
  });
});
