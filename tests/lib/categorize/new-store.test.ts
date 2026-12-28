import { afterEach, describe, expect, it, vi } from 'vitest';
import { household, type Household } from '../../helpers/ledger';
import { archiveCategory } from '@/lib/categories';
import { train } from '@/lib/categorize/bayes';
import { buildContext, categorizeTransaction, clearCategory, confirmCategory, runEngine, setTransferFlag } from '@/lib/categorize/engine';
import { storeMemory } from '@/lib/categorize/next-time';
import { tokenize } from '@/lib/categorize/normalize';
import { setRuleDisabledFlag } from '@/lib/categorize/rules';
import { purchaseAsks } from '@/lib/categorize/stores';
import { fileReview, reviewStores } from '@/lib/review';
import { importRulesPack } from '@/lib/packs';
import { linkAccount, saveClaimedConnection } from '@/lib/simplefin/connection';
import { runSync } from '@/lib/simplefin/sync';

let h: Household | null = null;
afterEach(() => {
  h?.t.cleanup();
  h = null;
});
const start = () => (h = household());
const AT = new Date('2026-03-10T14:00:00.000Z');
const outcome = (normalizedMerchant: string, amountCents = -1250) => categorizeTransaction({ id: 0, normalizedMerchant, amountCents }, buildContext());

describe('a store nobody has seen is shown once', () => {
  it('waits with its category filled in on the first import, and files out of sight once accepted', () => {
    const { alex, rule, importRows, row, category } = start();
    const restaurants = category('Restaurants');
    rule('BISTRO', 'word', 'category', { categoryId: restaurants });

    const first = importRows(['CORNER BISTRO', 'CORNER BISTRO']);
    // Two purchases arriving together are one first sight.
    for (const id of first) expect(row(id)).toMatchObject({ categoryId: restaurants, source: 'rule', newStore: 1 });
    const review = reviewStores(alex);
    expect(review.waiting).toBe(2);
    expect(review.check).toEqual([expect.objectContaining({ key: 'CORNER BISTRO', why: 'new', categoryId: restaurants, matchedText: 'BISTRO' })]);

    expect(fileReview({ viewer: alex, items: [{ rowIds: first, categoryId: restaurants, nextTime: 'file' }], at: AT }).ok).toBe(true);
    const [next] = importRows(['CORNER BISTRO']);
    expect(row(next as number)).toMatchObject({ categoryId: restaurants, source: 'rule', newStore: 0 });
    expect(reviewStores(alex).waiting).toBe(0);
  });

  it('keeps showing a store whose purchases are all still waiting', () => {
    const { rule, importRows, row, category } = start();
    rule('BISTRO', 'word', 'category', { categoryId: category('Restaurants') });
    importRows(['CORNER BISTRO']);
    const [second] = importRows(['CORNER BISTRO']);
    expect(row(second as number).newStore).toBe(1);
  });

  it('accepted with nothing remembered, a store is still known: one filed purchase is enough', () => {
    const { alex, rule, importRows, row, memories, category } = start();
    const restaurants = category('Restaurants');
    rule('BISTRO', 'word', 'category', { categoryId: restaurants });
    const ids = importRows(['CORNER BISTRO']);
    fileReview({ viewer: alex, items: [{ rowIds: ids, categoryId: restaurants, nextTime: 'keep' }], at: AT });
    expect(memories()).toEqual([]);
    const [next] = importRows(['CORNER BISTRO']);
    expect(row(next as number)).toMatchObject({ source: 'rule', newStore: 0 });
  });

  it("a store with a person's exact rule is never new, whatever the bank spells", () => {
    const { rule, importRows, row, category } = start();
    rule('CORNER', 'contains', 'rename', { renameTo: 'Corner Bistro' });
    rule('CORNER BISTRO', 'exact', 'category', { categoryId: category('Restaurants') });
    const [id] = importRows(['CORNER BISTRO 0042']);
    expect(row(id as number)).toMatchObject({ categoryId: category('Restaurants'), newStore: 0 });
  });

  it("a preset pack's exact rule still shows the store once", () => {
    const { t, rule, importRows, row, category } = start();
    const id = rule('IRVING', 'exact', 'category', { categoryId: category('General'), by: null });
    t.sqlite.prepare("update merchant_rules set pack_source = 'canadian-merchants', pack_version = 1 where id = ?").run(id);
    expect(row(importRows(['IRVING'])[0] as number)).toMatchObject({ categoryId: category('General'), newStore: 1 });
  });

  it('a transfer is never new, and neither is a purchase with no name', () => {
    const { rule, importRows, row, category } = start();
    rule('A', 'contains', 'category', { categoryId: category('General') });
    const [transfer] = importRows(['PAYMENT - THANK YOU']);
    expect(row(transfer as number)).toMatchObject({ isTransfer: 1, newStore: 0 });
    const [nameless] = importRows(['']);
    expect(row(nameless as number)).toMatchObject({ categoryId: null, newStore: 0 });
  });

  it('a store already in the ledger before this release stays out of sight', () => {
    const { add, rule, importRows, row, category } = start();
    const restaurants = category('Restaurants');
    rule('BISTRO', 'word', 'category', { categoryId: restaurants });
    add('CORNER BISTRO', -900, { categoryId: restaurants, source: 'rule' });
    expect(row(importRows(['CORNER BISTRO'])[0] as number).newStore).toBe(0);
  });

  it('a purchase only ever marked as a transfer does not make a store known', () => {
    const { add, rule, importRows, row, category } = start();
    rule('BISTRO', 'word', 'category', { categoryId: category('Restaurants') });
    add('CORNER BISTRO', -900, { isTransfer: true });
    expect(row(importRows(['CORNER BISTRO'])[0] as number).newStore).toBe(1);
  });

  it('leaves Review on a category, a transfer or a cleared category, and a later run does not bring it back', () => {
    const { alex, rule, importRows, row, category } = start();
    const restaurants = category('Restaurants');
    rule('BISTRO', 'word', 'category', { categoryId: restaurants });
    const [picked, moved, cleared] = importRows(['CORNER BISTRO', 'NORTH BISTRO', 'SOUTH BISTRO']) as [number, number, number];
    confirmCategory({ transactionId: picked, categoryId: restaurants, userId: alex.id, createRule: false, actorRole: 'admin', at: AT });
    setTransferFlag({ transactionId: moved, isTransfer: true, userId: alex.id, actorRole: 'admin', learnRule: false, at: AT });
    clearCategory({ transactionId: cleared, userId: alex.id, deleteRule: false, at: AT });
    expect([picked, moved, cleared].map((id) => row(id).newStore)).toEqual([0, 0, 0]);
    runEngine([picked, moved]);
    expect([picked, moved].map((id) => row(id).newStore)).toEqual([0, 0]);
  });

  it('bank sync shows a new store the way an import does', async () => {
    const { t, alex, account, rule, category } = start();
    rule('BISTRO', 'word', 'category', { categoryId: category('Restaurants') });
    const now = new Date('2026-08-15T12:00:00.000Z');
    saveClaimedConnection('https://abc123:s3cr3t@bridge.example/simplefin', now);
    linkAccount({ simplefinAccountId: 'remote-1', accountId: account, currency: 'CAD' });
    const sync = (id: string, day: string, at: Date) =>
      runSync({
        userId: alex.id,
        now: at,
        fetcher: vi.fn(async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              accounts: [
                {
                  id: 'remote-1',
                  name: 'Bridge Chequing',
                  currency: 'CAD',
                  balance: '10.00',
                  'balance-date': 1755216000,
                  transactions: [{ id, posted: Date.parse(day) / 1000, amount: '-12.34', description: 'CORNER BISTRO', pending: false }],
                },
              ],
              errlist: [],
            }),
        })),
      });
    await sync('a', '2026-08-10T15:00:00Z', now);
    expect(t.sqlite.prepare('select new_store as n from transactions').all()).toEqual([{ n: 1 }]);
    const { check } = reviewStores(alex);
    fileReview({ viewer: alex, items: [{ rowIds: (check[0]?.rows ?? []).map((one) => one.id), categoryId: category('Restaurants'), nextTime: 'file' }], at: now });
    await sync('b', '2026-08-15T15:00:00Z', new Date('2026-08-16T12:00:00.000Z'));
    expect(t.sqlite.prepare('select new_store as n, categorization_source as source from transactions order by id').all()).toEqual([
      { n: 0, source: 'manual' },
      { n: 0, source: 'rule' },
    ]);
  });
});

describe('who files a purchase, in order', () => {
  /** What the engine does, and the two other places that say it: they may never disagree. */
  const answers = (text: string) => {
    const { categoryId, isTransfer } = outcome(text);
    const asks = purchaseAsks(text, -1250, buildContext());
    const nextTime = storeMemory([text]).get(text)?.nextTime;
    return { files: categoryId, isTransfer, asks, nextTime };
  };

  it('a store that sells everything, from the last step to the first', () => {
    const { rule, category } = start();
    const [groceries, shopping, general, gifts] = ['Groceries', 'Shopping', 'General', 'Gifts'].map((name) => category(name)) as [number, number, number, number];
    const files = (categoryId: number) => ({ files: categoryId, isTransfer: false, asks: false, nextTime: { mode: 'file', categoryId } });
    const asks = { files: null, isTransfer: false, asks: true, nextTime: { mode: 'ask' } };
    for (let i = 0; i < 6; i += 1) train(tokenize('AMAZON.CA'), gifts);
    expect(answers('AMAZON.CA')).toEqual(asks);
    // A pack's broad rule never settles it.
    rule('AMAZON', 'contains', 'category', { categoryId: groceries, pack: true });
    expect(answers('AMAZON.CA')).toEqual(asks);
    // The same words from a person do.
    rule('AMAZON', 'contains', 'category', { categoryId: shopping });
    expect(answers('AMAZON.CA')).toEqual(files(shopping));
    // Always ask over more than one text comes before any broader category rule.
    rule('AMAZ', 'contains', 'always_ask');
    expect(answers('AMAZON.CA')).toEqual(asks);
    // The store's own rule comes before that.
    rule('AMAZON.CA', 'exact', 'category', { categoryId: general });
    expect(answers('AMAZON.CA')).toEqual(files(general));
    // "Ask me" on the store beats every rule that files it.
    rule('AMAZON.CA', 'exact', 'always_ask');
    expect(answers('AMAZON.CA')).toEqual(asks);
    // A transfer comes before everything.
    rule('AMAZON.CA', 'exact', 'transfer');
    expect(outcome('AMAZON.CA')).toMatchObject({ isTransfer: true, categoryId: null });
  });

  it('any other store: the guess, a pack, the household, whichever text is longer', () => {
    const { rule, category } = start();
    const [restaurants, coffee, groceries] = ['Restaurants', 'Coffee', 'Groceries'].map((name) => category(name)) as [number, number, number];
    const unset = { mode: 'unset' };
    for (let i = 0; i < 6; i += 1) {
      train(tokenize('CORNER BISTRO'), restaurants);
      train(tokenize('GREENLEAF GROCERY'), groceries);
    }
    expect(outcome('CORNER BISTRO')).toMatchObject({ source: 'bayes', categoryId: restaurants });
    expect(answers('CORNER BISTRO')).toMatchObject({ asks: false, nextTime: unset });
    // A pack files it, exact text or not, and nobody in the house has said anything yet.
    rule('CORNER BIST', 'contains', 'category', { categoryId: groceries, pack: true });
    expect(answers('CORNER BISTRO')).toEqual({ files: groceries, isTransfer: false, asks: false, nextTime: unset });
    rule('CORNER BISTRO', 'exact', 'category', { categoryId: groceries, pack: true });
    expect(answers('CORNER BISTRO')).toEqual({ files: groceries, isTransfer: false, asks: false, nextTime: unset });
    // The household's shorter rule still comes first.
    rule('BIST', 'contains', 'category', { categoryId: coffee });
    expect(answers('CORNER BISTRO')).toEqual({ files: coffee, isTransfer: false, asks: false, nextTime: { mode: 'file', categoryId: coffee } });
  });

  it("a person's broad rule with an amount window settles only the purchases it holds", () => {
    const { rule, category } = start();
    rule('AMAZON', 'contains', 'category', { categoryId: category('Subscriptions'), min: 1000, max: 1200 });
    expect(outcome('AMAZON.CA', -1100)).toMatchObject({ source: 'rule', categoryId: category('Subscriptions') });
    expect(outcome('AMAZON.CA', -5000)).toMatchObject({ source: 'none', categoryId: null });
    expect(answers('AMAZON.CA')).toMatchObject({ asks: true, nextTime: { mode: 'ask' } });
  });

  it("a store whose own rule points at an archived category waits in Review with no category", () => {
    const { alex, rule, importRows, row, category } = start();
    const [groceries, shopping, gifts, general] = ['Groceries', 'Shopping', 'Gifts', 'General'].map((name) => category(name)) as [number, number, number, number];
    for (let i = 0; i < 6; i += 1) train(tokenize('OAKRIDGE BOOKS'), gifts);
    train(tokenize('CORNER BISTRO'), general);
    rule('OAKRIDGE', 'contains', 'rename', { renameTo: 'Oakridge' });
    rule('OAKRIDGE', 'exact', 'category', { categoryId: groceries });
    // Neither a pack, a person's broader rule nor the guess speaks for a store somebody settled.
    rule('OAKRIDGE', 'contains', 'category', { categoryId: gifts, pack: true });
    rule('BOOKS', 'word', 'category', { categoryId: shopping });
    expect(answers('OAKRIDGE BOOKS').files).toBe(groceries);
    archiveCategory(groceries, true);
    expect(answers('OAKRIDGE BOOKS')).toEqual({ files: null, isTransfer: false, asks: false, nextTime: { mode: 'unset' } });
    const [id] = importRows(['OAKRIDGE BOOKS']);
    expect(row(id as number)).toMatchObject({ categoryId: null, source: 'none', newStore: 0 });
    expect(reviewStores(alex).check).toEqual([expect.objectContaining({ key: 'OAKRIDGE', why: 'none', categoryId: null })]);
    // An amount somebody wrote a rule about is still that rule's.
    rule('BOOKS', 'word', 'category', { categoryId: shopping, min: 1000, max: 2000 });
    expect([outcome('OAKRIDGE BOOKS', -1250).categoryId, outcome('OAKRIDGE BOOKS', -9000).categoryId]).toEqual([shopping, null]);
    archiveCategory(groceries, false);
    expect(answers('OAKRIDGE BOOKS').nextTime).toEqual({ mode: 'file', categoryId: groceries });
  });

  it("a person's broad rule that is off or points at an archived category settles nothing", () => {
    const { rule, category } = start();
    const id = rule('AMAZON', 'contains', 'category', { categoryId: category('Shopping') });
    setRuleDisabledFlag(id, true);
    expect(answers('AMAZON.CA')).toMatchObject({ files: null, asks: true });
    setRuleDisabledFlag(id, false);
    expect(answers('AMAZON.CA')).toMatchObject({ files: category('Shopping'), asks: false });
    archiveCategory(category('Shopping'), true);
    expect(answers('AMAZON.CA')).toMatchObject({ files: null, asks: true });
  });

  it("a store nobody has seen, caught by the household's own broad rule, is still shown once as new", () => {
    const { alex, rule, importRows, row, category } = start();
    const shopping = category('Shopping');
    rule('AMAZON', 'contains', 'category', { categoryId: shopping });
    const ids = importRows(['AMAZON.CA', 'AMAZON.CA']);
    expect(ids.map((id) => row(id))).toEqual([
      expect.objectContaining({ categoryId: shopping, source: 'rule', newStore: 1 }),
      expect.objectContaining({ categoryId: shopping, source: 'rule', newStore: 1 }),
    ]);
    const { check, ask } = reviewStores(alex);
    expect(ask).toEqual([]);
    expect(check).toEqual([
      expect.objectContaining({
        why: 'new',
        categoryId: shopping,
        matchedText: 'AMAZON',
        memory: expect.objectContaining({ nextTime: { mode: 'file', categoryId: shopping } }),
      }),
    ]);
    fileReview({ viewer: alex, items: [{ rowIds: ids, categoryId: shopping, nextTime: 'keep' }], at: AT });
    expect(row(importRows(['AMAZON.CA'])[0] as number)).toMatchObject({ categoryId: shopping, source: 'rule', newStore: 0 });
  });

  it("an amount window stays an exception to the store's plain rule, broad or exact, and asking silences it", () => {
    const { rule, category } = start();
    const [general, shopping, groceries] = [category('General'), category('Shopping'), category('Groceries')];
    rule('MAPLE INSURANCE', 'exact', 'category', { categoryId: general });
    rule('MAPLE', 'contains', 'category', { categoryId: shopping, min: 12500, max: 15500 });
    expect(outcome('MAPLE INSURANCE', -14000).categoryId).toBe(shopping);
    expect(outcome('MAPLE INSURANCE', -9000).categoryId).toBe(general);
    rule('MAPLE INSURANCE', 'exact', 'category', { categoryId: groceries, min: 13900, max: 14100 });
    expect(outcome('MAPLE INSURANCE', -14000).categoryId).toBe(groceries);
    rule('MAPLE INSURANCE', 'exact', 'always_ask');
    expect(outcome('MAPLE INSURANCE', -14000)).toMatchObject({ categoryId: null, source: 'none' });
  });
});

describe('whose rule it is: contains AMAZON on a store that sells everything', () => {
  const filesUnder = () => outcome('AMAZON.CA').categoryId;
  const file = (category: string) => ({
    format: 'budget-tracker-rules',
    version: 1,
    exported_at: '2026-03-01T00:00:00.000Z',
    categories: [],
    rules: [{ pattern: 'AMAZON', match_type: 'contains', rule_kind: 'category', category, category_parent: null, rename_to: null }],
  });

  it("a person's, written in Settings, files", () => {
    const { rule, category } = start();
    rule('AMAZON', 'contains', 'category', { categoryId: category('Shopping') });
    expect(filesUnder()).toBe(category('Shopping'));
  });

  it("the preset pack's does not, on, or switched off and on again", () => {
    const { rule, category } = start();
    const id = rule('AMAZON', 'contains', 'category', { categoryId: category('Shopping'), pack: true });
    expect(filesUnder()).toBeNull();
    setRuleDisabledFlag(id, true);
    setRuleDisabledFlag(id, false);
    expect(filesUnder()).toBeNull();
  });

  it('one from an imported file does not', () => {
    const { category, rules } = start();
    importRulesPack(file('Shopping'));
    expect(rules()).toEqual([expect.objectContaining({ category_id: category('Shopping'), created_by: null, pack_source: null })]);
    expect(filesUnder()).toBeNull();
  });

  it('a pack rule somebody edited since is the household’s, whichever pack it came from', () => {
    const { rule, category } = start();
    rule('AMAZON', 'contains', 'category', { categoryId: category('Shopping'), pack: true });
    rule('AMAZON', 'contains', 'category', { categoryId: category('Groceries') });
    expect(filesUnder()).toBe(category('Groceries'));
    h?.t.cleanup();

    const again = start();
    importRulesPack(file('Shopping'));
    again.rule('AMAZON', 'contains', 'category', { categoryId: again.category('Groceries') });
    expect(filesUnder()).toBe(again.category('Groceries'));
  });

  it('a rule the pack dropped in an update is still nobody’s', () => {
    const { t, rule, category } = start();
    const id = rule('AMAZON', 'contains', 'category', { categoryId: category('Shopping'), pack: true });
    t.sqlite
      .prepare("update merchant_rules set pack_source = null, pack_version = null, installed_at = null, pack_origin_key = 'AMAZON|contains|category' where id = ?")
      .run(id);
    expect(filesUnder()).toBeNull();
  });
});
