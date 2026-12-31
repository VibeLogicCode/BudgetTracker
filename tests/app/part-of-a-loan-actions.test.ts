import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addItem } from '../helpers/items';
import { household, type Household } from '../helpers/ledger';
import type { SessionUser } from '@/lib/auth/session';
import { SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { listCategories } from '@/lib/categories';
import { recentChanges } from '@/lib/changes';
import { addRateChange, listLoanSummaries } from '@/lib/loans';
import { getSplits, setTransactionSplits } from '@/lib/splits';
import { addInstallment } from '@/lib/warranty/installments';
import { LOAN_PART_CATEGORY_ERROR } from '@/lib/warranty/constants';

let currentUser: SessionUser;
vi.mock('@/lib/auth/session', async (original) => ({
  ...(await original<typeof import('@/lib/auth/session')>()),
  requireUser: async () => currentUser,
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

import { saveSplitsAction } from '@/app/(app)/transactions/actions';
import { loadAll } from '@/app/(app)/transactions/all-data';
import { fileReviewAction, undoReviewAction } from '@/app/(app)/transactions/review/review-actions';
import { loadReview } from '@/app/(app)/transactions/review/load-review';
import { loadPanelAction, saveNextTimeAction, savePartAction, saveRowAction, saveRowsAction, undoAction } from '@/app/(app)/transactions/row-actions';
import type { PanelData, RowSaved } from '@/app/(app)/transactions/row-types';

/** Part of a transaction on a loan, as the screens save it. Every name and figure is invented. */
const AT = new Date('2026-03-10T14:00:00.000Z');
let h: Household;
let minute: number;

const as = (viewer: Viewer, name: string) => {
  currentUser = { ...viewer, name, username: name.toLowerCase() };
};
beforeEach(() => {
  vi.useFakeTimers({ now: AT, toFake: ['Date'] });
  h = household();
  minute = 0;
  as(h.alex, 'Alex');
});
afterEach(() => {
  h.t.cleanup();
  vi.useRealTimers();
});

const loan = (name: string, loanDirection: 'owed' | 'lent', currentBalanceCents = 50_000) =>
  addItem('loan', { name, ownerUserId: h.alex.id, loanDirection, currentBalanceCents, balanceUpdatedAt: '2026-01-05T12:00:00.000Z', balanceAsOfDate: '2026-01-05' });
const balance = (itemId: number) =>
  (h.t.sqlite.prepare('select current_balance_cents as cents from warranty_items where id = ?').get(itemId) as { cents: number }).cents;
const deposit = (over: Parameters<Household['add']>[2] = {}) => h.add('ACME TOOLS INC', 222_000, { person: h.alex.id, ...over });

async function open(rowId: number): Promise<PanelData> {
  const loaded = await loadPanelAction(rowId);
  if ('error' in loaded) throw new Error(loaded.error);
  return loaded.row;
}
async function saved(sent: Promise<RowSaved>) {
  // Each press a moment after the last one, the way a person makes them.
  vi.setSystemTime(new Date(AT.getTime() + ++minute * 1000));
  const done = await sent;
  if (!done.ok) throw new Error(done.error);
  return { ...done, row: done.row as PanelData, changeId: done.changeIds[0] as number };
}
const refusal = async (sent: Promise<RowSaved>) => {
  const done = await sent;
  return done.ok ? null : done.error;
};
const onLoan = (rowId: number, itemId: number, amountCents?: number) =>
  savePartAction({ rowId, to: { kind: 'loan', itemId, ...(amountCents === undefined ? {} : { amountCents }) } });
async function split(rowId: number, parts: unknown[]) {
  const form = new FormData();
  form.set('txnId', String(rowId));
  form.set('parts', JSON.stringify(parts));
  return saveSplitsAction({}, form);
}
/** Everything a save here can move. Rows that are written again get new ids, which say nothing. */
const state = () => ({
  rows: h.rows(),
  rules: h.rules(),
  parts: h.t.sqlite.prepare('select txn_id, category_id, amount_cents, note, person_set, attributed_user_id, loan_item_id from transaction_splits order by txn_id, amount_cents, loan_item_id').all(),
  payments: h.t.sqlite.prepare('select txn_id, item_id, amount_cents, applied_cents, source from loan_payments order by txn_id, item_id').all(),
  balances: h.t.sqlite.prepare('select id, current_balance_cents from warranty_items order by id').all(),
});
const list = (viewer: Viewer) =>
  loadAll({ viewer, query: { tab: 'all' }, range: null, today: '2026-03-10', names: { accounts: [], categories: listCategories({ includeArchived: true }), people: [] } });

describe('the short way', () => {
  it('links whole at once, then takes only part of it, and the rest waits for its own category', async () => {
    const work = loan('Work expenses', 'lent');
    const id = deposit();
    const whole = await saved(onLoan(id, work));
    expect(whole.row).toMatchObject({
      waiting: false,
      paysLoan: 'Work expenses',
      links: [{ name: 'Work expenses', cents: 222_000, owedCents: 50_000 }],
      divided: false,
      restCents: null,
      partly: null,
    });

    const part = await saved(onLoan(id, work, 12_000));
    expect(part.message).toBe('Saved. $120.00 came off what they owe.');
    expect(part.row).toMatchObject({
      name: 'ACME TOOLS INC',
      waiting: true,
      paysLoan: null,
      filedBy: 'Waiting in Review',
      links: [{ name: 'Work expenses', cents: 12_000 }],
      divided: false,
      restCents: 210_000,
      partly: '$120.00 on Work expenses',
    });
    expect(balance(work)).toBe(38_000);
    expect(list(h.alex).rows).toMatchObject([{ instead: null, waiting: true, amountCents: 222_000, wholeCents: null }]);

    const answered = await saved(saveRowAction({ rowId: id, categoryId: h.category('Salary') }));
    expect(answered.row).toMatchObject({ waiting: false, filedBy: 'Filed by hand', categoryId: h.category('Salary'), partly: '$120.00 on Work expenses' });
    expect(list(h.alex).rows).toMatchObject([{ instead: null, waiting: false, categoryId: h.category('Salary') }]);
    expect(balance(work)).toBe(38_000);
    expect(recentChanges({ viewer: h.alex, now: new Date() }).map((change) => change.label)).toEqual([
      'ACME TOOLS INC: filed as Salary',
      'ACME TOOLS INC: $120.00 on Work expenses',
      'ACME TOOLS INC: part of Work expenses',
    ]);
  });

  it('says how much came off when the part is more than the loan was owed', async () => {
    const work = loan('Work expenses', 'lent', 5_000);
    const done = await saved(onLoan(deposit(), work, 12_000));
    expect(done.message).toBe('Saved. $50.00 of the $120.00 came off, because that was all that was owed. The loan is paid off.');
    expect(balance(work)).toBe(0);
  });

  it('offers what was owing only when paying it back, and only when that is part of the transaction', async () => {
    const [work, car, big] = [loan('Work expenses', 'lent', 12_000), loan('Car loan', 'owed', 40_000), loan('Home loan', 'owed', 900_000)];
    const owed = async (rowId: number, itemId: number) => (await saved(onLoan(rowId, itemId))).row.links[0]?.owedCents;
    expect(await owed(deposit(), work)).toBe(12_000);
    expect(await owed(h.add('MAPLE AUTO FIN', -50_000), car)).toBe(40_000);
    expect(await owed(h.add('MAPLE TRUST', -50_000), big)).toBeNull();
    // Lending more is not paying anything back.
    expect(await owed(h.add('CORNER BISTRO', -50_000), work)).toBeNull();
  });

  it('refuses in words, and writes nothing', async () => {
    const [work, trip, hydro] = [loan('Work expenses', 'lent'), loan('Trip money', 'lent'), addItem('bill', { name: 'Hydro', ownerUserId: h.alex.id })];
    const [id, paid, divided] = [deposit(), h.add('CITY HYDRO', -9_000), h.add('CORNER BISTRO', -9_000)];
    const due = addInstallment({ itemId: hydro, dueDate: '2026-03-12', amountCents: 9_000 });
    await saved(savePartAction({ rowId: paid, to: { kind: 'bill', itemId: hydro, installmentId: due } }));
    setTransactionSplits({ txnId: divided, parts: [-4_000, -5_000].map((amountCents) => ({ categoryId: h.category('Gifts'), amountCents })), userId: h.alex.id });
    // Divided by hand and on a loan in full: no other loan takes a part of it, and it stays where it is.
    await saved(onLoan(divided, trip));
    const before = state();
    for (const wrong of [0, -12_000]) expect(await refusal(onLoan(id, work, wrong))).toBe('Enter an amount above zero.');
    expect(await refusal(onLoan(id, work, 222_001))).toBe('The whole transaction is $2,220.00. Enter that or less.');
    expect(await refusal(onLoan(id, work, 0.5))).toBe('Invalid request.');
    expect(await refusal(onLoan(paid, work, 1_000))).toBe('It already counts in full on Hydro. Unlink it there first.');
    expect(await refusal(onLoan(divided, work, 1_000))).toMatch(/^This one is split\./);
    expect(await refusal(onLoan(h.add('MAPLE AUTO FIN', -50_000), loan('Car loan', 'owed'), 40_000))).toBe(LOAN_PART_CATEGORY_ERROR);
    expect(state()).toMatchObject({ parts: before.parts, payments: before.payments });
  });

  it('does not take a category nobody has said yes to', async () => {
    const car = loan('Car loan', 'owed', 500_000);
    const waiting = [{ source: 'bayes' as const }, { source: 'rule' as const, newStore: true }];
    for (const over of waiting) {
      const id = h.add('MAPLE AUTO FIN', -50_000, { categoryId: h.category('Restaurants'), ...over });
      const before = state();
      expect(await refusal(onLoan(id, car, 40_000))).toBe(LOAN_PART_CATEGORY_ERROR);
      expect(state()).toMatchObject({ parts: before.parts, payments: before.payments });
    }
    // Pay that comes back from a loan needs none, whatever the rest is waiting for.
    const pay = h.add('ACME TOOLS INC', 222_000, { categoryId: h.category('Gifts'), source: 'bayes' });
    await saved(onLoan(pay, loan('Work expenses', 'lent'), 12_000));
  });

  it('keeps what a repayment was spent on when the rest is filed elsewhere', async () => {
    const car = loan('Car loan', 'owed', 500_000);
    const id = h.add('MAPLE AUTO FIN', -50_000, { categoryId: h.category('Gas'), source: 'manual' });
    await saved(onLoan(id, car, 40_000));
    const { row } = await saved(saveRowAction({ rowId: id, categoryId: h.category('Groceries') }));
    expect(row).toMatchObject({ categoryId: h.category('Groceries'), restCents: -10_000, parts: [{ loan: 'Car loan', categoryId: h.category('Gas'), amountCents: -40_000 }, { loan: null, categoryId: null }] });
  });
});

describe('another loan', () => {
  it('takes all of it over, and says which loan it left', async () => {
    const [work, trip] = [loan('Work expenses', 'lent', 300_000), loan('Trip money', 'lent', 400_000)];
    const id = deposit();
    await saved(onLoan(id, work));
    const before = state();
    const moved = await saved(onLoan(id, trip));
    expect(moved.message).toBe('Saved. It is now on Trip money instead of Work expenses. $2,220.00 came off what they owe.');
    expect(moved.row).toMatchObject({ name: 'Repayment from Trip money', links: [{ name: 'Trip money', cents: 222_000 }] });
    expect([balance(work), balance(trip)]).toEqual([300_000, 178_000]);
    expect(recentChanges({ viewer: h.alex, now: new Date() })[0]?.label).toBe('Repayment from Work expenses: moved from Work expenses to Trip money');
    await saved(undoAction({ changeIds: [moved.changeId], rowId: id }));
    expect(state()).toEqual(before);
  });

  it('takes part of it, and the first loan lets go of all of it', async () => {
    const [work, trip] = [loan('Work expenses', 'lent', 300_000), loan('Trip money', 'lent', 12_000)];
    const id = deposit();
    await saved(onLoan(id, work));
    const before = state();
    const moved = await saved(onLoan(id, trip, 12_000));
    expect(moved.message).toBe('Saved. It is now on Trip money instead of Work expenses. $120.00 came off, and the loan is paid off.');
    expect(moved.row).toMatchObject({ name: 'ACME TOOLS INC', waiting: true, partly: '$120.00 on Trip money', links: [{ name: 'Trip money', cents: 12_000 }] });
    expect([balance(work), balance(trip)]).toEqual([300_000, 0]);
    await saved(undoAction({ changeIds: [moved.changeId], rowId: id }));
    expect(state()).toEqual(before);
  });

  it('that cannot take the part leaves it whole on the first', async () => {
    const [car, home] = [loan('Car loan', 'owed', 500_000), loan('Home loan', 'owed', 900_000)];
    const id = h.add('MAPLE AUTO FIN', -50_000);
    await saved(onLoan(id, car));
    const before = state();
    expect(await refusal(onLoan(id, home, 40_000))).toBe(LOAN_PART_CATEGORY_ERROR);
    expect(await refusal(onLoan(id, home, 50_001))).toBe('The whole transaction is $500.00. Enter that or less.');
    expect(state()).toEqual(before);
  });

  it('for several at once: each leaves the loan it was on, none counts twice, and one Undo takes them all back', async () => {
    const [car, home] = [loan('Car loan', 'owed', 500_000), loan('Home loan', 'owed', 900_000)];
    const [on, free, there] = [1, 2, 3].map(() => h.add('MAPLE AUTO FIN', -10_000)) as [number, number, number];
    await saved(onLoan(on, car));
    await saved(onLoan(there, home));
    const before = state();
    vi.setSystemTime(new Date(AT.getTime() + 60_000));
    const done = await saveRowsAction({ rowIds: [on, free, there], loanId: home });
    if (!done.ok) throw new Error(done.error);
    expect(done.message).toBe('2 transactions changed, 1 left as it was');
    expect([balance(car), balance(home)]).toEqual([500_000, 870_000]);
    await saved(undoAction({ changeIds: done.changeIds, rowId: null }));
    expect(state()).toEqual(before);
  });
});

describe('what the panel knows of a loan before it is picked', () => {
  it('is all that is owed today, interest so far included', async () => {
    const car = loan('Car loan', 'owed', 40_000);
    addRateChange({ itemId: car, effectiveFrom: '2026-01-05', rateBps: 1_200, basis: 'apr_daily', actorUserId: h.alex.id, at: AT });
    const id = h.add('MAPLE AUTO FIN', -50_000);
    const [known] = (await open(id)).loans;
    const today = listLoanSummaries('2026-03-10', h.alex)[0];
    expect(known).toEqual({ id: car, name: 'Car loan', direction: 'owed', owingCents: today?.owingTodayCents });
    expect(today?.accruedCents).toBeGreaterThan(0);
    // Once it is on the loan, that much is offered as the part of it.
    const put = await saved(onLoan(id, car));
    expect(put.row.links).toMatchObject([{ cents: 50_000, owedCents: Number(/\$([\d.]+) of the/.exec(put.message)?.[1]?.replace('.', '')) }]);
  });
});

describe('Undo', () => {
  /** One of everything that can be done to it, in the order a person would. */
  const presses = (id: number, work: number) => [
    () => onLoan(id, work),
    () => onLoan(id, work, 12_000),
    () => saveRowAction({ rowId: id, categoryId: h.category('Salary') }),
    () => onLoan(id, work, 15_000),
    () => saveNextTimeAction({ rowId: id, nextTime: { mode: 'ask' } }),
    () => savePartAction({ rowId: id, to: { kind: 'unlink', itemId: work } }),
    () => onLoan(id, work, 12_000),
  ];

  it('takes every press back to what was there before it, newest first', async () => {
    const work = loan('Work expenses', 'lent');
    const id = deposit();
    const seen: ReturnType<typeof state>[] = [];
    const done: number[] = [];
    for (const press of presses(id, work)) {
      seen.push(state());
      done.push((await saved(press())).changeId);
    }
    expect(balance(work)).toBe(38_000);
    for (const [n, changeId] of [...done.entries()].reverse()) {
      await saved(undoAction({ changeIds: [changeId], rowId: id }));
      expect(state(), `press ${n}`).toEqual(seen[n]);
    }
  });

  it.each([[[2, 0]], [[4, 1, 0]], [[0]], [[5, 3, 2, 0]], [[1, 0]]])('in the order %j, with what stands on each, ends where it began', async (order) => {
    const work = loan('Work expenses', 'lent');
    const id = deposit();
    const before = state();
    const done: number[] = [];
    for (const press of presses(id, work)) done.push((await saved(press())).changeId);
    // What the store does next time is its own change: nothing on the purchase stands on it.
    const undone = new Set<number>();
    for (const n of [...order, 4]) {
      const changeId = done[n] as number;
      if (undone.has(changeId)) continue;
      const taken = await undoReviewAction({ changeIds: [changeId], withLater: true });
      if (taken.error !== undefined) throw new Error(taken.error);
      for (const one of taken.undone) undone.add(one);
    }
    const after = state();
    // The person's first answer for the store goes with the filing it came from.
    expect({ ...after, rules: [] }).toEqual({ ...before, rules: [] });
    expect(balance(work)).toBe(50_000);
  });
});

describe('the dialog way', () => {
  it('puts parts on loans, two on one loan as one payment, and asks what a repayment was spent on', async () => {
    const [work, car] = [loan('Work expenses', 'lent'), loan('Car loan', 'owed', 500_000)];
    const id = deposit({ categoryId: h.category('Salary'), source: 'manual' });
    const done = await split(id, [
      { categoryId: null, loanItemId: work, amountCents: 12_000 },
      { categoryId: h.category('Salary'), amountCents: 210_000 },
    ]);
    expect(done).toMatchObject({ message: 'Split saved.' });
    expect(balance(work)).toBe(38_000);
    expect(await open(id)).toMatchObject({
      divided: true,
      restCents: null,
      partly: null,
      waiting: false,
      filedBy: 'Split into 2 parts',
      parts: [{ loan: 'Work expenses' }, { loan: null, categoryId: h.category('Salary') }],
      links: [{ name: 'Work expenses', cents: 12_000 }],
    });
    expect(list(h.alex).rows).toMatchObject([{ instead: 'Split' }]);
    await saved(undoAction({ changeIds: done.changeIds as number[], rowId: id }));
    expect([balance(work), getSplits(id)]).toEqual([50_000, []]);

    const spent = h.add('MAPLE AUTO FIN', -50_000);
    const parts = [30_000, 10_000].map((cents) => ({ categoryId: h.category('Gas'), loanItemId: car, amountCents: -cents }));
    const rest = { categoryId: h.category('Groceries'), amountCents: -10_000 };
    expect(await split(spent, [{ ...parts[0], categoryId: null }, parts[1], rest])).toEqual({ error: LOAN_PART_CATEGORY_ERROR });
    expect(await split(spent, [...parts, { categoryId: null, amountCents: -10_000 }])).toEqual({ error: 'Invalid split parts.' });
    expect(getSplits(spent)).toEqual([]);
    await split(spent, [...parts, rest]);
    expect(balance(car)).toBe(460_000);
    expect((await open(spent)).links).toMatchObject([{ name: 'Car loan', cents: 40_000 }]);
  });

  it('what leaves its loan with nothing of its own to say waits in Review, and any screen can answer it', async () => {
    const [work, trip] = [loan('Work expenses', 'lent'), loan('Trip money', 'lent')];
    const id = deposit();
    await split(id, [
      { categoryId: null, loanItemId: work, amountCents: 12_000 },
      { categoryId: null, loanItemId: trip, amountCents: 5_000 },
      { categoryId: h.category('Salary'), amountCents: 205_000 },
    ]);
    const { row } = await saved(savePartAction({ rowId: id, to: { kind: 'unlink', itemId: work } }));
    expect(row).toMatchObject({ divided: true, waiting: true, restCents: 12_000, partly: '$2,100.00 in other parts' });
    expect(list(h.alex).rows).toMatchObject([{ instead: null, waiting: true }]);
    expect(loadReview(h.alex, new Date()).check.flatMap((line) => line.rows)).toMatchObject([{ id, partly: '$2,100.00 in other parts' }]);
    const answered = await saved(saveRowAction({ rowId: id, categoryId: h.category('Gifts') }));
    expect(answered.row).toMatchObject({ waiting: false, filedBy: 'Split into 3 parts', restCents: 12_000 });
    expect(list(h.alex).rows).toMatchObject([{ instead: 'Split' }]);
  });
});

describe('Review', () => {
  it('lists it with what has its answer already, files the rest, and Undo has it wait again', async () => {
    const work = loan('Work expenses', 'lent');
    const id = deposit();
    await saved(onLoan(id, work, 12_000));
    const before = state();
    const [line] = loadReview(h.alex, new Date()).check;
    expect(line).toMatchObject({ name: 'ACME TOOLS INC', totalCents: 222_000, rows: [{ id, amountCents: 222_000, partly: '$120.00 on Work expenses' }] });

    vi.setSystemTime(new Date(AT.getTime() + 60_000));
    const filed = await fileReviewAction({ items: [{ rowIds: [id], categoryId: h.category('Salary'), nextTime: 'file' }] });
    if (filed.error !== undefined) throw new Error(filed.error);
    expect(await open(id)).toMatchObject({ waiting: false, categoryId: h.category('Salary'), partly: '$120.00 on Work expenses' });
    expect(balance(work)).toBe(38_000);
    await undoReviewAction({ changeIds: filed.changes.map((change) => change.changeId), withLater: false });
    expect({ ...state(), rules: [] }).toEqual({ ...before, rules: [] });
  });
});

describe('a member who sees only their own', () => {
  it('reads no loan’s name, files the rest of their own, and changes no loan', async () => {
    const work = loan('Work expenses', 'lent');
    const id = h.add('ACME TOOLS INC', 222_000, { person: h.riley.id });
    await saved(onLoan(id, work, 12_000));
    as(h.riley, 'Riley');
    const row = await open(id);
    expect(JSON.stringify([row, list(h.riley)])).not.toContain('Work expenses');
    expect(row).toMatchObject({ divided: false, restCents: 210_000, partly: '$120.00 on a loan', links: [], loans: [], parts: [{ loan: 'A loan' }, { loan: null }] });
    const { row: after } = await saved(saveRowAction({ rowId: id, categoryId: h.category('Salary') }));
    expect(after).toMatchObject({ waiting: false, categoryId: h.category('Salary') });
    expect(await refusal(onLoan(id, work, 15_000))).toBe(SELF_ONLY_ERROR);
    expect(await split(id, [])).toEqual({ error: SELF_ONLY_ERROR });
    expect(balance(work)).toBe(38_000);
  });

  it('of a split with a person on each part, reads only their part and none of the others’ amounts', async () => {
    const work = loan('Work expenses', 'lent');
    const mine = h.add('CORNER BISTRO', -9_000, { person: h.riley.id, categoryId: h.category('Restaurants'), source: 'manual' });
    const shared = h.add('GREEN GROCER', -8_000, { person: h.sam.id, categoryId: h.category('Groceries'), source: 'manual' });
    await split(mine, [
      { categoryId: null, loanItemId: work, amountCents: -1_111, person: h.sam.id },
      { categoryId: h.category('Restaurants'), amountCents: -7_889 },
    ]);
    await split(shared, [
      { categoryId: null, loanItemId: work, amountCents: -2_222, person: h.riley.id },
      { categoryId: h.category('Groceries'), amountCents: -5_778 },
    ]);
    as(h.riley, 'Riley');
    const row = await open(mine);
    const all = list(h.riley);
    const read = JSON.stringify([row, all]);
    for (const secret of ['Work expenses', '1111', '11.11', '5778', '57.78', '8000']) expect(read).not.toContain(secret);
    expect(row.parts).toMatchObject([{ categoryId: h.category('Restaurants'), amountCents: -7_889 }]);
    expect(all.rows.map((one) => [one.name, one.amountCents, one.instead])).toEqual(
      expect.arrayContaining([
        ['CORNER BISTRO', -7_889, 'Split'],
        ['GREEN GROCER', -2_222, 'A loan'],
      ]),
    );
    // Sam reads both, whole.
    as(h.sam, 'Sam');
    expect((await open(mine)).links).toMatchObject([{ name: 'Work expenses', cents: 1_111 }]);
  });
});
