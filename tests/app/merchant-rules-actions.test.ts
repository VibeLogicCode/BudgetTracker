import { describe, it, expect, vi, afterEach } from 'vitest';
import { createSeededTestDb, categoryIdByName, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { sql } from 'drizzle-orm';
import { normalizeMerchant } from '@/lib/categorize/normalize';
import { nowIso } from '@/lib/clock';

let currentUser = { id: 1, name: 'Admin', username: 'admin', role: 'admin' as const };

vi.mock('@/lib/auth/session', () => ({
  requireAdmin: vi.fn(async () => currentUser),
  requireUser: vi.fn(async () => currentUser),
}));

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

import { requireAdmin } from '@/lib/auth/session';
import {
  countRuleRowsAction,
  deleteRuleAction,
  previewRerunAllAction,
  rerunAllAction,
  saveRuleAction,
  setRuleDisabledAction,
} from '@/app/(app)/settings/merchant-rules/actions';
import { setStoreNextTimeAction, undoStoreAction } from '@/app/(app)/settings/merchant-rules/store-actions';
import {
  CATEGORY_RULE_NEEDS_CATEGORY_ERROR,
  listRules,
  setAlwaysAskRule,
  setRuleDisabledFlag,
  upsertRuleFromCorrection,
} from '@/lib/categorize/rules';
import { rerunEngine, upsertRenameRule } from '@/lib/categorize/engine';
import { archiveCategory, listCategories } from '@/lib/categories';

let current: TestDb | null = null;
afterEach(() => {
  current?.cleanup();
  current = null;
});

function formData(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

function setup() {
  current = createSeededTestDb();
  const userId = insertTestUser(current.db, { name: 'Admin', username: 'admin' });
  const accountId = insertTestAccount(current.db);
  currentUser = { id: userId, name: 'Admin', username: 'admin', role: 'admin' };
  /** `date` is optional and defaults to the original fixture date, so every pre-v1.24.0 caller
   *  reads exactly as it did; the date-range tests below are the reason it exists. */
  const add = (rawDescription: string, date = '2026-03-02') => {
    const row = current!.db.get<{ id: number }>(sql`
      insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, categorization_source, created_by, created_at, updated_at)
      values (${accountId}, ${date}, ${rawDescription}, ${normalizeMerchant(rawDescription)}, -1000, 'none', ${userId}, ${nowIso()}, ${nowIso()})
      returning id`);
    return row.id;
  };
  return { db: current.db, sqlite: current.sqlite, userId, accountId, add };
}

describe('saveRuleAction', () => {
  it('creates a category rule', async () => {
    const { db, userId } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const result = await saveRuleAction(
      {},
      formData({ pattern: 'tim hortons', matchType: 'exact', ruleKind: 'category', categoryId: String(coffee), renameTo: '' }),
    );
    expect(result.message).toBeTruthy();
    // item 9: uppercased on save, even though this admin typed it lowercase.
    expect(listRules('category')).toHaveLength(1);
    expect(listRules('category')[0]).toMatchObject({ pattern: 'TIM HORTONS', categoryId: coffee, createdBy: userId });
  });

  it('creates a rename rule and reports how many transactions it applied to', async () => {
    const { add } = setup();
    add('MCDONALDS');
    add('MCDONALDS');
    const result = await saveRuleAction(
      {},
      formData({ pattern: 'MCDONALDS', matchType: 'exact', ruleKind: 'rename', categoryId: '', renameTo: "McDonald's" }),
    );
    expect(result.message).toMatch(/applied to 2 transaction/);
  });

  it('rejects a rename rule with no display name', async () => {
    setup();
    const result = await saveRuleAction(
      {},
      formData({ pattern: 'MCDONALDS', matchType: 'exact', ruleKind: 'rename', categoryId: '', renameTo: '   ' }),
    );
    expect(result.error).toBe('Type the name to show.');
  });

  /**
   * v1.31.0 R-02 (P2). The Category select offers "(none)" for every kind, so "category" plus an
   * untouched select saved a rule that WON its merchant in matchRule and then had nothing to file
   * it as -- the merchant silently stopped being categorised by anything, including by the shorter
   * rule that would have. Refused here in the sentence rules.ts exports, and nowhere silently.
   */
  it('refuses a category rule with no category, and writes nothing', async () => {
    setup();
    const result = await saveRuleAction(
      {},
      formData({ pattern: 'TIM HORTONS', matchType: 'exact', ruleKind: 'category', categoryId: '', renameTo: '' }),
    );
    expect(result.error).toBe(CATEGORY_RULE_NEEDS_CATEGORY_ERROR);
    expect(result.message).toBeUndefined();
    expect(listRules()).toHaveLength(0);
  });

  it('still accepts the kinds whose outcome is not a category with an empty select', async () => {
    setup();
    expect(
      (await saveRuleAction({}, formData({ pattern: 'E-TRANSFER', matchType: 'contains', ruleKind: 'transfer', categoryId: '', renameTo: '' })))
        .message,
    ).toBeTruthy();
    expect(
      (await saveRuleAction({}, formData({ pattern: 'VISA PAYMENT', matchType: 'exact', ruleKind: 'not_transfer', categoryId: '', renameTo: '' })))
        .message,
    ).toBeTruthy();
    expect(listRules()).toHaveLength(2);
  });

  it('rejects an empty pattern', async () => {
    setup();
    const result = await saveRuleAction({}, formData({ pattern: '', matchType: 'exact', ruleKind: 'category', categoryId: '', renameTo: '' }));
    expect(result.error).toBeTruthy();
  });

  it('refuses a non-admin caller', async () => {
    setup();
    vi.mocked(requireAdmin).mockRejectedValueOnce(new Error('not admin'));
    await expect(
      saveRuleAction({}, formData({ pattern: 'X', matchType: 'exact', ruleKind: 'category', categoryId: '', renameTo: '' })),
    ).rejects.toThrow(/not admin/);
  });
});

describe('deleteRuleAction', () => {
  it('returns a clean error for a non-numeric ruleId', async () => {
    setup();
    const result = await deleteRuleAction({}, formData({ ruleId: 'nope' }));
    expect(result.error).toBeTruthy();
  });

  it('returns an error when the rule does not exist', async () => {
    setup();
    const result = await deleteRuleAction({}, formData({ ruleId: '999999' }));
    expect(result.error).toBeTruthy();
  });

  it('deletes a category rule', async () => {
    const { db, userId } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const upserted = upsertRuleFromCorrection({ pattern: 'TIM HORTONS', matchType: 'exact', ruleKind: 'category', categoryId: coffee, createdBy: userId, actorRole: 'admin' });
    if (!upserted.ok) throw new Error('unexpected refusal');
    const result = await deleteRuleAction({}, formData({ ruleId: String(upserted.ruleId) }));
    expect(result.message).toBeTruthy();
    expect(listRules().find((r) => r.id === upserted.ruleId)).toBeUndefined();
  });

  it('deleting a rename rule reports how many transactions reverted', async () => {
    const { add, userId } = setup();
    add('MCDONALDS');
    const upserted = upsertRenameRule({ pattern: 'MCDONALDS', matchType: 'exact', renameTo: "McDonald's", userId, actorRole: 'admin' });
    if (!upserted.ok) throw new Error('unexpected refusal');
    const result = await deleteRuleAction({}, formData({ ruleId: String(upserted.ruleId) }));
    expect(result.message).toMatch(/1 transaction went back to the bank’s wording/);
  });
});

const read = (id: number) =>
  current!.sqlite.prepare('select category_id, categorization_source, is_transfer, display_description from transactions where id = ?').get(id) as {
    category_id: number | null;
    categorization_source: string;
    is_transfer: number;
    display_description: string | null;
  };

function categoryRule(pattern: string, categoryId: number, userId: number, matchType: 'exact' | 'contains' | 'word' = 'exact'): number {
  const written = upsertRuleFromCorrection({ pattern, matchType, ruleKind: 'category', categoryId, createdBy: userId, actorRole: 'admin' });
  if (!written.ok) throw new Error('unexpected refusal');
  return written.ruleId;
}

describe('an edit replaces the rule it was opened on', () => {
  it('a new text leaves one rule, not two', async () => {
    const { db, userId } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const id = categoryRule('CORNER', coffee, userId, 'contains');
    const result = await saveRuleAction(
      {},
      formData({ pattern: 'corner bistro', matchType: 'word', ruleKind: 'category', categoryId: String(coffee), renameTo: '', fromRuleId: String(id) }),
    );
    expect(result.message).toBe('Rule saved.');
    expect(listRules()).toMatchObject([{ pattern: 'CORNER BISTRO', matchType: 'word', categoryId: coffee }]);
  });

  it('a new amount range replaces the old one', async () => {
    const { db, userId } = setup();
    const insurance = categoryIdByName(db, 'Groceries');
    const fields = { pattern: 'INSUREMART', matchType: 'exact', ruleKind: 'category', categoryId: String(insurance), renameTo: '' };
    await saveRuleAction({}, formData({ ...fields, amountMin: '125.00', amountMax: '155' }));
    const [first] = listRules();
    await saveRuleAction({}, formData({ ...fields, amountMin: '125', amountMax: '', fromRuleId: String(first.id) }));
    expect(listRules()).toMatchObject([{ amountMinCents: 12500, amountMaxCents: null, createdBy: userId }]);
  });

  it('a name rule puts back what it no longer covers', async () => {
    const { add, userId } = setup();
    const both = [add('BOOKSHOP ONE'), add('BOOKSHOP TWO')];
    const written = upsertRenameRule({ pattern: 'BOOKSHOP', matchType: 'contains', renameTo: 'Bookshop', userId, actorRole: 'admin' });
    if (!written.ok) throw new Error('unexpected refusal');
    await saveRuleAction(
      {},
      formData({ pattern: 'BOOKSHOP ONE', matchType: 'exact', ruleKind: 'rename', categoryId: '', renameTo: 'Bookshop', fromRuleId: String(written.ruleId) }),
    );
    expect(both.map((id) => read(id).display_description)).toEqual(['Bookshop', null]);
    expect(listRules()).toHaveLength(1);
  });

  it('keeps who wrote it, and stays off when it was off', async () => {
    const { db } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const sam = insertTestUser(db, { name: 'Sam', username: 'sam' });
    const id = categoryRule('CORNER', coffee, sam, 'contains');
    setRuleDisabledFlag(id, true);
    await saveRuleAction({}, formData({ pattern: 'CORNER BISTRO', matchType: 'contains', ruleKind: 'category', categoryId: String(coffee), renameTo: '', fromRuleId: String(id) }));
    const [rule] = listRules();
    expect(rule).toMatchObject({ pattern: 'CORNER BISTRO', createdBy: sam });
    expect(rule.disabledAt).not.toBeNull();
  });

  it('never writes over another rule, from an edit or a new one', async () => {
    const { db, userId } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const groceries = categoryIdByName(db, 'Groceries');
    categoryRule('BAKERY', coffee, userId, 'contains');
    const other = categoryRule('BISTRO', coffee, userId, 'contains');
    const fields = { pattern: 'BAKERY', matchType: 'contains', ruleKind: 'category', categoryId: String(groceries), renameTo: '' };
    for (const sent of [fields, { ...fields, fromRuleId: String(other) }]) {
      expect((await saveRuleAction({}, formData(sent))).error).toBe('You already have a rule for that text. Edit that one instead.');
    }
    expect(listRules().map((rule) => [rule.pattern, rule.categoryId])).toEqual(
      expect.arrayContaining([
        ['BAKERY', coffee],
        ['BISTRO', coffee],
      ]),
    );
  });
});

describe('saving a rule with "also apply it to past transactions"', () => {
  it('files what is still open and leaves what a person filed', async () => {
    const { db, add } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const groceries = categoryIdByName(db, 'Groceries');
    const open = add('CORNER BISTRO 12');
    const mine = add('CORNER BISTRO 34');
    db.run(sql`update transactions set category_id = ${groceries}, categorization_source = 'manual' where id = ${mine}`);
    const fields = { pattern: 'CORNER BISTRO', matchType: 'contains', ruleKind: 'category', categoryId: String(coffee), renameTo: '' };
    const result = await saveRuleAction({}, formData({ ...fields, past: '1' }));
    expect(result.message).toBe('Rule saved. 1 transaction changed.');
    expect(read(open).category_id).toBe(coffee);
    expect(read(mine).category_id).toBe(groceries);
  });

  it('without the tick nothing past changes', async () => {
    const { db, add } = setup();
    const open = add('CORNER BISTRO 12');
    await saveRuleAction({}, formData({ pattern: 'CORNER BISTRO', matchType: 'contains', ruleKind: 'category', categoryId: String(categoryIdByName(db, 'Coffee')), renameTo: '' }));
    expect(read(open).category_id).toBeNull();
  });

  it('a rule that asks sends back what a rule or a guess filed, and nothing else', async () => {
    const { db, sqlite, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const [byRule, byGuess, byHand, split] = [add('E-TRANSFER ***KD4'), add('E-TRANSFER ***PW2'), add('E-TRANSFER ***PW2'), add('E-TRANSFER ***KD4')];
    const file = sqlite.prepare('update transactions set categorization_source = ?, category_id = ? where id = ?');
    file.run('rule', groceries, byRule);
    file.run('bayes', groceries, byGuess);
    file.run('manual', groceries, byHand);
    file.run('rule', groceries, split);
    const part = sqlite.prepare('insert into transaction_splits (txn_id, category_id, amount_cents, created_at) values (?, ?, ?, ?)');
    part.run(split, groceries, -600, nowIso());
    part.run(split, groceries, -400, nowIso());

    const fields = { pattern: 'E-TRANSFER', matchType: 'contains', ruleKind: 'always_ask', categoryId: '', renameTo: '' };
    expect((await saveRuleAction({}, formData(fields))).message).toBe('Rule saved.');
    const [rule] = listRules('always_ask');
    expect(await countRuleRowsAction(rule.id)).toEqual({ undoes: 0, sendsBack: 2 });
    const result = await saveRuleAction({}, formData({ ...fields, fromRuleId: String(rule.id), past: '1' }));
    expect(result.message).toBe('Rule saved. 2 transactions sent back to Review.');
    expect([byRule, byGuess, byHand, split].map((id) => read(id).category_id)).toEqual([null, null, groceries, groceries]);
    expect(await countRuleRowsAction(rule.id)).toEqual({ undoes: 0, sendsBack: 0 });
  });
});

describe('setRuleDisabledAction', () => {
  it('off and on again, and a name goes and comes back with it', async () => {
    const { add, userId } = setup();
    const id = add('MCDONALDS');
    const written = upsertRenameRule({ pattern: 'MCDONALDS', matchType: 'exact', renameTo: "McDonald's", userId, actorRole: 'admin' });
    if (!written.ok) throw new Error('unexpected refusal');
    const flip = (disabled: string) => setRuleDisabledAction({}, formData({ ruleId: String(written.ruleId), disabled }));

    expect((await flip('1')).message).toBe('Turned off. 1 transaction went back to the bank’s wording.');
    expect(read(id).display_description).toBeNull();
    expect((await flip('0')).message).toBe('Turned on. 1 transaction renamed.');
    expect(read(id).display_description).toBe("McDonald's");
  });

  it('what a category rule filed stays filed while it is off', async () => {
    const { db, add, userId } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const id = add('TIM HORTONS');
    const ruleId = categoryRule('TIM HORTONS', coffee, userId);
    rerunEngine();
    expect((await setRuleDisabledAction({}, formData({ ruleId: String(ruleId), disabled: '1' }))).message).toBe('Turned off.');
    expect(read(id).category_id).toBe(coffee);
  });

  it('says so when the rule is gone', async () => {
    setup();
    expect((await setRuleDisabledAction({}, formData({ ruleId: '999999', disabled: '1' }))).error).toMatch(/no longer exists/);
  });
});

describe('applying every rule to past transactions', () => {
  it('says how many would change, then changes those', async () => {
    const { db, add, userId } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const [jan, mar] = [add('TIM HORTONS', '2026-01-15'), add('TIM HORTONS', '2026-03-31')];
    categoryRule('TIM HORTONS', coffee, userId);
    expect(await previewRerunAllAction()).toEqual({ wouldChange: 2 });
    expect(await previewRerunAllAction('2026-03-01', null)).toEqual({ wouldChange: 1 });

    expect((await rerunAllAction({}, formData({ from: '2026-03-01', to: '2026-03-31' }))).message).toBe('1 transaction changed.');
    expect([jan, mar].map((id) => read(id).category_id)).toEqual([null, coffee]);
    await rerunAllAction({}, new FormData());
    expect((await rerunAllAction({}, new FormData())).message).toBe('Nothing needed changing.');
  });

  it('never touches what a person filed', async () => {
    const { db, add, userId } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const id = add('TIM HORTONS');
    db.run(sql`update transactions set category_id = ${groceries}, categorization_source = 'manual' where id = ${id}`);
    categoryRule('TIM HORTONS', categoryIdByName(db, 'Coffee'), userId);
    expect(await previewRerunAllAction()).toEqual({ wouldChange: 0 });
    await rerunAllAction({}, new FormData());
    expect(read(id).category_id).toBe(groceries);
  });

  it('refuses days the wrong way round, in the count and in the change', async () => {
    setup();
    expect((await previewRerunAllAction('2026-03-31', '2026-01-01')).error).toMatch(/Swap them/);
    expect((await rerunAllAction({}, formData({ from: '2026-03-31', to: '2026-01-01' }))).error).toMatch(/Swap them/);
    expect((await rerunAllAction({}, formData({ from: 'last tuesday', to: '' }))).error).toMatch(/date like/);
  });
});

/** Which rows are a rule's own is worked out from the rule, so it has to be there while they are cleared. */
describe('deleting a rule and undoing what it did', () => {
  it('counts the rows, clears them, then deletes the rule', async () => {
    const { db, add, userId } = setup();
    const ids = [add('TIM HORTONS', '2026-01-15'), add('TIM HORTONS', '2026-03-31')];
    const ruleId = categoryRule('TIM HORTONS', categoryIdByName(db, 'Coffee'), userId);
    rerunEngine();
    expect(await countRuleRowsAction(ruleId)).toEqual({ undoes: 2, sendsBack: 0 });

    const result = await deleteRuleAction({}, formData({ ruleId: String(ruleId), undo: '1' }));
    expect(result.message).toBe('Rule deleted. 2 transactions went back to Review.');
    for (const id of ids) expect(read(id)).toMatchObject({ category_id: null, categorization_source: 'none' });
    expect(listRules()).toEqual([]);
  });

  it('without the tick the rows keep their category', async () => {
    const { db, add, userId } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const id = add('TIM HORTONS');
    const ruleId = categoryRule('TIM HORTONS', coffee, userId);
    rerunEngine();
    expect((await deleteRuleAction({}, formData({ ruleId: String(ruleId) }))).message).toBe('Rule deleted.');
    expect(read(id).category_id).toBe(coffee);
  });

  it('clears what a rule filed before its category was archived', async () => {
    const { db, add, userId } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const id = add('TIM HORTONS');
    const ruleId = categoryRule('TIM HORTONS', coffee, userId);
    rerunEngine();
    archiveCategory(coffee, true);
    expect((await deleteRuleAction({}, formData({ ruleId: String(ruleId), undo: '1' }))).message).toMatch(/1 transaction went back to Review/);
    expect(read(id).category_id).toBeNull();
  });

  it('a transfer rule gives its rows back as spending', async () => {
    const { add, userId } = setup();
    const id = add('MOVE TO OTHER BANK');
    const written = upsertRuleFromCorrection({ pattern: 'MOVE TO', matchType: 'contains', ruleKind: 'transfer', categoryId: null, createdBy: userId, actorRole: 'admin' });
    if (!written.ok) throw new Error('unexpected refusal');
    rerunEngine();
    expect(read(id).is_transfer).toBe(1);
    expect((await deleteRuleAction({}, formData({ ruleId: String(written.ruleId), undo: '1' }))).message).toBe('Rule deleted. 1 transaction no longer counts as a transfer.');
    expect(read(id).is_transfer).toBe(0);
  });

  it('refuses to undo a rule that stops a transfer, which would hide money from every report', async () => {
    const { add, userId } = setup();
    const id = add('PAYMENT - THANK YOU');
    rerunEngine();
    const written = upsertRuleFromCorrection({ pattern: 'PAYMENT - THANK YOU', matchType: 'exact', ruleKind: 'not_transfer', categoryId: null, createdBy: userId, actorRole: 'admin' });
    if (!written.ok) throw new Error('unexpected refusal');
    expect(await countRuleRowsAction(written.ruleId)).toEqual({ undoes: 0, sendsBack: 0 });
    expect((await deleteRuleAction({}, formData({ ruleId: String(written.ruleId), undo: '1' }))).error).toMatch(/can only be deleted/);
    expect(listRules()).toHaveLength(1);
    expect(read(id).is_transfer).toBe(1);
  });

  it('refuses to undo a person rule, because nothing says who it was before', async () => {
    const { userId } = setup();
    const written = upsertRuleFromCorrection({ pattern: 'PHONEMART', matchType: 'exact', ruleKind: 'attribution', categoryId: null, attributedUserId: userId, createdBy: userId, actorRole: 'admin' });
    if (!written.ok) throw new Error('unexpected refusal');
    expect((await deleteRuleAction({}, formData({ ruleId: String(written.ruleId), undo: '1' }))).error).toMatch(/can only be deleted/);
    expect(listRules()).toHaveLength(1);
  });

  it('counts nothing for a rule that is gone, and for a rule that asks but is off', async () => {
    const { db, sqlite, add, userId } = setup();
    expect(await countRuleRowsAction(999999)).toEqual({ undoes: 0, sendsBack: 0 });
    sqlite.prepare('update transactions set categorization_source = ?, category_id = ? where id = ?').run('rule', categoryIdByName(db, 'Groceries'), add('E-TRANSFER ***KD4'));
    const ask = setAlwaysAskRule({ pattern: 'E-TRANSFER', matchType: 'contains', userId, actorRole: 'admin' });
    if (!ask.ok) throw new Error('unexpected refusal');
    setRuleDisabledFlag(ask.ruleId, true);
    expect((await countRuleRowsAction(ask.ruleId)).sendsBack).toBe(0);
  });
});

describe('a store’s Next time, set from its row', () => {
  const set = (fields: Record<string, string>) => setStoreNextTimeAction({}, formData(fields));

  it('files from now on, and Undo asks again', async () => {
    const { db } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const asked = await set({ merchant: 'CORNER BISTRO', nextTime: 'ask' });
    expect(asked.message).toBe('CORNER BISTRO asks from now on.');
    const filed = await set({ merchant: 'CORNER BISTRO', nextTime: String(groceries) });
    expect(filed.message).toBe('CORNER BISTRO files as Groceries from now on.');
    expect(listRules()).toMatchObject([{ pattern: 'CORNER BISTRO', ruleKind: 'category', categoryId: groceries }]);

    expect(await undoStoreAction({}, formData({ undo: filed.undo! }))).toEqual({ message: 'Undone.' });
    expect(listRules()).toMatchObject([{ pattern: 'CORNER BISTRO', ruleKind: 'always_ask' }]);
    expect((await undoStoreAction({}, formData({ undo: filed.undo! }))).error).toBeTruthy();
  });

  it('with the tick it files what is still open, and one Undo takes both back', async () => {
    const { db, add } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const id = add('CORNER BISTRO');
    const result = await set({ merchant: 'CORNER BISTRO', nextTime: String(groceries), past: '1' });
    expect(result.message).toBe('CORNER BISTRO files as Groceries from now on. 1 transaction filed.');
    expect(read(id).category_id).toBe(groceries);
    expect(await undoStoreAction({}, formData({ undo: result.undo! }))).toEqual({ message: 'Undone.' });
    expect(read(id)).toMatchObject({ category_id: null, categorization_source: 'none' });
    expect(listRules()).toEqual([]);
  });

  it('with the tick, a store that asks sends back what was filed for the person', async () => {
    const { db, add, userId } = setup();
    const groceries = categoryIdByName(db, 'Groceries');
    const id = add('CORNER BISTRO');
    categoryRule('CORNER BISTRO', groceries, userId);
    rerunEngine();
    const result = await set({ merchant: 'CORNER BISTRO', nextTime: 'ask', past: '1' });
    expect(result.message).toBe('CORNER BISTRO asks from now on. 1 transaction sent back to Review.');
    expect(read(id).category_id).toBeNull();
    expect(await undoStoreAction({}, formData({ undo: result.undo! }))).toEqual({ message: 'Undone.' });
    expect(read(id)).toMatchObject({ category_id: groceries, categorization_source: 'rule' });
    expect(listRules()).toMatchObject([{ ruleKind: 'category', categoryId: groceries }]);
  });

  it('refuses an archived category, a missing choice and a person who is not an admin', async () => {
    const { db } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    archiveCategory(coffee, true);
    expect((await set({ merchant: 'CORNER BISTRO', nextTime: String(coffee) })).error).toMatch(/archived/);
    expect((await set({ merchant: 'CORNER BISTRO' })).error).toBe('Pick a category, or Ask me.');
    expect(listRules()).toEqual([]);
    vi.mocked(requireAdmin).mockRejectedValueOnce(new Error('not admin'));
    await expect(set({ merchant: 'CORNER BISTRO', nextTime: 'ask' })).rejects.toThrow(/not admin/);
  });
});

it('every action here is for an admin', async () => {
  setup();
  const calls = [
    () => saveRuleAction({}, new FormData()),
    () => deleteRuleAction({}, new FormData()),
    () => setRuleDisabledAction({}, new FormData()),
    () => countRuleRowsAction(1),
    () => previewRerunAllAction(),
    () => rerunAllAction({}, new FormData()),
    () => undoStoreAction({}, new FormData()),
  ];
  for (const call of calls) {
    vi.mocked(requireAdmin).mockRejectedValueOnce(new Error('not admin'));
    await expect(call()).rejects.toThrow(/not admin/);
  }
});

/**
 * v1.31.0 review finding R-13 (P3), save half. `categoryId` arrived as `z.string()` and went
 * straight into `Number(...)`: no existence check and no archived check. A nonexistent id reached
 * a column with `foreign_keys = ON` behind it, so SQLite raised a constraint error, nothing caught
 * it, and a form submission answered 500. An archived id was accepted outright, and a rule filing
 * money into a retired category files it where no spend report shows it.
 */
describe('v1.31.0 R-13: saveRuleAction validates the category it is handed', () => {
  it('refuses an id no category has, in words, and writes nothing', async () => {
    const { db } = setup();
    const highest = Math.max(...listCategories({ includeArchived: true }).map((row) => row.id));
    const result = await saveRuleAction(
      {},
      formData({ pattern: 'GHOST CAFE', matchType: 'exact', ruleKind: 'category', categoryId: String(highest + 500), renameTo: '' }),
    );
    expect(result.error).toMatch(/no longer exists/);
    expect(listRules().some((rule) => rule.pattern === 'GHOST CAFE')).toBe(false);
    expect(db).toBeDefined();
  });

  it('refuses a non-numeric id rather than writing NaN into the column', async () => {
    setup();
    const result = await saveRuleAction(
      {},
      formData({ pattern: 'GHOST CAFE', matchType: 'exact', ruleKind: 'category', categoryId: 'abc', renameTo: '' }),
    );
    expect(result.error).toBe('Invalid rule.');
    expect(listRules()).toEqual([]);
  });

  it('refuses an ARCHIVED category and names it', async () => {
    const { db } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    archiveCategory(coffee, true);

    const result = await saveRuleAction(
      {},
      formData({ pattern: 'TIM HORTONS', matchType: 'exact', ruleKind: 'category', categoryId: String(coffee), renameTo: '' }),
    );
    expect(result.error).toMatch(/"Coffee" is archived/);
    expect(result.error).toMatch(/Pick a live category/);
    expect(listRules()).toEqual([]);
  });

  /** v1.57.2: the editor shows a held archived category as a DISABLED option, which posts nothing. */
  it('an unchanged edit of a rule on an archived category is refused with the archived sentence, and writes nothing', async () => {
    const { db, userId } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const upserted = upsertRuleFromCorrection({ pattern: 'TIM HORTONS', matchType: 'exact', ruleKind: 'category', categoryId: coffee, createdBy: userId, actorRole: 'admin' });
    if (!upserted.ok) throw new Error('unexpected refusal');
    archiveCategory(coffee, true);

    const result = await saveRuleAction(
      {},
      formData({ pattern: 'TIM HORTONS', matchType: 'exact', ruleKind: 'category', renameTo: '', fromRuleId: String(upserted.ruleId) }),
    );
    expect(result.error).toMatch(/"Coffee" is archived/);
    expect(result.error).toMatch(/Pick a live category/);
    expect(listRules()).toHaveLength(1);
    expect(listRules()[0].categoryId).toBe(coffee);
  });

  it('saves a live category over an archived one on edit', async () => {
    const { db, userId } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    const groceries = categoryIdByName(db, 'Groceries');
    const upserted = upsertRuleFromCorrection({ pattern: 'TIM HORTONS', matchType: 'exact', ruleKind: 'category', categoryId: coffee, createdBy: userId, actorRole: 'admin' });
    if (!upserted.ok) throw new Error('unexpected refusal');
    archiveCategory(coffee, true);

    const result = await saveRuleAction(
      {},
      formData({ pattern: 'TIM HORTONS', matchType: 'exact', ruleKind: 'category', categoryId: String(groceries), renameTo: '', fromRuleId: String(upserted.ruleId) }),
    );
    expect(result.message).toBe('Rule saved.');
    expect(listRules()).toHaveLength(1);
    expect(listRules()[0].categoryId).toBe(groceries);
  });

  it('still accepts a live category, and still accepts "(none)" for a kind that has none', async () => {
    const { db } = setup();
    const coffee = categoryIdByName(db, 'Coffee');
    expect(
      (
        await saveRuleAction(
          {},
          formData({ pattern: 'TIM HORTONS', matchType: 'exact', ruleKind: 'category', categoryId: String(coffee), renameTo: '' }),
        )
      ).message,
    ).toBe('Rule saved.');
    expect(
      (
        await saveRuleAction(
          {},
          formData({ pattern: 'E-TRANSFER', matchType: 'contains', ruleKind: 'transfer', categoryId: '', renameTo: '' }),
        )
      ).message,
    ).toBe('Rule saved.');
    expect(listRules().map((rule) => rule.pattern).sort()).toEqual(['E-TRANSFER', 'TIM HORTONS']);
  });

  it('still gives the R-02 sentence for a category rule with no category, not this one', async () => {
    setup();
    const result = await saveRuleAction(
      {},
      formData({ pattern: 'TIM HORTONS', matchType: 'exact', ruleKind: 'category', categoryId: '', renameTo: '' }),
    );
    expect(result.error).toBe(CATEGORY_RULE_NEEDS_CATEGORY_ERROR);
  });
});
