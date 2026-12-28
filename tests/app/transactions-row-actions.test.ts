import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { household, type Household } from '../helpers/ledger';
import type { SessionUser } from '@/lib/auth/session';
import { NOT_YOURS_ERROR, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { setNextTime } from '@/lib/categorize/next-time';
import { setTransactionSplits } from '@/lib/splits';
import { addInstallment } from '@/lib/warranty/installments';
import { createWarrantyItem } from '@/lib/warranty/items';
import { createItemType, listItemTypes } from '@/lib/warranty/types';

let currentUser: SessionUser;
let origin = 'http://nas.local:3000';
const revalidated: string[] = [];

vi.mock('@/lib/auth/session', async (original) => ({
  ...(await original<typeof import('@/lib/auth/session')>()),
  requireUser: async () => currentUser,
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin, host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: (path: string) => void revalidated.push(path) }));

import {
  keepFilingAction,
  loadPanelAction,
  newLoanAction,
  renameRowAction,
  saveNextTimeAction,
  savePartAction,
  saveRowAction,
  saveRowsAction,
  undoAction,
} from '@/app/(app)/transactions/row-actions';
import type { PanelData, RowSaved } from '@/app/(app)/transactions/row-types';

const AT = new Date('2026-03-10T14:00:00.000Z');
let h: Household;

const as = (viewer: Viewer, name: string) => {
  currentUser = { ...viewer, name, username: name.toLowerCase() };
};

beforeEach(() => {
  vi.useFakeTimers({ now: AT, toFake: ['Date'] });
  h = household();
  as(h.alex, 'Alex');
  origin = 'http://nas.local:3000';
  revalidated.length = 0;
});
afterEach(() => {
  h.t.cleanup();
  vi.useRealTimers();
});

async function open(rowId: number): Promise<PanelData> {
  const loaded = await loadPanelAction(rowId);
  if ('error' in loaded) throw new Error(loaded.error);
  return loaded.row;
}

/** A save that worked. Its Undo brings everything back, which is checked every time. */
async function works(save: () => Promise<RowSaved>, rowId: number) {
  const before = h.state();
  const done = await save();
  if (!done.ok) throw new Error(done.error);
  const after = h.state();
  expect(after).not.toEqual(before);
  expect(await undoAction({ changeIds: done.changeIds, rowId })).toMatchObject({ ok: true, message: 'Undone' });
  // A category's first lesson leaves an empty training row behind, so only the rows and rules are held to it.
  expect(h.state()).toMatchObject({ rows: before.rows, rules: before.rules });
  const again = await save();
  if (!again.ok) throw new Error(again.error);
  return again.row as PanelData;
}

function addItem(kind: 'loan' | 'bill', name: string, over: { currentBalanceCents?: number; ownerUserId?: number } = {}): number {
  const type = listItemTypes().find((one) => one.kind === kind) ?? createItemType(`${kind} type`, kind);
  return createWarrantyItem({
    name,
    vendor: null,
    model: null,
    serial: null,
    purchaseDate: '2026-01-05',
    warrantyMonths: null,
    isLifetime: false,
    priceCents: null,
    transactionId: null,
    typeId: type.id,
    notes: null,
    ownerUserId: h.alex.id,
    ...over,
  });
}

describe('opening one transaction', () => {
  it('reads what it is, what its store does next time, and what it can be part of', async () => {
    const { add, category, alex, sam } = h;
    setNextTime({ viewer: alex, normalizedMerchant: 'CORNER BISTRO', nextTime: { mode: 'file', categoryId: category('Restaurants') }, at: AT });
    addItem('loan', 'Car loan', { currentBalanceCents: 500_000 });
    addItem('loan', 'Never set up');
    const hydro = addItem('bill', 'Hydro');
    for (const dueDate of ['2026-03-12', '2026-04-12', '2026-09-12']) addInstallment({ itemId: hydro, dueDate, amountCents: 9_000 });
    const id = add('CORNER BISTRO', -5_250, { categoryId: category('Restaurants'), source: 'rule', person: sam.id });

    expect(await open(id)).toMatchObject({
      id,
      name: 'CORNER BISTRO',
      bankText: 'CORNER BISTRO',
      day: 'Mar 9',
      accountName: 'Chequing',
      amountCents: -5_250,
      waiting: false,
      categoryId: category('Restaurants'),
      filedBy: 'Filed by what was set for CORNER BISTRO',
      personName: 'Sam',
      note: '',
      store: { name: 'CORNER BISTRO', nextTime: { mode: 'file', categoryId: category('Restaurants') }, switchedFrom: null },
      links: [],
      loans: [{ name: 'Car loan' }],
      dues: [{ label: 'Hydro, due Mar 12' }, { label: 'Hydro, due Apr 12' }],
      people: [{ name: 'Alex' }, { name: 'Sam' }, { name: 'Riley' }],
      selfOnly: false,
      canDelete: true,
    });
  });

  it('says it is waiting, and offers money in no bills', async () => {
    addInstallment({ itemId: addItem('bill', 'Hydro'), dueDate: '2026-03-12', amountCents: 9_000 });
    const guess = h.add('CORNER BISTRO', 900, { categoryId: h.category('Restaurants'), source: 'bayes' });
    expect(await open(guess)).toMatchObject({ waiting: true, filedBy: 'Waiting in Review', categoryId: h.category('Restaurants'), dues: [] });
  });

  it('a self-only member opens their own, with no store, person, bill or loan, and nobody else’s', async () => {
    const { add, riley, sam, category } = h;
    const [mine, theirs, shared] = [add('SNACK SHACK', -1000, { person: riley.id }), add('SNACK SHACK', -1000, { person: sam.id }), add('SNACK SHACK', -1000)];
    setTransactionSplits({
      txnId: mine,
      userId: h.alex.id,
      parts: [
        { categoryId: category('Groceries'), amountCents: -400 },
        { categoryId: category('Gifts'), amountCents: -600, person: sam.id },
      ],
    });
    as(riley, 'Riley');
    const row = await open(mine);
    expect(row).toMatchObject({ amountCents: -400, store: null, people: [], loans: [], dues: [], links: [], selfOnly: true, canDelete: false, filedBy: null });
    expect(row.parts).toHaveLength(1);
    for (const id of [theirs, shared, 99_999]) expect(await loadPanelAction(id)).toEqual({ error: 'That transaction no longer exists.' });
  });

  it('refuses a request from another site, for reading and for writing', async () => {
    const id = h.add('CORNER BISTRO');
    origin = 'http://elsewhere.example';
    const before = h.state();
    expect(await loadPanelAction(id)).toMatchObject({ error: expect.stringContaining('origin') });
    expect(await saveRowAction({ rowId: id, note: 'x' })).toMatchObject({ ok: false });
    expect(await saveRowsAction({ rowIds: [id], note: 'x' })).toMatchObject({ ok: false });
    expect(h.state()).toEqual(before);
  });
});

describe('saving one thing, and taking it back', () => {
  it('a category: a filed one moves alone, a waiting one is answered as Review answers it', async () => {
    const { add, category, memories } = h;
    const filed = add('LAKE OUTFITTERS', -900, { categoryId: category('Shopping'), source: 'manual' });
    expect(await works(() => saveRowAction({ rowId: filed, categoryId: category('Gifts') }), filed)).toMatchObject({ categoryId: category('Gifts') });
    expect(memories()).toEqual([]);
    const waiting = add('CORNER BISTRO');
    expect(await works(() => saveRowAction({ rowId: waiting, categoryId: category('Restaurants') }), waiting)).toMatchObject({ waiting: false });
    expect(memories()).toMatchObject([{ pattern: 'CORNER BISTRO', categoryId: category('Restaurants') }]);
    expect(await works(() => saveRowAction({ rowId: filed, categoryId: null }), filed)).toMatchObject({ waiting: true });
    expect(revalidated).toEqual(expect.arrayContaining(['/transactions', '/budgets', '/dashboard', '/reports', '/bills']));
  });

  it('a person, a transfer and a note', async () => {
    const { add, sam, category } = h;
    const id = add('CORNER BISTRO', -900, { categoryId: category('Restaurants'), source: 'manual' });
    expect(await works(() => saveRowAction({ rowId: id, personId: sam.id }), id)).toMatchObject({ personName: 'Sam' });
    expect(await works(() => saveRowAction({ rowId: id, personId: null }), id)).toMatchObject({ personName: null });
    expect(await works(() => saveRowAction({ rowId: id, note: ' birthday ' }), id)).toMatchObject({ note: 'birthday' });
    expect(await works(() => saveRowAction({ rowId: id, kind: 'transfer' }), id)).toMatchObject({ transfer: true });
    expect(await saveRowAction({ rowId: id, categoryId: category('Gifts') })).toMatchObject({ ok: false, error: expect.stringContaining('transfer') });
  });

  it('what the store does next time, and "Keep filing as" after the app switched it', async () => {
    const { add, category } = h;
    const groceries = category('Groceries');
    const [a, b] = [1, 2].map(() => add('CORNER BISTRO', -900, { categoryId: groceries, source: 'manual' })) as [number, number];
    expect((await works(() => saveNextTimeAction({ rowId: a, nextTime: { mode: 'file', categoryId: groceries } }), a)).store?.nextTime).toEqual({
      mode: 'file',
      categoryId: groceries,
    });
    await saveRowAction({ rowId: a, categoryId: category('Restaurants') });
    const second = await saveRowAction({ rowId: b, categoryId: category('Restaurants') });
    expect(second).toMatchObject({ row: { store: { nextTime: { mode: 'ask' }, switchedFrom: { id: groceries, name: 'Groceries' } } } });
    expect((await works(() => keepFilingAction(b), b)).store).toMatchObject({ nextTime: { mode: 'file', categoryId: groceries }, switchedFrom: null });
    expect(await keepFilingAction(b)).toMatchObject({ ok: false });
  });

  it('a name for this one or for the whole store, now and later', async () => {
    const { add } = h;
    const [a, b] = [add('CORNER BISTRO'), add('CORNER BISTRO')];
    expect(await works(() => renameRowAction({ rowId: a, name: 'Lunch place', all: false }), a)).toMatchObject({ name: 'Lunch place', renamed: true });
    expect((await open(b)).name).toBe('CORNER BISTRO');
    expect(await works(() => renameRowAction({ rowId: a, name: 'The Bistro', all: true }), a)).toMatchObject({ name: 'The Bistro' });
    expect((await open(b)).name).toBe('The Bistro');
    expect((await open(h.importRows(['CORNER BISTRO'])[0] as number)).name).toBe('The Bistro');
    await renameRowAction({ rowId: b, name: 'Dinner', all: false });
    expect(await works(() => renameRowAction({ rowId: b, name: '', all: false }), b)).toMatchObject({ name: 'The Bistro' });
  });
});

describe('a new name for the whole store', () => {
  it('takes what the store does along, and one Undo puts both back', async () => {
    const { add, memories, category } = h;
    const [bistro, other] = [add('CORNER BISTRO'), add('LAKE OUTFITTERS')];
    await renameRowAction({ rowId: bistro, name: 'The Bistro', all: true });
    await saveNextTimeAction({ rowId: bistro, nextTime: { mode: 'ask' } });
    // works() undoes it once and compares every rule.
    const renamed = await works(() => renameRowAction({ rowId: bistro, name: 'Bistro on Main', all: true }), bistro);
    expect(renamed.store).toMatchObject({ name: 'Bistro on Main', nextTime: { mode: 'ask' } });
    expect(memories().map((rule) => rule.pattern)).toEqual(['BISTRO ON MAIN']);

    // The name another store already has: the two become one, and the older answer gives way.
    vi.setSystemTime(new Date(AT.getTime() + 60_000));
    await saveNextTimeAction({ rowId: other, nextTime: { mode: 'file', categoryId: category('Shopping') } });
    await works(() => renameRowAction({ rowId: bistro, name: 'Lake Outfitters', all: true }), bistro);
    expect(memories()).toEqual([expect.objectContaining({ pattern: 'LAKE OUTFITTERS', kind: 'category' })]);
  });
});

describe('what a transaction is part of', () => {
  const balance = (itemId: number) =>
    (h.t.sqlite.prepare('select current_balance_cents as c from warranty_items where id = ?').get(itemId) as { c: number }).c;

  it('a loan: the balance moves, is said, and comes back with Undo', async () => {
    const loan = addItem('loan', 'Car loan', { currentBalanceCents: 500_000 });
    const id = h.add('MAPLE AUTO FIN', -41_200);
    const done = await savePartAction({ rowId: id, to: { kind: 'loan', itemId: loan } });
    expect(done).toMatchObject({ ok: true, message: 'Saved. $412.00 came off the balance.', row: { links: [{ kind: 'loan', name: 'Car loan' }] } });
    expect(balance(loan)).toBe(458_800);
    await undoAction({ changeIds: done.ok ? done.changeIds : [], rowId: id });
    expect(balance(loan)).toBe(500_000);
    expect((await open(id)).links).toEqual([]);
  });

  it('a payment larger than the loan says what did not come off', async () => {
    const loan = addItem('loan', 'Car loan', { currentBalanceCents: 10_000 });
    expect(await savePartAction({ rowId: h.add('MAPLE AUTO FIN', -41_200), to: { kind: 'loan', itemId: loan } })).toMatchObject({
      message: expect.stringContaining('Only $100.00 of this $412.00 came off'),
    });
  });

  it('a bill: that due date is paid by it; Unlink opens it again, and Undo pays it again', async () => {
    const hydro = addItem('bill', 'Hydro');
    const due = addInstallment({ itemId: hydro, dueDate: '2026-03-12', amountCents: 9_000 });
    const id = h.add('CITY HYDRO', -9_000);
    expect(await savePartAction({ rowId: id, to: { kind: 'bill', itemId: hydro, installmentId: due } })).toMatchObject({
      row: { links: [{ kind: 'bill', name: 'Hydro', detail: 'due Mar 12' }], dues: [] },
    });
    // One payment cannot be both.
    const loan = addItem('loan', 'Car loan', { currentBalanceCents: 10_000 });
    expect(await savePartAction({ rowId: id, to: { kind: 'loan', itemId: loan } })).toMatchObject({ ok: false });
    expect(balance(loan)).toBe(10_000);
    const gone = await savePartAction({ rowId: id, to: { kind: 'unlink', itemId: hydro } });
    expect(gone).toMatchObject({ ok: true, row: { links: [], dues: [{ installmentId: due }] } });
    expect(await undoAction({ changeIds: gone.ok ? gone.changeIds : [], rowId: id })).toMatchObject({ row: { links: [{ name: 'Hydro' }] } });
    expect(await savePartAction({ rowId: h.add('CITY HYDRO', -9_000), to: { kind: 'bill', itemId: hydro, installmentId: due } })).toMatchObject({
      ok: false,
      error: expect.stringContaining('already'),
    });
  });

  it('a new loan starts from it; it needs a name', async () => {
    const id = h.add('E-TRANSFER RILEY', -20_000);
    expect(await newLoanAction({ rowId: id, name: ' ', direction: 'lent' })).toEqual({ ok: false, error: 'Give the loan a name.' });
    expect(await newLoanAction({ rowId: id, name: 'Lent to Riley', direction: 'lent' })).toMatchObject({
      ok: true,
      changeIds: [],
      row: { links: [{ kind: 'loan', name: 'Lent to Riley' }] },
    });
    // A second press makes no second loan.
    const before = h.state();
    expect(await newLoanAction({ rowId: id, name: 'Lent to Riley', direction: 'lent' })).toMatchObject({ ok: false });
    expect(h.state()).toEqual(before);
  });

  it('teaches nothing about the store, and neither does Kind', async () => {
    const loan = addItem('loan', 'Work loan', { currentBalanceCents: 500_000 });
    const id = h.add('CORNER BISTRO', -4_000);
    const rules = h.rules();
    await savePartAction({ rowId: id, to: { kind: 'loan', itemId: loan } });
    await saveRowAction({ rowId: id, kind: 'transfer' });
    await saveRowsAction({ rowIds: [id], kind: 'spending' });
    await savePartAction({ rowId: id, to: { kind: 'unlink', itemId: loan } });
    await newLoanAction({ rowId: id, name: 'Lunches', direction: 'lent' });
    expect(h.rules()).toEqual(rules);
    expect(h.row(h.importRows(['CORNER BISTRO'])[0] as number)).toMatchObject({ isTransfer: 0 });
  });
});

describe('many at once', () => {
  it('one answer for all of them, one Undo, and it says what it left alone', async () => {
    const { add, sam, row, category } = h;
    const ids = [add('CORNER BISTRO'), add('LAKE OUTFITTERS', -900, { categoryId: category('Shopping'), source: 'manual' }), add('TO SAVINGS', -900, { isTransfer: true })];
    const before = h.rows();
    const done = await saveRowsAction({ rowIds: [...ids, 99_999], categoryId: category('Gifts'), personId: sam.id });
    expect(done).toMatchObject({ ok: true, message: '2 transactions changed, 1 left as it was' });
    expect(ids.slice(0, 2).map((id) => row(id))).toMatchObject([1, 2].map(() => ({ categoryId: category('Gifts'), person: sam.id })));
    await undoAction({ changeIds: done.ok ? done.changeIds : [], rowId: null });
    expect(h.rows()).toEqual(before);
    expect(await saveRowsAction({ rowIds: [ids[0] as number], nextTime: 'ask' })).toMatchObject({ message: 'Their stores ask from now on' });
    expect(await saveRowsAction({ rowIds: ids, kind: 'transfer' })).toMatchObject({ ok: true });
    expect(await saveRowsAction({ rowIds: ids, note: 'trip' })).toMatchObject({ ok: true });
    expect(ids.map((id) => row(id))).toMatchObject(ids.map(() => ({ isTransfer: 1, notes: 'trip' })));
    expect(await saveRowsAction({ rowIds: ids, note: 'trip' })).toMatchObject({ ok: false });
  });

  it('is one change and one Undo for more than a hundred stores', async () => {
    const { add, rules, category } = h;
    const ids = Array.from({ length: 120 }, (_, i) => add(`STORE A${i}`, -900, { categoryId: category('Shopping'), source: 'manual' }));
    const before = [h.rows(), rules()];
    const done = await saveRowsAction({ rowIds: ids, categoryId: category('Gifts'), nextTime: 'file', note: 'trip' });
    if (!done.ok) throw new Error(done.error);
    expect(done).toMatchObject({ message: '120 transactions changed', changeIds: [expect.any(Number)] });
    expect(rules()).toHaveLength(120);
    expect(await undoAction({ changeIds: done.changeIds, rowId: null })).toMatchObject({ ok: true });
    expect([h.rows(), rules()]).toEqual(before);
  });

  it('ties them to a loan, or says why it could not', async () => {
    const loan = addItem('loan', 'Car loan', { currentBalanceCents: 500_000 });
    const ids = [h.add('MAPLE AUTO FIN', -10_000), h.add('MAPLE AUTO FIN', -10_000)];
    expect(await saveRowsAction({ rowIds: ids, loanId: loan })).toMatchObject({ ok: true, message: '2 transactions changed' });
    expect(await saveRowsAction({ rowIds: ids, loanId: loan })).toMatchObject({ ok: false, error: expect.stringContaining('Car loan') });
  });
});

describe('who may', () => {
  it('a self-only member sets a category and a note on their own, and nothing else on anything', async () => {
    const { add, riley, sam, row, rules, category } = h;
    const [mine, theirs] = [add('SNACK SHACK', -1000, { person: riley.id }), add('SNACK SHACK', -1000, { person: sam.id })];
    const loan = addItem('loan', 'Bike loan', { currentBalanceCents: 5_000, ownerUserId: riley.id });
    as(riley, 'Riley');
    const done = await saveRowAction({ rowId: mine, categoryId: category('Gifts') });
    expect(done).toMatchObject({ ok: true, row: { categoryId: category('Gifts'), store: null } });
    expect(await saveRowAction({ rowId: mine, note: 'lunch' })).toMatchObject({ ok: true });
    expect(await undoAction({ changeIds: done.ok ? done.changeIds : [], rowId: mine })).toMatchObject({ ok: false });
    expect(rules()).toEqual([]);

    const before = h.state();
    const refused = [
      await saveRowAction({ rowId: mine, personId: null }),
      await saveRowAction({ rowId: mine, kind: 'transfer' }),
      await saveNextTimeAction({ rowId: mine, nextTime: { mode: 'ask' } }),
      await keepFilingAction(mine),
      await savePartAction({ rowId: mine, to: { kind: 'loan', itemId: loan } }),
      await newLoanAction({ rowId: mine, name: 'Mine', direction: 'lent' }),
      await renameRowAction({ rowId: mine, name: 'Mine', all: false }),
      await saveRowsAction({ rowIds: [mine], categoryId: category('Groceries') }),
    ];
    for (const one of refused) expect(one).toEqual({ ok: false, error: SELF_ONLY_ERROR });
    expect(await saveRowAction({ rowId: theirs, note: 'x' })).toMatchObject({ ok: false });
    expect(h.state()).toEqual(before);
    expect(row(mine).notes).toBe('lunch');
  });

  it('nobody undoes somebody else’s change, or saves nonsense', async () => {
    const id = h.add('CORNER BISTRO');
    const done = await saveRowAction({ rowId: id, note: 'one' });
    as(h.sam, 'Sam');
    expect(await undoAction({ changeIds: done.ok ? done.changeIds : [], rowId: id })).toEqual({ ok: false, error: NOT_YOURS_ERROR });
    expect(await undoAction({ changeIds: [], rowId: id })).toMatchObject({ ok: false });
    expect(await saveRowAction({ rowId: id })).toMatchObject({ ok: false });
    expect(await saveRowAction({ rowId: -1, note: 'x' })).toMatchObject({ ok: false });
    expect(await saveRowAction({ rowId: id, categoryId: 99_999 })).toMatchObject({ ok: false });
    expect(await saveRowsAction({ rowIds: [] })).toMatchObject({ ok: false, error: 'Tick at least one transaction.' });
  });
});
