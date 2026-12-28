import { afterEach, describe, expect, it, vi } from 'vitest';
import { household, type Household } from '../../helpers/ledger';
import { train } from '@/lib/categorize/bayes';
import { buildContext, categorizeTransaction, clearCategory, confirmCategory, runEngine, setTransferFlag } from '@/lib/categorize/engine';
import { tokenize } from '@/lib/categorize/normalize';
import { fileReview, reviewStores } from '@/lib/review';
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
  it("transfer, the store's rule, a broad Always ask, the stores that sell everything, broader rules, the guess", () => {
    const { rule, category } = start();
    const [groceries, shopping, restaurants] = [category('Groceries'), category('Shopping'), category('Restaurants')];
    for (let i = 0; i < 6; i += 1) train(tokenize('COSTCO WHOLESALE'), shopping);
    for (let i = 0; i < 6; i += 1) train(tokenize('CORNER BISTRO'), restaurants);
    // The guess.
    expect(outcome('BISTRO CORNER')).toMatchObject({ source: 'bayes', categoryId: restaurants });
    // A store that sells everything gets no guess, and no broader rule files it either.
    rule('WHOLESALE', 'contains', 'category', { categoryId: groceries });
    expect(outcome('LAKE WHOLESALE')).toMatchObject({ source: 'rule', categoryId: groceries });
    expect(outcome('COSTCO WHOLESALE')).toMatchObject({ source: 'none', categoryId: null, isTransfer: false });
    // A broad Always ask comes before a broader rule.
    rule('LAKE', 'contains', 'always_ask');
    expect(outcome('LAKE WHOLESALE')).toMatchObject({ source: 'none', categoryId: null });
    // The store's own rule comes before both.
    rule('LAKE WHOLESALE', 'exact', 'category', { categoryId: shopping });
    rule('COSTCO WHOLESALE', 'exact', 'category', { categoryId: groceries });
    expect(outcome('LAKE WHOLESALE')).toMatchObject({ source: 'rule', categoryId: shopping });
    expect(outcome('COSTCO WHOLESALE')).toMatchObject({ source: 'rule', categoryId: groceries });
    // A transfer comes before everything.
    rule('LAKE WHOLESALE', 'exact', 'transfer');
    expect(outcome('LAKE WHOLESALE')).toMatchObject({ isTransfer: true, categoryId: null });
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
