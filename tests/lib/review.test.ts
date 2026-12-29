import { afterEach, describe, expect, it } from 'vitest';
import { household, type Household } from '../helpers/ledger';
import { SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { archiveCategory } from '@/lib/categories';
import { train } from '@/lib/categorize/bayes';
import { runEngine } from '@/lib/categorize/engine';
import { ARCHIVED_NEXT_TIME_ERROR, UNKNOWN_CATEGORY_ERROR } from '@/lib/categorize/next-time';
import { tokenize } from '@/lib/categorize/normalize';
import { ruleOwnedError } from '@/lib/categorize/rules';
import { recentChanges, undoBatch, undoChange } from '@/lib/changes';
import { fileReview, NOTHING_TO_FILE_ERROR, reviewStores, type FileItem } from '@/lib/review';
import { setTransactionSplits, UNKNOWN_SPLIT_PERSON_ERROR } from '@/lib/splits';

let h: Household | null = null;
afterEach(() => {
  h?.t.cleanup();
  h = null;
});
const start = () => (h = household());
const AT = new Date('2026-03-10T14:00:00.000Z');
const SOON = new Date('2026-03-10T14:05:00.000Z');

function loanLink(house: Household, txnId: number): void {
  const { sqlite } = house.t;
  const type = sqlite
    .prepare("insert into warranty_item_types (name, is_subscription, kind, created_at) values ('Car loan', 0, 'loan', '2026-01-01') returning id")
    .get() as { id: number };
  const item = sqlite
    .prepare(
      `insert into warranty_items (name, purchase_date, is_lifetime, owner_user_id, type_id, created_at, updated_at)
       values ('Hatchback', '2025-01-15', 0, ?, ?, '2026-01-01', '2026-01-01') returning id`,
    )
    .get(house.alex.id, type.id) as { id: number };
  sqlite
    .prepare("insert into loan_payments (txn_id, item_id, amount_cents, applied_cents, source, created_at) values (?, ?, 1000, 1000, 'manual', '2026-03-01')")
    .run(txnId, item.id);
}

describe('reviewStores', () => {
  it('gives one line per store to check, and the stores that ask apart', () => {
    const { alex, sam, rule, add, category } = start();
    const [restaurants, coffee, shopping] = [category('Restaurants'), category('Coffee'), category('Shopping')];
    rule('AMZN', 'contains', 'rename', { renameTo: 'Amazon' });
    rule('AMAZON', 'contains', 'rename', { renameTo: 'Amazon' });
    rule('BISTRO', 'word', 'category', { categoryId: restaurants });
    rule('FARM STAND', 'exact', 'always_ask');
    for (let i = 0; i < 6; i += 1) train(tokenize('BEAN BARN'), coffee);
    for (let i = 0; i < 6; i += 1) train(tokenize('LAKE OUTFITTERS'), shopping);
    const ids = [
      add('CORNER BISTRO', -3100, { date: '2026-03-02', person: sam.id }),
      add('CORNER BISTRO', -1900, { date: '2026-03-08' }),
      add('BEAN BARN', -525),
      add('NORTH KIOSK', -700),
      add('AMZN MKTP CA*AB1CD2EF3', -2500),
      add('AMAZON.CA*QW2ER3TY4', -4100),
      add('FARM STAND', -1200),
    ];
    runEngine(ids);

    const { check, ask, waiting } = reviewStores(alex);
    expect(waiting).toBe(7);
    expect(check.map((store) => [store.name, store.why, store.categoryId, store.matchedText])).toEqual([
      ['CORNER BISTRO', 'new', restaurants, 'BISTRO'],
      ['BEAN BARN', 'suggested', coffee, null],
      ['NORTH KIOSK', 'none', null, null],
    ]);
    expect(check[0]?.totalCents).toBe(-5000);
    expect(check[0]?.rows).toEqual([
      { id: ids[1], date: '2026-03-08', amountCents: -1900, account: 'Chequing', bankText: 'CORNER BISTRO', personId: null, categoryId: restaurants },
      { id: ids[0], date: '2026-03-02', amountCents: -3100, account: 'Chequing', bankText: 'CORNER BISTRO', personId: sam.id, categoryId: restaurants },
    ]);
    expect(ask.map((store) => [store.key, store.name, store.why, store.categoryId, store.rows.length])).toEqual([
      ['AMAZON', 'Amazon', 'asks', null, 2],
      ['FARM STAND', 'FARM STAND', 'asks', null, 1],
    ]);
    expect(ask[0]?.memory.nextTime).toEqual({ mode: 'ask' });
  });

  it('leaves out a loan payment, a split, a transfer and what is filed already', () => {
    const house = start();
    const { t, alex, add, category } = house;
    loanLink(house, add('MAPLE AUTO FIN'));
    const split = add('CORNER MARKET', -1000);
    setTransactionSplits({
      txnId: split,
      parts: [
        { categoryId: category('Groceries'), amountCents: -600 },
        { categoryId: category('Shopping'), amountCents: -400 },
      ],
      userId: alex.id,
    });
    add('MAPLE SAVINGS', -1000, { isTransfer: true });
    add('CORNER BISTRO', -1000, { categoryId: category('Restaurants'), source: 'manual' });
    expect(t.sqlite.prepare('select count(*) as n from transactions').get()).toEqual({ n: 4 });
    expect(reviewStores(alex)).toEqual({ check: [], ask: [], waiting: 0 });
  });

  it('shows a self-only member nothing, their own purchases included', () => {
    const { riley, add } = start();
    add('NORTH KIOSK', -700, { person: riley.id });
    expect(reviewStores(riley)).toEqual({ check: [], ask: [], waiting: 0 });
  });

  it('never groups two purchases the bank gave no name', () => {
    const { alex, add } = start();
    const ids = [add(''), add('')];
    const { check } = reviewStores(alex);
    expect(check.map((store) => [store.key, store.name, store.rows.length])).toEqual([
      [`row:${ids[1]}`, 'No name', 1],
      [`row:${ids[0]}`, 'No name', 1],
    ]);
  });

  it('drops a guess made before the store was set to ask, and a category archived since', () => {
    const { alex, rule, add, category } = start();
    const [groceries, restaurants] = [category('Groceries'), category('Restaurants')];
    add('COSTCO', -5000, { categoryId: groceries, source: 'bayes' });
    rule('BISTRO', 'word', 'category', { categoryId: restaurants });
    add('CORNER BISTRO', -900, { categoryId: restaurants, source: 'rule', newStore: true });
    archiveCategory(restaurants, true);
    const { check, ask } = reviewStores(alex);
    expect(ask[0]?.rows[0]?.categoryId).toBeNull();
    expect(check[0]).toMatchObject({ why: 'new', categoryId: null, matchedText: null });
  });
});

describe('fileReview', () => {
  it('files a store, sets the person and remembers the answer', () => {
    const { alex, sam, add, row, memories, training, category } = start();
    const restaurants = category('Restaurants');
    const ids = [add('CORNER BISTRO'), add('CORNER BISTRO')];
    const result = fileReview({ viewer: alex, items: [{ rowIds: ids, categoryId: restaurants, personId: sam.id, nextTime: 'file' }], at: AT });
    expect(result).toEqual({
      ok: true,
      batchId: expect.any(String),
      changeIds: [expect.any(Number)],
      filed: 2,
      stores: 1,
      skipped: 0,
      switched: [],
      taught: true,
    });
    for (const id of ids) expect(row(id)).toMatchObject({ categoryId: restaurants, source: 'manual', newStore: 0, person: sam.id });
    expect(memories()).toEqual([expect.objectContaining({ pattern: 'CORNER BISTRO', kind: 'category', categoryId: restaurants, by: alex.id })]);
    expect(training().totals).toEqual([{ category_id: restaurants, doc_count: 2, token_total: 4 }]);
    expect(recentChanges({ viewer: alex, now: AT })).toEqual([
      expect.objectContaining({ label: 'CORNER BISTRO, 2 purchases: filed as Restaurants', detail: 'Next time: File as Restaurants', rowIds: ids, undoable: true }),
    ]);
  });

  it('keep writes no rule, and ask writes one only for a store that does not ask yet', () => {
    const { alex, add, memories, training, category } = start();
    const shopping = category('Shopping');
    const file = (merchant: string, nextTime: FileItem['nextTime']) =>
      fileReview({ viewer: alex, items: [{ rowIds: [add(merchant)], categoryId: shopping, nextTime }], at: AT });
    file('CORNER BISTRO', 'keep');
    file('COSTCO', 'keep');
    file('COSTCO', 'ask');
    expect(memories()).toEqual([]);
    file('LAKE OUTFITTERS', 'ask');
    expect(memories()).toEqual([expect.objectContaining({ pattern: 'LAKE OUTFITTERS', kind: 'always_ask' })]);
    // Only the store that does not ask taught the guess anything.
    expect(training().totals).toEqual([{ category_id: shopping, doc_count: 1, token_total: 2 }]);
  });

  it('File as on a store that sells everything makes it file from then on', () => {
    const { alex, add, importRows, row, category } = start();
    const groceries = category('Groceries');
    fileReview({ viewer: alex, items: [{ rowIds: [add('COSTCO WHOLESALE')], categoryId: groceries, nextTime: 'file' }], at: AT });
    expect(row(importRows(['COSTCO WHOLESALE'])[0] as number)).toMatchObject({ categoryId: groceries, source: 'rule', newStore: 0 });
  });

  it('answers each purchase of an asking store on its own', () => {
    const { alex, add, row, category } = start();
    const [a, b] = [add('COSTCO'), add('COSTCO')];
    const [groceries, gifts] = [category('Groceries'), category('Gifts')];
    const result = fileReview({
      viewer: alex,
      items: [
        { rowIds: [a], categoryId: groceries, nextTime: 'keep' },
        { rowIds: [b], categoryId: gifts, nextTime: 'keep' },
      ],
      at: AT,
    });
    expect(result).toMatchObject({ ok: true, filed: 2, stores: 1 });
    expect([row(a).categoryId, row(b).categoryId]).toEqual([groceries, gifts]);
  });

  it('two items for one store: the later answer stands, and one Undo of the batch clears both', () => {
    const { alex, add, state, memories, category } = start();
    const [a, b] = [add('CORNER BISTRO'), add('CORNER BISTRO')];
    const [restaurants, gifts] = [category('Restaurants'), category('Gifts')];
    const before = state();
    const result = fileReview({
      viewer: alex,
      items: [
        { rowIds: [a], categoryId: restaurants, nextTime: 'file' },
        { rowIds: [b], categoryId: gifts, nextTime: 'file' },
      ],
      at: AT,
    });
    if (!result.ok) throw new Error(result.error);
    expect(memories()).toEqual([expect.objectContaining({ categoryId: gifts })]);
    expect(undoChange({ viewer: alex, changeId: result.changeIds[0] as number, now: SOON }).ok).toBe(false);
    expect(undoBatch({ viewer: alex, batchId: result.batchId, now: SOON })).toMatchObject({ ok: true, rows: 2 });
    expect(state()).toEqual(before);
  });

  it('skips and counts a purchase filed or deleted in the meantime, or named twice', () => {
    const { alex, add, row, category } = start();
    const [groceries, restaurants] = [category('Groceries'), category('Restaurants')];
    const waiting = add('CORNER BISTRO');
    const filed = add('CORNER BISTRO', -900, { categoryId: groceries, source: 'manual' });
    const result = fileReview({
      viewer: alex,
      items: [
        { rowIds: [waiting, filed, 99999], categoryId: restaurants, nextTime: 'keep' },
        { rowIds: [waiting], categoryId: groceries, nextTime: 'keep' },
      ],
      at: AT,
    });
    expect(result).toMatchObject({ ok: true, filed: 1, skipped: 3, changeIds: [expect.any(Number)] });
    expect(row(waiting).categoryId).toBe(restaurants);
    expect(row(filed).categoryId).toBe(groceries);
  });

  it('changes nothing when one item is refused', () => {
    const { alex, sam, riley, rule, add, state, category } = start();
    const [groceries, restaurants] = [category('Groceries'), category('Restaurants')];
    // Somebody else's rule, switched off, so its store still waits in Review.
    const owned = rule('LAKE OUTFITTERS', 'exact', 'category', { categoryId: groceries });
    h?.t.sqlite.prepare("update merchant_rules set disabled_at = '2026-03-01' where id = ?").run(owned);
    const good: FileItem = { rowIds: [add('CORNER BISTRO')], categoryId: restaurants, nextTime: 'file' };
    const other: FileItem = { rowIds: [add('LAKE OUTFITTERS')], categoryId: restaurants, nextTime: 'file' };
    const before = state();
    const file = (item: Partial<FileItem>, viewer = alex) => fileReview({ viewer, items: [good, { ...other, ...item }], at: AT });

    expect(file({}, sam)).toEqual({ ok: false, error: ruleOwnedError('Alex', sam) });
    expect(file({ categoryId: 99999 })).toEqual({ ok: false, error: UNKNOWN_CATEGORY_ERROR });
    expect(file({ personId: 99999 })).toEqual({ ok: false, error: UNKNOWN_SPLIT_PERSON_ERROR });
    expect(file({}, riley)).toEqual({ ok: false, error: SELF_ONLY_ERROR });
    expect(fileReview({ viewer: alex, items: [], at: AT })).toEqual({ ok: false, error: NOTHING_TO_FILE_ERROR });
    expect(state()).toEqual(before);
    archiveCategory(groceries, true);
    expect(file({ categoryId: groceries })).toEqual({ ok: false, error: ARCHIVED_NEXT_TIME_ERROR });
    expect(recentChanges({ viewer: alex, now: AT })).toEqual([]);
  });

  it('files 1,000 purchases from 150 stores in one go, and Undo all puts every row, rule and count back', { timeout: 60_000 }, () => {
    const { t, alex, rule, add, state, memories, category } = start();
    const [groceries, restaurants, shopping] = [category('Groceries'), category('Restaurants'), category('Shopping')];
    // Something learned and something decided before, which has to come back as it was.
    for (let i = 0; i < 4; i += 1) train(tokenize('STORE NUMBER'), shopping);
    rule('STORE NUMBER 7', 'exact', 'always_ask', { by: alex });
    const ids = t.sqlite.transaction(() => Array.from({ length: 1000 }, (_, n) => add(`STORE NUMBER ${n % 150}`, -100 - n)))();
    const before = state();

    const { check, ask, waiting } = reviewStores(alex);
    expect(waiting).toBe(1000);
    const result = fileReview({
      viewer: alex,
      items: [...check, ...ask].map((store, n) => ({
        rowIds: store.rows.map((row) => row.id),
        categoryId: n % 2 === 0 ? groceries : restaurants,
        nextTime: n % 5 === 0 ? 'ask' : 'file',
      })),
      at: AT,
    });
    if (!result.ok) throw new Error(result.error);
    expect(result).toMatchObject({ filed: 1000, stores: 150, skipped: 0 });
    expect(result.changeIds).toHaveLength(150);
    expect(memories()).toHaveLength(150);
    expect(reviewStores(alex).waiting).toBe(0);

    expect(undoBatch({ viewer: alex, batchId: result.batchId, now: SOON })).toMatchObject({ ok: true, rows: 1000 });
    expect(state()).toEqual(before);
    expect(ids).toHaveLength(1000);
  });
});
