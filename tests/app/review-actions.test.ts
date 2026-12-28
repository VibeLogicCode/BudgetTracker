import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { household, type Household } from '../helpers/ledger';
import { insertTestAccount } from '../helpers/db';
import { CROSS_ORIGIN_ERROR } from '@/lib/auth/csrf';
import type { SessionUser } from '@/lib/auth/session';
import { SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { recordMerchantSuggestion } from '@/lib/ai/suggestions';
import { UNKNOWN_CATEGORY_ERROR } from '@/lib/categorize/next-time';
import { UNDO_MINUTES, UNDO_NOTHING_ERROR, UNDO_STALE_ERROR } from '@/lib/changes';
import { recordSetAside } from '@/lib/import/set-aside';
import { reviewStores } from '@/lib/review';
import { editRows } from '@/lib/row-edits';

let currentUser: SessionUser;
const request = vi.hoisted(() => ({ origin: 'http://nas.local:3000', aiOn: false }));

vi.mock('@/lib/auth/session', async (original) => ({
  ...(await original<typeof import('@/lib/auth/session')>()),
  requireUser: async () => currentUser,
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin: request.origin, host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/ai/config', async (original) => ({
  ...(await original<typeof import('@/lib/ai/config')>()),
  localAiUsable: () => request.aiOn,
}));
import { revalidatePath } from 'next/cache';
import { loadReview } from '@/app/(app)/transactions/review/load-review';
import {
  fileReviewAction,
  recentChangesAction,
  setReviewNextTimeAction,
  setReviewPersonAction,
  undoReviewAction,
} from '@/app/(app)/transactions/review/review-actions';
import { UNDO_FOR_MS, type Filed } from '@/app/(app)/transactions/review/types';

const NOW = new Date('2026-03-10T14:00:00.000Z');
let h: Household | null = null;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  request.origin = 'http://nas.local:3000';
  request.aiOn = false;
});
afterEach(() => {
  vi.useRealTimers();
  h?.t.cleanup();
  h = null;
});

function start(): Household {
  h = household();
  as(h.alex, 'Alex');
  return h;
}
function as(viewer: Viewer, name: string): void {
  currentUser = { ...viewer, name, username: name.toLowerCase() };
}
function filed(answer: Awaited<ReturnType<typeof fileReviewAction>>): Filed {
  if (answer.error !== undefined) throw new Error(answer.error);
  return answer;
}
const pages = () => vi.mocked(revalidatePath).mock.calls.map(([path]) => path);

describe('filing from Review', () => {
  it('files every store of one press and says which change filed which purchases', async () => {
    const { sam, add, row, category } = start();
    const [restaurants, shopping] = [category('Restaurants'), category('Shopping')];
    const [a, b, c] = [add('CORNER BISTRO'), add('CORNER BISTRO', -900), add('LAKE OUTFITTERS')];
    const answer = filed(
      await fileReviewAction({
        items: [
          { rowIds: [a, b], categoryId: restaurants, personId: sam.id, nextTime: 'file' },
          { rowIds: [c], categoryId: shopping, nextTime: 'ask' },
        ],
      }),
    );
    expect(answer).toMatchObject({ at: NOW.toISOString(), filed: 3, stores: 2, skipped: 0 });
    expect(answer.changes.map((change) => change.rowIds).sort((x, y) => x.length - y.length)).toEqual([[c], [a, b]]);
    expect([row(a), row(b), row(c)]).toMatchObject([
      { categoryId: restaurants, source: 'manual', person: sam.id },
      { categoryId: restaurants, source: 'manual', person: sam.id },
      { categoryId: shopping, source: 'manual', person: null },
    ]);
    expect(pages()).toEqual(expect.arrayContaining(['/transactions', '/dashboard', '/budgets', '/reports']));
  });

  it('counts what somebody else filed first, leaves it alone and still reads the pages again', async () => {
    const { sam, add, row, category } = start();
    const [restaurants, coffee] = [category('Restaurants'), category('Coffee')];
    const [a, b] = [add('CORNER BISTRO'), add('CORNER BISTRO')];
    editRows({ viewer: sam, rowIds: [a], edit: { categoryId: coffee }, at: NOW });
    const items = [{ rowIds: [a, b], categoryId: restaurants, nextTime: 'file' as const }];
    expect(filed(await fileReviewAction({ items }))).toMatchObject({ filed: 1, skipped: 1, changes: [{ rowIds: [b] }] });
    expect(row(a).categoryId).toBe(coffee);

    vi.mocked(revalidatePath).mockClear();
    expect(filed(await fileReviewAction({ items }))).toMatchObject({ filed: 0, skipped: 2, changes: [] });
    expect(pages()).toContain('/transactions');
  });

  it('says why when nothing could be filed, and writes nothing', async () => {
    const { add, state } = start();
    const id = add('CORNER BISTRO');
    const before = state();
    expect(await fileReviewAction({ items: [{ rowIds: [id], categoryId: 99999, nextTime: 'file' }] })).toEqual({ error: UNKNOWN_CATEGORY_ERROR });
    for (const items of [[], [{ rowIds: [], categoryId: 1, nextTime: 'file' as const }], [{ rowIds: [0.5], categoryId: 1, nextTime: 'file' as const }]]) {
      expect(await fileReviewAction({ items })).toEqual({ error: 'Invalid request.' });
    }
    expect(await fileReviewAction(undefined as never)).toEqual({ error: 'Invalid request.' });
    expect(state()).toEqual(before);
  });
});

describe('taking it back', () => {
  it('undoes everything one press filed, with the person and the store set since', async () => {
    const { sam, add, state, category } = start();
    const [a, b] = [add('CORNER BISTRO'), add('LAKE OUTFITTERS')];
    const before = state();
    const { changes } = filed(
      await fileReviewAction({
        items: [
          { rowIds: [a], categoryId: category('Restaurants'), nextTime: 'file' },
          { rowIds: [b], categoryId: category('Shopping'), nextTime: 'file' },
        ],
      }),
    );
    expect(await setReviewPersonAction({ rowIds: [a], personId: sam.id })).toEqual({});
    expect(await setReviewNextTimeAction({ storeKey: 'LAKE OUTFITTERS', nextTime: { mode: 'ask' } })).toEqual({});
    const changeIds = changes.map((change) => change.changeId);
    const after = state();
    expect(await undoReviewAction({ changeIds, withLater: false })).toEqual({ error: UNDO_STALE_ERROR });
    expect(state()).toEqual(after);
    expect(await undoReviewAction({ changeIds, withLater: true })).toEqual({});
    expect(state()).toEqual(before);
    expect(await undoReviewAction({ changeIds, withLater: true })).toEqual({ error: UNDO_NOTHING_ERROR });
  });

  it('offers Undo for as long as the server takes it', () => {
    expect(UNDO_FOR_MS).toBe(UNDO_MINUTES * 60_000);
  });
});

describe('what a store does next time', () => {
  it('is set by the store, and never for a purchase with no name', async () => {
    const { add, memories, category } = start();
    const groceries = category('Groceries');
    add('CORNER BISTRO');
    expect(await setReviewNextTimeAction({ storeKey: 'CORNER BISTRO', nextTime: { mode: 'file', categoryId: groceries } })).toEqual({});
    expect(memories()).toMatchObject([{ pattern: 'CORNER BISTRO', kind: 'category', categoryId: groceries }]);
    expect(await setReviewNextTimeAction({ storeKey: 'row:7', nextTime: { mode: 'ask' } })).toEqual({ error: 'Invalid request.' });
    expect(memories()).toHaveLength(1);
  });
});

describe('who may', () => {
  const calls = (id: number, categoryId: number) => [
    () => fileReviewAction({ items: [{ rowIds: [id], categoryId, nextTime: 'file' as const }] }),
    () => undoReviewAction({ changeIds: [1], withLater: false }),
    () => setReviewPersonAction({ rowIds: [id], personId: null }),
    () => setReviewNextTimeAction({ storeKey: 'CORNER BISTRO', nextTime: { mode: 'ask' as const } }),
    () => recentChangesAction(),
  ];

  it('refuses another site and a self-only member, writing nothing', async () => {
    const { riley, add, state, category } = start();
    const id = add('CORNER BISTRO', -1250, { person: riley.id });
    const before = state();
    request.origin = 'http://evil.example';
    for (const call of calls(id, category('Restaurants'))) expect(await call()).toEqual({ error: CROSS_ORIGIN_ERROR });
    request.origin = 'http://nas.local:3000';
    as(riley, 'Riley');
    for (const call of calls(id, category('Restaurants'))) expect(await call()).toEqual({ error: SELF_ONLY_ERROR });
    expect(state()).toEqual(before);
  });
});

describe('recent changes', () => {
  it('lists my own, newest first', async () => {
    const { sam, add, category } = start();
    const [a, b] = [add('CORNER BISTRO'), add('LAKE OUTFITTERS')];
    await fileReviewAction({ items: [{ rowIds: [a], categoryId: category('Restaurants'), nextTime: 'keep' }] });
    editRows({ viewer: sam, rowIds: [b], edit: { note: 'tent' }, at: NOW });
    await setReviewPersonAction({ rowIds: [a], personId: sam.id });
    const answer = await recentChangesAction();
    expect('changes' in answer && answer.changes.map(({ label, undoable }) => ({ label, undoable }))).toEqual([
      { label: 'CORNER BISTRO: person set to Sam', undoable: true },
      { label: 'CORNER BISTRO: filed as Restaurants', undoable: false },
    ]);
  });
});

describe('loadReview', () => {
  it('gives a self-only member nothing', () => {
    const { riley, add } = start();
    add('CORNER BISTRO', -1250, { person: riley.id });
    expect(loadReview(riley, NOW)).toMatchObject({ check: [], ask: [], pairs: [], held: [] });
  });

  it('shows a purchase that may be half of a transfer once, as that question', () => {
    const { t, alex, add } = start();
    const savings = insertTestAccount(t.db, { name: 'Rainy Day Savings', type: 'savings' });
    const [out, other] = [add('HARBOUR CREDIT UNION', -50000), add('HARBOUR CREDIT UNION', -2500)];
    const into = add('DEPOSIT', 50000);
    t.sqlite.prepare('update transactions set account_id = ? where id = ?').run(savings, into);
    const data = loadReview(alex, NOW);
    expect(data.pairs.map((pair) => [pair.out.id, pair.in.id])).toEqual([[out, into]]);
    expect(data.check.map((store) => [store.rows.map((row) => row.id), store.totalCents])).toEqual([[[other], -2500]]);
  });

  it('offers the category a store files under when its purchases have none', () => {
    const { alex, rule, add, category } = start();
    const id = add('CORNER BISTRO');
    rule('CORNER BISTRO', 'exact', 'category', { categoryId: category('Restaurants') });
    expect(reviewStores(alex).check[0]?.categoryId).toBeNull();
    expect(loadReview(alex, NOW).check).toMatchObject([{ rows: [{ id }], categoryId: category('Restaurants') }]);
  });

  it('fills in the local AI’s category where nothing else knows one, and files nothing', () => {
    const { alex, add, state, category } = start();
    const coffee = category('Coffee');
    add('NORTH KIOSK');
    add('BEAN BARN');
    recordMerchantSuggestion({ merchant: 'NORTH KIOSK', categoryId: coffee, cleanName: null, model: 'test', at: NOW });
    const before = state();
    expect(loadReview(alex, NOW).check.map((store) => store.categoryId)).toEqual([null, null]);
    request.aiOn = true;
    const check = loadReview(alex, NOW).check;
    expect(check.find((store) => store.key === 'NORTH KIOSK')).toMatchObject({ categoryId: coffee, byAi: true });
    expect(check.find((store) => store.key === 'BEAN BARN')).toMatchObject({ categoryId: null });
    expect(state()).toEqual(before);
  });

  it('brings the possible duplicates, and says which ones this person may delete', () => {
    const { alex, sam, account, add } = start();
    const twin = add('MAPLE GROCER', -4217);
    const hold = (attributedUserId: number | null, rawDescription: string) =>
      recordSetAside({
        accountId: account,
        importId: null,
        state: 'waiting',
        reason: 'possible_duplicate',
        origin: 'csv',
        date: '2026-03-09',
        amountCents: -4217,
        rawDescription,
        attributedUserId,
        dedupHash: rawDescription,
        externalId: null,
        hashVersion: 1,
        candidateTxnId: twin,
        at: NOW,
      });
    hold(alex.id, 'MAPLE GROCER 12');
    hold(null, 'MAPLE GROCER 14');
    const held = loadReview(sam, NOW).held;
    expect(held.map((row) => [row.description, row.mayDelete, row.twin?.id])).toEqual([
      ['MAPLE GROCER 12', false, twin],
      ['MAPLE GROCER 14', true, twin],
    ]);
  });
});
