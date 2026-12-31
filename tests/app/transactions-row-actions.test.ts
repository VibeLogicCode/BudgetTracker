import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { household, type Household } from '../helpers/ledger';
import type { SessionUser } from '@/lib/auth/session';
import { NOT_YOURS_ERROR, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { billsOverview } from '@/lib/bills-list';
import { setBillMark } from '@/lib/categorize/bill-marks';
import { upsertRenameRule } from '@/lib/categorize/engine';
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
  saveBillMarkAction,
  saveNextTimeAction,
  savePartAction,
  saveRowAction,
  saveRowsAction,
  undoAction,
} from '@/app/(app)/transactions/row-actions';
import { saveSplitsAction } from '@/app/(app)/transactions/actions';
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
  expect(await undoAction({ changeIds: done.changeIds, rowId })).toMatchObject({ ok: true, message: expect.stringMatching(/^Undone/) });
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

const balance = (itemId: number) =>
  (h.t.sqlite.prepare('select current_balance_cents as c from warranty_items where id = ?').get(itemId) as { c: number }).c;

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
  it('a loan: the balance moves, is said, and comes back with Undo', async () => {
    const loan = addItem('loan', 'Car loan', { currentBalanceCents: 500_000 });
    const id = h.add('MAPLE AUTO FIN', -41_200);
    const done = await savePartAction({ rowId: id, to: { kind: 'loan', itemId: loan } });
    expect(done).toMatchObject({ ok: true, message: 'Saved. $412.00 came off what you owe.', row: { links: [{ kind: 'loan', name: 'Car loan' }] } });
    expect(balance(loan)).toBe(458_800);
    await undoAction({ changeIds: done.ok ? done.changeIds : [], rowId: id });
    expect(balance(loan)).toBe(500_000);
    expect((await open(id)).links).toEqual([]);
  });

  it('a payment larger than the loan says what did not come off', async () => {
    const loan = addItem('loan', 'Car loan', { currentBalanceCents: 10_000 });
    expect(await savePartAction({ rowId: h.add('MAPLE AUTO FIN', -41_200), to: { kind: 'loan', itemId: loan } })).toMatchObject({
      message: 'Saved. $100.00 of the $412.00 came off, because that was all that was owed. The loan is paid off.',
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
    const made = await newLoanAction({ rowId: id, name: 'Lent to Riley', direction: 'lent' });
    expect(made).toMatchObject({
      ok: true,
      message: 'Saved. Lent to Riley is now under Loans. $200.00 was added to what they owe.',
      loanId: expect.any(Number),
      changeIds: [expect.any(Number)],
      row: { waiting: false, paysLoan: 'Lent to Riley', links: [{ kind: 'loan', name: 'Lent to Riley' }] },
    });
    // Undo takes the purchase out of it. The loan stays, with nothing on it.
    expect(await undoAction({ changeIds: made.ok ? made.changeIds : [], rowId: id })).toMatchObject({
      message: 'Undone. It is back in Review.',
      row: { waiting: true, paysLoan: null, links: [], loans: [{ name: 'Lent to Riley' }] },
    });
    const [loan] = (await open(id)).loans;
    expect(balance(loan?.id as number)).toBe(0);
    await savePartAction({ rowId: id, to: { kind: 'loan', itemId: loan?.id as number } });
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

describe('what answers a purchase that waits', () => {
  it('a split, a loan and a transfer do, each with its change and the time; a payment of a bill does not', async () => {
    const loan = addItem('loan', 'Car loan', { currentBalanceCents: 500_000 });
    const hydro = addItem('bill', 'Hydro');
    const due = addInstallment({ itemId: hydro, dueDate: '2026-03-12', amountCents: 9_000 });
    const [lent, moved, paid, both] = [1, 2, 3, 4].map(() => h.add('CORNER BISTRO', -9_000)) as [number, number, number, number];
    const at = '2026-03-10T14:00:00.000Z';
    const change = [expect.any(Number)];
    expect(await savePartAction({ rowId: lent, to: { kind: 'loan', itemId: loan } })).toMatchObject({ at, changeIds: change, row: { waiting: false, paysLoan: 'Car loan' } });
    const toTransfer = await saveRowAction({ rowId: moved, kind: 'transfer' });
    expect(toTransfer).toMatchObject({ at, changeIds: change, row: { waiting: false, transfer: true } });
    expect(await savePartAction({ rowId: paid, to: { kind: 'bill', itemId: hydro, installmentId: due } })).toMatchObject({
      row: { waiting: true, paysLoan: null, links: [{ name: 'Hydro' }] },
    });

    const form = new FormData();
    form.set('txnId', String(both));
    form.set('parts', JSON.stringify([h.category('Groceries'), h.category('Gifts')].map((categoryId) => ({ categoryId, amountCents: -4_500 }))));
    const split = await saveSplitsAction({}, form);
    expect(split).toMatchObject({ at, changeIds: change });
    expect(await open(both)).toMatchObject({ waiting: false, parts: [{}, {}] });
    // Another purchase there is filed after it. Undo is still only about this one.
    await saveRowAction({ rowId: h.add('CORNER BISTRO'), categoryId: h.category('Restaurants') });
    expect(await undoAction({ changeIds: split.changeIds ?? [], rowId: both })).toMatchObject({ message: 'Undone. It is back in Review.', row: { waiting: true, parts: [] } });
    expect(await undoAction({ changeIds: toTransfer.ok ? toTransfer.changeIds : [], rowId: moved })).toMatchObject({ message: 'Undone. It is back in Review.' });
  });

  it('a loan on a purchase that has a category says nothing about how it was filed', async () => {
    const loan = addItem('loan', 'Car loan', { currentBalanceCents: 500_000 });
    const id = h.add('MAPLE AUTO FIN', -9_000, { categoryId: h.category('Gifts'), source: 'manual' });
    const done = await savePartAction({ rowId: id, to: { kind: 'loan', itemId: loan } });
    expect(done).toMatchObject({ row: { paysLoan: null, links: [{ name: 'Car loan' }] } });
    expect(await undoAction({ changeIds: done.ok ? done.changeIds : [], rowId: id })).toMatchObject({ message: 'Undone.' });
  });

  it('the person picked first goes with a category, a loan, a new loan and a split, and refuses somebody who is not here', async () => {
    const loan = addItem('loan', 'Car loan', { currentBalanceCents: 500_000 });
    const [gifts, groceries] = [h.category('Gifts'), h.category('Groceries')];
    const split = async (rowId: number, personId: number) => {
      const form = new FormData();
      const parts = [
        { categoryId: gifts, amountCents: -500 },
        { categoryId: groceries, amountCents: -400 },
      ];
      for (const [name, value] of Object.entries({ txnId: rowId, parts: JSON.stringify(parts), personId })) form.set(name, String(value));
      const { error, changeIds } = await saveSplitsAction({}, form);
      return { ok: error === undefined, changeIds: changeIds ?? [] };
    };
    const answers = [
      (rowId: number, personId: number) => saveRowAction({ rowId, categoryId: gifts, personId }),
      (rowId: number, personId: number) => saveRowAction({ rowId, kind: 'transfer', personId }),
      (rowId: number, personId: number) => savePartAction({ rowId, to: { kind: 'loan', itemId: loan }, personId }),
      (rowId: number, personId: number) => newLoanAction({ rowId, name: 'Lunches', direction: 'lent', personId }),
      split,
    ];
    for (const answer of answers) {
      const rowId = h.add('CORNER BISTRO', -900);
      const before = [h.row(rowId), balance(loan)];
      expect(await answer(rowId, 99_999)).toMatchObject({ ok: false });
      expect([h.row(rowId), balance(loan)]).toEqual(before);
      const done = await answer(rowId, h.sam.id);
      expect(done).toMatchObject({ ok: true, changeIds: [expect.any(Number)] });
      expect(h.row(rowId).person).toBe(h.sam.id);
      expect(await undoAction({ changeIds: 'changeIds' in done ? done.changeIds : [], rowId })).toMatchObject({ message: 'Undone. It is back in Review.' });
      expect([h.row(rowId), balance(loan)]).toEqual(before);
    }
  });
});

describe('"Is it a bill?"', () => {
  const [FIRST, SECOND] = ['STREAMBOX *AB1CD2EF3', 'STREAMBOX *GH4JK5LM6'];
  const listed = () => billsOverview({ today: '2026-03-10', viewer: h.alex }).everyMonth.map((bill) => bill.name);

  it('answers for the store under every spelling, moves nothing on the purchase, and Undo leaves no answer', async () => {
    const [a, b] = [h.add(FIRST, -1899), h.add(SECOND, -1899, { date: '2026-02-09' })];
    expect(await open(a)).toMatchObject({ bill: 'unset', waiting: true });
    const rows = h.rows();
    const done = await saveBillMarkAction({ rowId: a, mark: 'recurring' });
    expect(done).toMatchObject({ ok: true, message: 'Saved. STREAMBOX is now under Bills.', row: { bill: 'recurring', waiting: true } });
    expect(h.rows()).toEqual(rows);
    expect((await open(b)).bill).toBe('recurring');
    expect(listed()).toEqual(['STREAMBOX']);
    expect(await undoAction({ changeIds: done.ok ? done.changeIds : [], rowId: a })).toMatchObject({ message: 'Undone.', row: { bill: 'unset' } });
    expect(h.rules()).toEqual([]);
  });

  it('puts the answer before it back', async () => {
    const id = h.add(FIRST, -1899);
    setBillMark({ viewer: h.alex, text: FIRST, mark: 'recurring', label: 'kept', at: AT });
    const no = await saveBillMarkAction({ rowId: id, mark: 'not_recurring' });
    expect(no).toMatchObject({ message: 'Saved. STREAMBOX is not counted as a bill.', row: { bill: 'not_recurring' } });
    expect(listed()).toEqual([]);
    expect(await undoAction({ changeIds: no.ok ? no.changeIds : [], rowId: id })).toMatchObject({ row: { bill: 'recurring' } });
    expect(listed()).toEqual(['STREAMBOX']);
  });

  it('uses the name the panel shows', async () => {
    const id = h.add(FIRST, -1899);
    upsertRenameRule({ pattern: FIRST, matchType: 'exact', renameTo: 'Film Club', userId: h.alex.id, actorRole: 'admin', at: AT });
    expect(await saveBillMarkAction({ rowId: id, mark: 'recurring' })).toMatchObject({ message: 'Saved. Film Club is now under Bills.' });
  });

  it('is not asked, and not taken, where it makes no sense', async () => {
    const hydro = addItem('bill', 'Hydro');
    const due = addInstallment({ itemId: hydro, dueDate: '2026-03-12', amountCents: 9_000 });
    const paid = h.add('CITY SERVICES', -9_000);
    await savePartAction({ rowId: paid, to: { kind: 'bill', itemId: hydro, installmentId: due } });
    // The store's name says it is the bill that is typed in, though nobody tied the two.
    for (const date of ['2026-01-12', '2026-02-12', '2026-03-09']) h.add('CITY HYDRO', -8_990, { date });
    const byName = h.add('CITY HYDRO', -8_990, { date: '2025-12-12' });
    addInstallment({ itemId: hydro, dueDate: '2026-04-12', amountCents: 9_000 });
    for (const id of [h.add('TO SAVINGS', -900, { isTransfer: true }), h.add('PAYROLL', 90_000), h.add('', -900), paid, byName]) {
      expect(await open(id)).toMatchObject({ bill: null });
      expect(await saveBillMarkAction({ rowId: id, mark: 'recurring' })).toMatchObject({ ok: false });
    }
    expect(await saveBillMarkAction({ rowId: 99_999, mark: 'recurring' })).toMatchObject({ ok: false });
    expect(h.rules()).toEqual([]);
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
    expect((await open(mine)).bill).toBe('unset');
    const loan = addItem('loan', 'Bike loan', { currentBalanceCents: 5_000, ownerUserId: riley.id });
    as(riley, 'Riley');
    const done = await saveRowAction({ rowId: mine, categoryId: category('Gifts') });
    expect(done).toMatchObject({ ok: true, row: { categoryId: category('Gifts'), store: null, bill: null, paysLoan: null } });
    // It waits again, but not anywhere they can see.
    expect(await undoAction({ changeIds: done.ok ? done.changeIds : [], rowId: mine })).toMatchObject({ ok: true, message: 'Undone.', row: { waiting: true } });
    expect(await saveRowAction({ rowId: mine, categoryId: category('Gifts') })).toMatchObject({ ok: true });
    expect(await saveRowAction({ rowId: mine, note: 'lunch' })).toMatchObject({ ok: true });
    expect(await undoAction({ changeIds: done.ok ? done.changeIds : [], rowId: mine })).toMatchObject({ ok: false });
    expect(rules()).toEqual([]);

    const before = h.state();
    const refused = [
      await saveRowAction({ rowId: mine, personId: null }),
      await saveRowAction({ rowId: mine, kind: 'transfer' }),
      await saveNextTimeAction({ rowId: mine, nextTime: { mode: 'ask' } }),
      await keepFilingAction(mine),
      await saveBillMarkAction({ rowId: mine, mark: 'recurring' }),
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
