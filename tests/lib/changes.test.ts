import { afterEach, describe, expect, it } from 'vitest';
import { household, type Household } from '../helpers/ledger';
import { listAudit } from '@/lib/audit';
import { NOT_YOURS_ERROR, type Viewer } from '@/lib/auth/viewer';
import { setBillMark } from '@/lib/categorize/bill-marks';
import { upsertRenameRule } from '@/lib/categorize/engine';
import { setNextTime } from '@/lib/categorize/next-time';
import {
  captureBefore,
  CHANGE_KEEP_DAYS,
  purgeChanges,
  recentChanges,
  recordChange,
  undoBatch,
  undoChange,
  undoChanges,
  UNDO_EXPIRED_ERROR,
  UNDO_MAX_ROWS,
  UNDO_NOTHING_ERROR,
  UNDO_STALE_ERROR,
} from '@/lib/changes';
import {
  assignTransactionToBill,
  assignTransactionToLoan,
  createLoanFromTransaction,
  reverseLoanLinksForTransactions,
  saveLoanRule,
  setLoanAnchor,
  unlinkItemTransaction,
} from '@/lib/loans';
import { fileReview } from '@/lib/review';
import { editRows, type RowEdit } from '@/lib/row-edits';
import { setTransactionSplits } from '@/lib/splits';
import { bulkSetAttribution, bulkSetNotes } from '@/lib/transactions';
import { addInstallment } from '@/lib/warranty/installments';
import { createWarrantyItem, type WarrantyInput } from '@/lib/warranty/items';
import { createItemType, listItemTypes } from '@/lib/warranty/types';

let h: Household | null = null;
afterEach(() => {
  h?.t.cleanup();
  h = null;
});
const start = () => (h = household());
const AT = new Date('2026-03-10T14:00:00.000Z');
const minutes = (n: number) => new Date(AT.getTime() + n * 60_000);
const SOON = minutes(5);

function edit(viewer: Viewer, rowIds: number[], change: RowEdit, at = AT): number {
  const result = editRows({ viewer, rowIds, edit: change, at });
  if (!result.ok || result.changeId === null) throw new Error('fixture');
  return result.changeId;
}

describe('undoing changes', () => {
  it('two changes to different rows undo in either order', () => {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      const { t, alex, add, state, category } = start();
      const [a, b] = [add('CORNER BISTRO'), add('LAKE OUTFITTERS')];
      const [restaurants, shopping] = [category('Restaurants'), category('Shopping')];
      // Both categories have seen something before, so their totals rows were there already.
      for (const categoryId of [restaurants, shopping]) add('ELSEWHERE', -100, { categoryId, source: 'manual' });
      t.sqlite.prepare('insert into bayes_category_totals (category_id, doc_count, token_total) values (?, 1, 1), (?, 1, 1)').run(restaurants, shopping);
      const before = state();
      const ids = [
        edit(alex, [a], { categoryId: restaurants }),
        edit(alex, [b], { categoryId: shopping, note: 'tent' }),
      ];
      for (const n of order) expect(undoChange({ viewer: alex, changeId: ids[n] as number, now: SOON })).toMatchObject({ ok: true, rows: 1 });
      expect(state()).toEqual(before);
      t.cleanup();
    }
  });

  it('refuses the older of two changes to one row, writing nothing, and withLater takes both back', () => {
    const { alex, sam, add, state, category } = start();
    const id = add('CORNER BISTRO');
    const before = state();
    const filed = edit(alex, [id], { categoryId: category('Restaurants') });
    edit(alex, [id], { personId: sam.id });
    const after = state();
    expect(undoChange({ viewer: alex, changeId: filed, now: SOON })).toEqual({ ok: false, error: UNDO_STALE_ERROR });
    expect(state()).toEqual(after);
    expect(recentChanges({ viewer: alex, now: SOON }).map((change) => change.undoable)).toEqual([true, false]);

    expect(undoChange({ viewer: alex, changeId: filed, now: SOON, withLater: true })).toMatchObject({ ok: true, rows: 1 });
    expect(state()).toEqual(before);
    expect(recentChanges({ viewer: alex, now: SOON }).map((change) => change.undone)).toEqual([true, true]);
  });

  it('refuses the older change once a newer one decided what the same store does next time', () => {
    const { alex, add, state, category } = start();
    const [a, b] = [add('CORNER BISTRO'), add('CORNER BISTRO')];
    const restaurants = category('Restaurants');
    const older = edit(alex, [a], { categoryId: restaurants });
    const newer = fileReview({ viewer: alex, items: [{ rowIds: [b], categoryId: restaurants, nextTime: 'file' }], at: AT });
    if (!newer.ok) throw new Error('fixture');
    const after = state();
    expect(undoChange({ viewer: alex, changeId: older, now: SOON })).toEqual({ ok: false, error: UNDO_STALE_ERROR });
    expect(state()).toEqual(after);
    expect(undoChange({ viewer: alex, changeId: newer.changeIds[0] as number, now: SOON }).ok).toBe(true);
    expect(undoChange({ viewer: alex, changeId: older, now: SOON }).ok).toBe(true);
  });

  it("counts another person's newer change as standing in the way, and withLater does not reach over it", () => {
    const { alex, sam, add, state, category } = start();
    const id = add('CORNER BISTRO');
    const older = edit(alex, [id], { categoryId: category('Restaurants') });
    edit(sam, [id], { note: 'birthday' });
    const after = state();
    expect(undoChange({ viewer: alex, changeId: older, now: SOON })).toEqual({ ok: false, error: UNDO_STALE_ERROR });
    expect(undoChange({ viewer: alex, changeId: older, now: SOON, withLater: true })).toEqual({ ok: false, error: NOT_YOURS_ERROR });
    expect(state()).toEqual(after);
  });

  it('works at exactly 15 minutes and is refused after', () => {
    const { alex, add, state, category } = start();
    const [a, b] = [add('CORNER BISTRO'), add('LAKE OUTFITTERS')];
    const [first, second] = [edit(alex, [a], { categoryId: category('Restaurants') }), edit(alex, [b], { categoryId: category('Shopping') })];
    expect(undoChange({ viewer: alex, changeId: first, now: minutes(15) }).ok).toBe(true);
    const after = state();
    expect(undoChange({ viewer: alex, changeId: second, now: new Date(minutes(15).getTime() + 1) })).toEqual({ ok: false, error: UNDO_EXPIRED_ERROR });
    expect(state()).toEqual(after);
  });

  it("never touches another person's change, and says nothing to undo for one that is gone or undone", () => {
    const { alex, sam, add, state, category } = start();
    const id = edit(alex, [add('CORNER BISTRO')], { categoryId: category('Restaurants') });
    const after = state();
    expect(undoChange({ viewer: sam, changeId: id, now: SOON })).toEqual({ ok: false, error: NOT_YOURS_ERROR });
    expect(state()).toEqual(after);
    expect(undoChange({ viewer: alex, changeId: id, now: SOON }).ok).toBe(true);
    expect(undoChange({ viewer: alex, changeId: id, now: SOON })).toEqual({ ok: false, error: UNDO_NOTHING_ERROR });
    expect(undoChange({ viewer: alex, changeId: 99999, now: SOON })).toEqual({ ok: false, error: UNDO_NOTHING_ERROR });
  });

  it('a batch is undone whole or not at all, and only by the person who made it', () => {
    const { alex, sam, add, state, category } = start();
    const [a, b] = [add('CORNER BISTRO'), add('LAKE OUTFITTERS')];
    const filed = fileReview({
      viewer: alex,
      items: [
        { rowIds: [a], categoryId: category('Restaurants'), nextTime: 'file' },
        { rowIds: [b], categoryId: category('Shopping'), nextTime: 'file' },
      ],
      at: AT,
    });
    if (!filed.ok) throw new Error('fixture');
    expect(undoBatch({ viewer: sam, batchId: filed.batchId, now: SOON })).toEqual({ ok: false, error: NOT_YOURS_ERROR });
    const note = edit(sam, [a], { note: 'x' });
    const after = state();
    expect(undoBatch({ viewer: alex, batchId: filed.batchId, now: SOON })).toEqual({ ok: false, error: UNDO_STALE_ERROR });
    expect(state()).toEqual(after);
    undoChange({ viewer: sam, changeId: note, now: SOON });
    expect(undoBatch({ viewer: alex, batchId: filed.batchId, now: SOON })).toMatchObject({ ok: true, rows: 2 });
    expect(undoBatch({ viewer: alex, batchId: filed.batchId, now: SOON })).toEqual({ ok: false, error: UNDO_NOTHING_ERROR });
    expect(listAudit().map((entry) => entry.detail)).toContain(
      'Undid: CORNER BISTRO: filed as Restaurants (and 1 more change, 2 rules removed)',
    );
  });

  it('puts back what a store did next time', () => {
    const { alex, rule, state, category } = start();
    rule('CORNER BISTRO', 'exact', 'category', { categoryId: category('Restaurants') });
    const before = state();
    const set = setNextTime({ viewer: alex, normalizedMerchant: 'CORNER BISTRO', nextTime: { mode: 'ask' }, at: AT });
    if (!set.ok || set.changeId === null) throw new Error('fixture');
    expect(undoChange({ viewer: alex, changeId: set.changeId, now: SOON })).toMatchObject({ ok: true, rows: 0 });
    expect(state()).toEqual(before);
  });

  it('puts back the second correction, the switch it set off included', () => {
    const { alex, rule, add, state, memories, category } = start();
    const [shopping, gifts] = [category('Shopping'), category('Gifts')];
    rule('LAKE OUTFITTERS', 'exact', 'category', { categoryId: shopping });
    const [a, b] = [1, 2].map(() => add('LAKE OUTFITTERS', -4200, { categoryId: shopping, source: 'rule' })) as [number, number];
    edit(alex, [a], { categoryId: gifts });
    const before = state();
    const second = edit(alex, [b], { categoryId: gifts });
    expect(memories()[0]?.kind).toBe('always_ask');
    expect(undoChange({ viewer: alex, changeId: second, now: SOON })).toMatchObject({ ok: true, rows: 1 });
    expect(state()).toEqual(before);
  });

  it('refuses when the row was split since', () => {
    const { t, alex, add, category } = start();
    const id = add('CORNER MARKET', -1000);
    const change = edit(alex, [id], { categoryId: category('Groceries') });
    t.sqlite
      .prepare("insert into transaction_splits (txn_id, category_id, amount_cents, created_at) values (?, ?, -400, '2026-03-10'), (?, ?, -600, '2026-03-10')")
      .run(id, category('Groceries'), id, category('Shopping'));
    expect(undoChange({ viewer: alex, changeId: change, now: SOON })).toEqual({ ok: false, error: UNDO_STALE_ERROR });
  });

  it('a later rename or note by hand is not in the way of undoing a category, and stays', () => {
    const { t, alex, add, row, category } = start();
    const id = add('CORNER BISTRO');
    const change = edit(alex, [id], { categoryId: category('Restaurants') });
    t.sqlite.prepare("update transactions set display_description = 'Bistro', display_source = 'rename' where id = ?").run(id);
    bulkSetNotes([id], 'lunch');
    expect(undoChange({ viewer: alex, changeId: change, now: SOON }).ok).toBe(true);
    expect(row(id)).toMatchObject({ categoryId: null, source: 'none', notes: 'lunch' });
  });

  it('takes a bill payment the filing matched off the bill again', () => {
    const { t, alex, add, state, category } = start();
    const type = t.sqlite
      .prepare("insert into warranty_item_types (name, is_subscription, kind, created_at) values ('Utility bill', 0, 'bill', '2026-01-01') returning id")
      .get() as { id: number };
    const bill = t.sqlite
      .prepare(
        `insert into warranty_items (name, purchase_date, is_lifetime, owner_user_id, type_id, created_at, updated_at)
         values ('Hydro', '2026-01-01', 0, ?, ?, '2026-01-01', '2026-01-01') returning id`,
      )
      .get(alex.id, type.id) as { id: number };
    t.sqlite
      .prepare("insert into bill_installments (item_id, due_date, amount_cents, created_at) values (?, '2026-03-12', 8000, '2026-01-01')")
      .run(bill.id);
    saveLoanRule({ itemId: bill.id, merchantContains: 'MAPLE HYDRO', accountId: null, enabled: true, at: AT });
    const paid = () => t.sqlite.prepare('select paid_txn_id as txn, paid_at as at from bill_installments').get();
    const id = add('MAPLE HYDRO', -8000);
    const before = state();
    const filed = fileReview({ viewer: alex, items: [{ rowIds: [id], categoryId: category('Utilities'), nextTime: 'file' }], at: AT });
    if (!filed.ok) throw new Error('fixture');
    expect(paid()).toMatchObject({ txn: id });
    expect(undoBatch({ viewer: alex, batchId: filed.batchId, now: SOON })).toMatchObject({ ok: true, rows: 1 });
    expect(paid()).toEqual({ txn: null, at: null });
    expect(state()).toEqual(before);
  });
});

describe('undoing payments and splits', () => {
  const addItem = (kind: 'loan' | 'bill', over: Partial<WarrantyInput> & { name: string; ownerUserId: number }) =>
    createWarrantyItem({
      vendor: null,
      model: null,
      serial: null,
      purchaseDate: '2026-01-05',
      warrantyMonths: null,
      isLifetime: false,
      priceCents: null,
      transactionId: null,
      typeId: (listItemTypes().find((type) => type.kind === kind) ?? createItemType(`A ${kind}`, kind)).id,
      notes: null,
      ...over,
    });
  const carLoan = (alex: Viewer) =>
    addItem('loan', { name: 'Car loan', ownerUserId: alex.id, currentBalanceCents: 900_000, balanceUpdatedAt: '2026-03-01T09:00:00.000Z', loanDirection: 'owed' });
  const change = (viewer: Viewer, rowId: number, label: string, write: () => void, at = AT) => {
    const before = captureBefore({ rowIds: [rowId] });
    write();
    return recordChange({ userId: viewer.id, kind: 'part', label, before, at }) as number;
  };
  const world = (t: Household['t']) => ({
    links: t.sqlite.prepare('select txn_id as txn, item_id as item, source from loan_payments order by txn_id, item_id').all(),
    balances: t.sqlite.prepare('select id, current_balance_cents as cents from warranty_items order by id').all(),
    paid: t.sqlite.prepare('select id, paid_txn_id as txn, paid_at as at from bill_installments order by id').all(),
    parts: t.sqlite
      .prepare('select txn_id as txn, category_id as category, amount_cents as cents, note, person_set as personSet, attributed_user_id as person from transaction_splits order by id')
      .all(),
  });

  it('takes a payment a person tied to a loan off it again, and ties one they took off', () => {
    const { t, alex, add, rows } = start();
    const loan = carLoan(alex);
    const id = add('MAPLE AUTO FINANCE', -40_000);
    const untied = { ...world(t), rows: rows() };
    const tie = change(alex, id, 'tied', () => assignTransactionToLoan({ txnId: id, itemId: loan, viewer: alex, at: AT }));
    const tied = { ...world(t), rows: rows() };
    expect(tied.links).toEqual([{ txn: id, item: loan, source: 'manual' }]);
    const untie = change(alex, id, 'untied', () => unlinkItemTransaction(loan, id, alex), minutes(1));
    expect({ ...world(t), rows: rows() }).toEqual(untied);

    expect(undoChange({ viewer: alex, changeId: tie, now: SOON })).toEqual({ ok: false, error: UNDO_STALE_ERROR });
    expect(undoChange({ viewer: alex, changeId: untie, now: SOON })).toMatchObject({ ok: true, rows: 1 });
    expect({ ...world(t), rows: rows() }).toEqual(tied);
    expect(undoChange({ viewer: alex, changeId: tie, now: SOON })).toMatchObject({ ok: true, rows: 1 });
    expect({ ...world(t), rows: rows() }).toEqual(untied);
  });

  it('a loan started from a purchase owes nothing once that purchase is off it, and the same as before once it is back', () => {
    for (const [direction, cents] of [
      ['owed', -50_000],
      ['owed', 50_000],
      ['lent', -50_000],
    ] as const) {
      const { t, alex, add } = start();
      const id = add('HARBOUR LENDING', cents);
      const balance = () => (t.sqlite.prepare('select current_balance_cents as cents from warranty_items').get() as { cents: number }).cents;
      const begun = change(alex, id, 'started', () => createLoanFromTransaction({ txnId: id, name: 'Dock loan', direction, at: AT }, alex));
      expect(balance()).toBe(50_000);
      expect(undoChange({ viewer: alex, changeId: begun, now: SOON }).ok).toBe(true);
      expect(balance()).toBe(0);

      const [{ id: loan }] = t.sqlite.prepare('select id from warranty_items').all() as [{ id: number }];
      assignTransactionToLoan({ txnId: id, itemId: loan, viewer: alex, at: AT });
      expect(balance()).toBe(50_000);
      const untie = change(alex, id, 'untied', () => unlinkItemTransaction(loan, id, alex), minutes(6));
      expect(balance()).toBe(0);
      expect(undoChange({ viewer: alex, changeId: untie, now: minutes(7) }).ok).toBe(true);
      expect(balance()).toBe(50_000);
      // The same when the purchase itself is on its way out.
      reverseLoanLinksForTransactions([id]);
      expect(balance()).toBe(0);
      t.cleanup();
    }
    start();
  });

  it('a loan somebody gave a balance or another payment since keeps its own figures', () => {
    const { t, alex, add } = start();
    const balance = (loan: number) => (t.sqlite.prepare('select current_balance_cents as cents from warranty_items where id = ?').get(loan) as { cents: number }).cents;
    const begin = (name: string) => {
      const id = add(name, -50_000);
      let loan = 0;
      const changeId = change(alex, id, 'started', () => (loan = createLoanFromTransaction({ txnId: id, name, direction: 'owed', at: AT }, alex).itemId));
      return { id, loan, changeId };
    };
    const updated = begin('HARBOUR LENDING');
    setLoanAnchor({ itemId: updated.loan, asOfDate: '2026-03-10', balanceCents: 32_000, source: 'reconcile', actorUserId: alex.id, at: minutes(1) });
    expect(undoChange({ viewer: alex, changeId: updated.changeId, now: SOON }).ok).toBe(true);
    expect(balance(updated.loan)).toBe(32_000);

    const paid = begin('MAPLE AUTO FINANCE');
    // A day after the purchase: on the same day it would be inside the opening balance already.
    assignTransactionToLoan({ txnId: add('MAPLE AUTO FINANCE', -10_000, { date: '2026-03-10' }), itemId: paid.loan, viewer: alex, at: minutes(1) });
    const before = balance(paid.loan);
    unlinkItemTransaction(paid.loan, paid.id, alex);
    // The purchase is inside the balance the loan opened at, so taking it off moves nothing.
    expect([before, balance(paid.loan)]).toEqual([40_000, 40_000]);
  });

  it('leaves the name the store has now on a purchase it takes off a loan', () => {
    const { t, alex, add, row } = start();
    const loan = carLoan(alex);
    const id = add('MAPLE AUTO FIN', -40_000);
    const name = () => (t.sqlite.prepare('select display_description as name from transactions where id = ?').get(id) as { name: string | null }).name;
    const tie = change(alex, id, 'tied', () => assignTransactionToLoan({ txnId: id, itemId: loan, viewer: alex, at: AT }));
    upsertRenameRule({ pattern: 'MAPLE AUTO FIN', matchType: 'exact', renameTo: 'Maple Auto', userId: alex.id, actorRole: 'admin' });
    expect(undoChange({ viewer: alex, changeId: tie, now: SOON }).ok).toBe(true);
    expect(name()).toBe('Maple Auto');
    expect(row(id).categoryId).toBeNull();
  });

  it('keeps saying a payment was tied by a rule after it is taken off and put back', () => {
    const { t, alex, add } = start();
    const loan = carLoan(alex);
    const id = add('MAPLE AUTO FINANCE', -40_000);
    assignTransactionToLoan({ txnId: id, itemId: loan, viewer: alex, at: AT });
    t.sqlite.prepare("update loan_payments set source = 'rule'").run();
    const untie = change(alex, id, 'untied', () => unlinkItemTransaction(loan, id, alex));
    expect(undoChange({ viewer: alex, changeId: untie, now: SOON }).ok).toBe(true);
    expect(world(t).links).toEqual([{ txn: id, item: loan, source: 'rule' }]);
  });

  it('puts a purchase moved from one bill to another back on the first, with the date it was paid', () => {
    const { t, alex, add } = start();
    const [hydro, water] = ['Hydro', 'Water'].map((name) => addItem('bill', { name, ownerUserId: alex.id }));
    const [first, second] = [hydro, water].map((itemId) => addInstallment({ itemId: itemId as number, dueDate: '2026-03-12', amountCents: 8000 }));
    const id = add('CITY SERVICES', -8000);
    assignTransactionToBill({ txnId: id, itemId: hydro as number, at: AT });
    const before = world(t);
    const move = change(
      alex,
      id,
      'moved',
      () => {
        unlinkItemTransaction(hydro as number, id, alex);
        assignTransactionToBill({ txnId: id, itemId: water as number, at: minutes(1) });
      },
      minutes(1),
    );
    expect(world(t).paid).toMatchObject([{ id: first, txn: null }, { id: second, txn: id }]);
    expect(undoChange({ viewer: alex, changeId: move, now: SOON })).toMatchObject({ ok: true, rows: 1 });
    expect(world(t)).toEqual(before);
  });

  it('refuses to put a payment back once something else paid that bill', () => {
    const { t, alex, add } = start();
    const hydro = addItem('bill', { name: 'Hydro', ownerUserId: alex.id });
    addInstallment({ itemId: hydro, dueDate: '2026-03-12', amountCents: 8000 });
    const [id, other] = [add('CITY SERVICES', -8000), add('CITY SERVICES', -8000)];
    assignTransactionToBill({ txnId: id, itemId: hydro, at: AT });
    const untie = change(alex, id, 'untied', () => unlinkItemTransaction(hydro, id, alex));
    assignTransactionToBill({ txnId: other, itemId: hydro, at: AT });
    const now = world(t);
    expect(undoChange({ viewer: alex, changeId: untie, now: SOON })).toEqual({ ok: false, error: UNDO_STALE_ERROR });
    expect(world(t)).toEqual(now);
  });

  it('puts the parts of a purchase back as they were: none, or the ones before', () => {
    const { t, alex, sam, add, rows, category } = start();
    const id = add('CORNER MARKET', -1000, { categoryId: category('Groceries'), source: 'manual' });
    const parts = (first: number, person: 'household' | number) => [
      { categoryId: category('Groceries'), amountCents: -first, person },
      { categoryId: category('Shopping'), amountCents: -(1000 - first), note: 'paper' },
    ];
    const whole = { ...world(t), rows: rows() };
    const one = change(alex, id, 'split', () => setTransactionSplits({ txnId: id, parts: parts(400, sam.id), userId: alex.id }));
    const split = { ...world(t), rows: rows() };
    const two = change(alex, id, 'split again', () => setTransactionSplits({ txnId: id, parts: parts(700, 'household'), userId: alex.id }), minutes(1));
    expect(world(t).parts).not.toEqual(split.parts);

    expect(undoChange({ viewer: alex, changeId: two, now: SOON })).toMatchObject({ ok: true, rows: 1 });
    expect({ ...world(t), rows: rows() }).toEqual(split);
    expect(undoChange({ viewer: alex, changeId: one, now: SOON })).toMatchObject({ ok: true, rows: 1 });
    expect({ ...world(t), rows: rows() }).toEqual(whole);
  });

  it('takes a split back whatever was decided about its store since, the bill question included', () => {
    const { alex, add, row, category } = start();
    const [id, other] = [add('CORNER MARKET', -1000), add('CORNER MARKET', -2000)];
    const [groceries, shopping] = [category('Groceries'), category('Shopping')];
    const parts = [
      { categoryId: groceries, amountCents: -400 },
      { categoryId: shopping, amountCents: -600 },
    ];
    const split = change(alex, id, 'split', () => setTransactionSplits({ txnId: id, parts, userId: alex.id }));
    const filed = fileReview({ viewer: alex, items: [{ rowIds: [other], categoryId: groceries, nextTime: 'file' }], at: minutes(1) });
    expect(filed.ok).toBe(true);
    expect(setBillMark({ viewer: alex, text: 'CORNER MARKET', mark: 'recurring', label: 'a bill', at: minutes(2) }).ok).toBe(true);
    expect(recentChanges({ viewer: alex, now: SOON }).map((one) => one.undoable)).toEqual([true, true, true]);
    expect(undoChange({ viewer: alex, changeId: split, now: SOON })).toMatchObject({ ok: true, rows: 1 });
    expect(row(other).categoryId).toBe(groceries);
  });

  it('takes several changes back together, or none of them', () => {
    const { alex, sam, add, rows, category } = start();
    const [a, b] = [add('CORNER BISTRO'), add('LAKE OUTFITTERS')];
    const before = rows();
    const ids = [edit(alex, [a], { categoryId: category('Restaurants') }), edit(alex, [b], { note: 'tent' })];
    const theirs = edit(sam, [b], { personId: sam.id });
    const stood = rows();
    expect(undoChanges({ viewer: alex, changeIds: ids, now: SOON })).toEqual({ ok: false, error: UNDO_STALE_ERROR });
    expect(undoChanges({ viewer: alex, changeIds: [...ids, theirs], now: SOON })).toEqual({ ok: false, error: NOT_YOURS_ERROR });
    expect(undoChanges({ viewer: alex, changeIds: [], now: SOON })).toEqual({ ok: false, error: UNDO_NOTHING_ERROR });
    expect(rows()).toEqual(stood);
    expect(undoChange({ viewer: sam, changeId: theirs, now: SOON }).ok).toBe(true);
    expect(undoChanges({ viewer: alex, changeIds: ids, now: SOON })).toMatchObject({ ok: true, rows: 2 });
    expect(rows()).toEqual(before);
  });

  it('undoes several with everything that was done to them since, and leaves other changes alone', () => {
    const { alex, sam, add, state, category } = start();
    const [a, b, c] = [add('CORNER BISTRO'), add('LAKE OUTFITTERS'), add('NORTH KIOSK')];
    edit(alex, [c], { note: 'tent' });
    const before = state();
    const [restaurants, shopping] = [category('Restaurants'), category('Shopping')];
    const filed = fileReview({
      viewer: alex,
      items: [
        { rowIds: [a], categoryId: restaurants, nextTime: 'file' },
        { rowIds: [b], categoryId: shopping, nextTime: 'file' },
      ],
      at: AT,
    });
    if (!filed.ok) throw new Error('fixture');
    edit(alex, [a], { personId: sam.id });
    const after = state();
    expect(undoChanges({ viewer: alex, changeIds: filed.changeIds, now: SOON })).toEqual({ ok: false, error: UNDO_STALE_ERROR });
    expect(state()).toEqual(after);
    expect(undoChanges({ viewer: alex, changeIds: filed.changeIds, now: SOON, withLater: true })).toMatchObject({ ok: true, rows: 2 });
    expect(state()).toEqual(before);
  });
});

describe('the record of changes', () => {
  it('records nothing when nothing moved', () => {
    const { alex, sam, add } = start();
    const id = add('CORNER BISTRO', -900, { person: sam.id });
    expect(editRows({ viewer: alex, rowIds: [id], edit: { personId: sam.id }, at: AT })).toEqual({ ok: true, changeId: null, skipped: 0, switched: [] });
    expect(recentChanges({ viewer: alex, now: AT })).toEqual([]);
  });

  it('lists only my own changes, newest first', () => {
    const { alex, sam, add, category } = start();
    const [a, b] = [add('CORNER BISTRO'), add('LAKE OUTFITTERS')];
    edit(alex, [a], { categoryId: category('Restaurants') });
    edit(sam, [b], { categoryId: category('Shopping') });
    edit(alex, [b], { note: 'tent' }, minutes(1));
    expect(recentChanges({ viewer: alex, now: SOON }).map(({ label, rowIds, at }) => ({ label, rowIds, at }))).toEqual([
      { label: 'LAKE OUTFITTERS: note changed', rowIds: [b], at: '2026-03-10T14:01:00.000Z' },
      { label: 'CORNER BISTRO: filed as Restaurants', rowIds: [a], at: '2026-03-10T14:00:00.000Z' },
    ]);
    expect(recentChanges({ viewer: alex, now: SOON, limit: 1 })).toHaveLength(1);
  });

  it('the nightly purge empties what an undo held after 15 minutes and drops the line after 30 days', () => {
    const { t, alex, add, category } = start();
    const id = add('CORNER BISTRO');
    edit(alex, [id], { categoryId: category('Restaurants') });
    const undo = () => (t.sqlite.prepare('select undo_json as undo from changes').get() as { undo: string | null } | undefined)?.undo;
    expect(purgeChanges(minutes(15))).toBe(0);
    expect(undo()).toEqual(expect.any(String));
    expect(purgeChanges(minutes(16))).toBe(0);
    expect(undo()).toBeNull();
    expect(recentChanges({ viewer: alex, now: minutes(16) })).toEqual([expect.objectContaining({ undoable: false, undone: false, rowIds: [id] })]);
    const month = CHANGE_KEEP_DAYS * 24 * 60;
    expect(recentChanges({ viewer: alex, now: minutes(month + 1) })).toEqual([]);
    expect(purgeChanges(minutes(month + 1))).toBe(1);
    expect(t.sqlite.prepare('select count(*) as n from change_rows').get()).toEqual({ n: 0 });
  });

  it('a change too large to undo is listed without an undo', () => {
    const { t, alex, sam, add } = start();
    const many = t.sqlite.transaction(() => Array.from({ length: UNDO_MAX_ROWS + 1 }, (_, n) => add('FUEL STOP', -100 - n)))();
    const before = captureBefore({ rowIds: many });
    bulkSetAttribution(many, sam.id);
    const id = recordChange({ userId: alex.id, kind: 'edit', label: 'Many', before, at: AT }) as number;
    expect(recentChanges({ viewer: alex, now: SOON })).toEqual([expect.objectContaining({ id, undoable: false })]);
    expect(undoChange({ viewer: alex, changeId: id, now: SOON })).toEqual({ ok: false, error: UNDO_NOTHING_ERROR });
  });
});
