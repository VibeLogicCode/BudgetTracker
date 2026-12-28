import { afterEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { rememberedRules, type RememberedRules } from '@/app/(app)/settings/merchant-rules/lines';
import { takesAmounts, takesWholeWord } from '@/app/(app)/settings/merchant-rules/words';
import { listUsers } from '@/lib/auth/users';
import { archiveCategory, listCategories } from '@/lib/categories';
import { rerunEngine, upsertRenameRule } from '@/lib/categorize/engine';
import { setNextTime, switchToAsk } from '@/lib/categorize/next-time';
import {
  AMOUNT_BOUND_KINDS,
  setRuleDisabledFlag,
  upsertRuleFromCorrection,
  WORD_MATCH_KINDS,
  type MatchType,
  type RuleKind,
} from '@/lib/categorize/rules';
import { buildContext } from '@/lib/categorize/engine';
import { categoryIdByName, createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';

const NOW = new Date('2026-03-15T12:00:00.000Z');

let current: TestDb | null = null;
afterEach(() => {
  current?.cleanup();
  current = null;
});

function household() {
  current = createSeededTestDb();
  const { db } = current;
  const alex = insertTestUser(db, { name: 'Alex', username: 'alex' });
  const account = insertTestAccount(db);
  const viewer = { id: alex, name: 'Alex', username: 'alex', role: 'admin' as const, visibility: 'household' as const };
  return {
    db,
    alex,
    category: (name: string) => categoryIdByName(db, name),
    buy: (merchant: string, times = 1) => {
      for (let i = 0; i < times; i += 1) {
        db.run(sql`insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, categorization_source, created_by, created_at, updated_at)
          values (${account}, '2026-03-02', ${merchant}, ${merchant}, -1000, 'none', ${alex}, ${NOW.toISOString()}, ${NOW.toISOString()})`);
      }
    },
    nextTime: (merchant: string, next: 'ask' | number) => {
      const result = setNextTime({ viewer, normalizedMerchant: merchant, nextTime: next === 'ask' ? { mode: 'ask' } : { mode: 'file', categoryId: next }, at: NOW });
      if (!result.ok) throw new Error(result.error);
    },
    rule: (pattern: string, matchType: MatchType, ruleKind: RuleKind, extra: Partial<Parameters<typeof upsertRuleFromCorrection>[0]> = {}) => {
      const written = upsertRuleFromCorrection({ pattern, matchType, ruleKind, categoryId: null, createdBy: alex, actorRole: 'admin', ...extra });
      if (!written.ok) throw new Error('unexpected refusal');
      return written.ruleId;
    },
  };
}

const read = (): RememberedRules => rememberedRules({ categories: listCategories({ includeArchived: true }), people: listUsers() });
const stores = (lines: RememberedRules['ask']) => lines.map((line) => [line.name, line.nextTime, line.detail]);

describe('Remembered rules: stores', () => {
  it('puts a store that asks apart from one that files, by name', () => {
    const home = household();
    const groceries = home.category('Groceries');
    home.nextTime('NORTH MARKET', 'ask');
    home.nextTime('CORNER BISTRO', 'ask');
    home.nextTime('GREEN GROCER', groceries);
    home.buy('GREEN GROCER', 2);
    rerunEngine();
    expect(stores(read().ask)).toEqual([
      ['CORNER BISTRO', 'ask', null],
      ['NORTH MARKET', 'ask', null],
    ]);
    expect(stores(read().file)).toEqual([['GREEN GROCER', String(groceries), '2 transactions']]);
  });

  it('lists a store that asks by itself once the household has bought there, until somebody decides', () => {
    const home = household();
    expect(read().ask).toEqual([]);
    home.buy('GIANT TIGER', 3);
    expect(read().ask).toMatchObject([
      { name: 'GIANT TIGER', merchant: 'GIANT TIGER', nextTime: 'ask', detail: 'Asks unless you say otherwise, 3 transactions', rule: null, mixed: true },
    ]);
    home.nextTime('GIANT TIGER', home.category('Groceries'));
    expect(read().ask).toEqual([]);
    expect(read().file).toMatchObject([{ name: 'GIANT TIGER', mixed: true }]);
  });

  it('a broader rule of the household’s settles a store on the list too', () => {
    const home = household();
    home.buy('GIANT TIGER 12');
    home.rule('GIANT TIGER', 'contains', 'category', { categoryId: home.category('Groceries') });
    expect(read().ask).toEqual([]);
  });

  it('shows every spelling as the one store it is renamed to', () => {
    const home = household();
    const written = upsertRenameRule({ pattern: 'GTIGER', matchType: 'contains', renameTo: 'Giant Tiger', userId: home.alex, actorRole: 'admin' });
    if (!written.ok) throw new Error('unexpected refusal');
    home.buy('GTIGER 12');
    home.buy('GTIGER 34');
    expect(read().ask).toMatchObject([{ name: 'Giant Tiger', detail: 'Asks unless you say otherwise, 2 transactions' }]);
  });

  it('says why a rule is not in use, and offers no Next time on it', () => {
    const home = household();
    const groceries = home.category('Groceries');
    const off = home.rule('GREEN GROCER', 'exact', 'category', { categoryId: groceries });
    setRuleDisabledFlag(off, true);
    home.rule('NORTH MARKET', 'exact', 'category', { categoryId: groceries });
    home.rule('NORTH MARKET', 'exact', 'always_ask');
    expect(stores(read().file)).toEqual([
      ['GREEN GROCER', null, 'Turned off, files as Groceries'],
      ['NORTH MARKET', null, 'Files as Groceries, not used because this store asks'],
    ]);
    expect(stores(read().ask)).toEqual([['NORTH MARKET', 'ask', null]]);
  });

  it('says that an archived category files nothing', () => {
    const home = household();
    const coffee = home.category('Coffee');
    home.nextTime('CORNER BISTRO', coffee);
    archiveCategory(coffee, true);
    expect(stores(read().file)).toEqual([['CORNER BISTRO', String(coffee), 'Coffee is archived, so this files nothing']]);
  });

  it('says where a store filed before the app made it ask', () => {
    const home = household();
    const groceries = home.category('Groceries');
    home.nextTime('GREEN GROCER', groceries);
    switchToAsk({ key: 'GREEN GROCER', fromCategoryId: groceries, at: NOW }, buildContext());
    expect(stores(read().ask)).toEqual([['GREEN GROCER', 'ask', 'Filed as Groceries before']]);
  });

  it('names the spelling a rule is about when it is not the whole store', () => {
    const home = household();
    const written = upsertRenameRule({ pattern: 'BISTRO', matchType: 'contains', renameTo: 'Bistro', userId: home.alex, actorRole: 'admin' });
    if (!written.ok) throw new Error('unexpected refusal');
    // Written after the rename: one that was there before it goes to the store with it.
    home.rule('BISTRO 0012', 'exact', 'category', { categoryId: home.category('Coffee') });
    expect(read().file).toMatchObject([{ name: 'Bistro', merchant: 'BISTRO 0012', detail: 'Only for “BISTRO 0012”' }]);
  });
});

describe('Remembered rules: every other rule', () => {
  it('sorts each kind into its group, in plain words', () => {
    const home = household();
    const groceries = home.category('Groceries');
    const riley = insertTestUser(home.db, { name: 'Riley', username: 'riley' });
    home.rule('MARKET', 'word', 'category', { categoryId: groceries });
    home.rule('E-TFR', 'contains', 'always_ask');
    home.rule('INSUREMART', 'exact', 'category', { categoryId: groceries, amountMinCents: 12500, amountMaxCents: 15500 });
    home.rule('INSUREMART', 'exact', 'category', { categoryId: groceries, amountMinCents: 20000 });
    home.rule('INSUREMART', 'exact', 'category', { categoryId: groceries, amountMaxCents: 5000 });
    home.rule('GYM ONE', 'exact', 'attribution', { attributedUserId: riley });
    home.rule('GYM TWO', 'exact', 'attribution', { attributedUserId: null });
    home.rule('MCDONALDS', 'contains', 'rename', { renameTo: "McDonald's" });
    home.rule('MOVE TO', 'contains', 'transfer');
    home.rule('THANK YOU CAFE', 'exact', 'not_transfer');
    home.rule('STREAMBOX', 'exact', 'recurring');
    home.rule('TOY SHOP', 'exact', 'not_recurring');
    const { ask, file, preset, more } = read();
    expect([ask, file, preset]).toEqual([[], [], []]);
    const words = Object.fromEntries(Object.entries(more).map(([group, lines]) => [group, lines.map((line) => `${line.title}: ${line.detail}`)]));
    expect(words).toEqual({
      text: ['Names with “E-TFR” in them: Asks every time', 'Names with the word “MARKET”: Files as Groceries'],
      amount: [
        'INSUREMART: Files as Groceries, $125.00 – $155.00',
        'INSUREMART: Files as Groceries, $200.00 or more',
        'INSUREMART: Files as Groceries, up to $50.00',
      ],
      person: ['GYM ONE: For Riley', 'GYM TWO: Shared'],
      name: ["Names with “MCDONALDS” in them: Shown as McDonald's"],
      transfer: ['Names with “MOVE TO” in them: A transfer, not spending', 'THANK YOU CAFE: Spending, not between our accounts'],
      bill: ['STREAMBOX: A bill', 'TOY SHOP: Not a bill'],
    });
  });

  it('keeps every rule a pack put here with the preset rules, a store’s included', () => {
    const home = household();
    home.rule('GREEN GROCER', 'exact', 'category', { categoryId: home.category('Groceries'), pack: { source: 'canadian-merchants', version: 1, installedAt: NOW.toISOString() } });
    const { file, preset } = read();
    expect(file).toEqual([]);
    expect(preset).toMatchObject([{ title: 'GREEN GROCER', detail: 'Files as Groceries', rule: { preset: true, off: false } }]);
  });

  it('says first that a rule is turned off', () => {
    const home = household();
    setRuleDisabledFlag(home.rule('MARKET', 'word', 'category', { categoryId: home.category('Groceries') }), true);
    expect(read().more.text).toMatchObject([{ detail: 'Turned off, files as Groceries', rule: { off: true } }]);
  });
});

/** The form cannot import rules.ts, which reaches the database, so it repeats two of its lists. */
it('the form offers a whole word and an amount to exactly the kinds that take them', () => {
  const kinds: RuleKind[] = ['category', 'transfer', 'rename', 'not_transfer', 'attribution', 'recurring', 'not_recurring', 'always_ask'];
  expect(kinds.filter(takesWholeWord)).toEqual(kinds.filter((kind) => WORD_MATCH_KINDS.includes(kind)));
  expect(kinds.filter(takesAmounts)).toEqual(kinds.filter((kind) => AMOUNT_BOUND_KINDS.includes(kind)));
});
