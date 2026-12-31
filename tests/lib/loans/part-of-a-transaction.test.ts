import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureBefore, recordChange, undoChange } from '@/lib/changes';
import { undoImport } from '@/lib/import/commit';
import {
  applyPaymentMatchers,
  assignTransactionToBill,
  assignTransactionToLoan,
  createLoanFromTransaction,
  itemLedger,
  loanLinksForTransactions,
  postAllDueInterest,
  restoreLoanDescription,
  saveLoanRule,
  setLoanAnchor,
  unlinkItemTransaction,
} from '@/lib/loans';
import { asOnePurchase, getSplits, setLoanPart, setTransactionSplits } from '@/lib/splits';
import { deleteTransaction } from '@/lib/transactions';
import { addInstallment } from '@/lib/warranty/installments';
import { deleteWarrantyItem, updateWarrantyItem } from '@/lib/warranty/items';
import { addItem } from '../../helpers/items';
import { household, type Household } from '../../helpers/ledger';

/** Pay arrives as one deposit: a salary with the repayment of a loan in it. Every name and figure is invented. */
const AT = new Date('2026-03-10T14:00:00.000Z');
const later = (minutes: number) => new Date(AT.getTime() + minutes * 60_000);

let h: Household;
beforeEach(() => {
  h = household();
});
afterEach(() => h.t.cleanup());

function loan(name: string, direction: 'owed' | 'lent', cents: number | null = 50_000, over: { asOf?: string; owner?: number } = {}): number {
  return addItem('loan', {
    name,
    ownerUserId: over.owner ?? h.alex.id,
    loanDirection: direction,
    ...(cents === null ? {} : { currentBalanceCents: cents, balanceUpdatedAt: '2026-01-05T12:00:00.000Z', balanceAsOfDate: over.asOf ?? '2026-01-05' }),
  });
}
const balance = (itemId: number) =>
  (h.t.sqlite.prepare('select current_balance_cents as cents from warranty_items where id = ?').get(itemId) as { cents: number | null } | undefined)?.cents;
const payments = (txnId: number) =>
  h.t.sqlite.prepare('select item_id as loan, amount_cents as cents, applied_cents as applied, source from loan_payments where txn_id = ? order by item_id').all(txnId);
const parts = (txnId: number) => getSplits(txnId).map((part) => [part.loanItemId, part.categoryId, part.amountCents]);
const name = (txnId: number) =>
  h.t.sqlite.prepare('select display_description as text, display_source as source from transactions where id = ?').get(txnId) as { text: string | null; source: string | null };
const pay = () => h.add('ACME TOOLS INC', 222_000, { categoryId: h.category('Salary'), source: 'manual', person: h.alex.id });
const put = (txnId: number, itemId: number, amountCents: number, at = AT) => setLoanPart({ txnId, itemId, amountCents, viewer: h.alex, at });
const split = (txnId: number, list: Parameters<typeof setTransactionSplits>[0]['parts'], at = AT) =>
  setTransactionSplits({ txnId, parts: list, userId: h.alex.id, viewer: h.alex, at });

describe('part of a transaction on a loan', () => {
  it('moves the loan by the part, and leaves the rest following the transaction', () => {
    const work = loan('Work expenses', 'lent');
    const txn = pay();
    put(txn, work, 12_000);
    expect(balance(work)).toBe(38_000);
    expect(parts(txn)).toEqual([[work, null, 12_000], [null, null, 210_000]]);
    expect(payments(txn)).toEqual([{ loan: work, cents: 12_000, applied: 12_000, source: 'manual' }]);
    expect(asOnePurchase(getSplits(txn))?.loan.amountCents).toBe(12_000);
    expect(name(txn)).toEqual({ text: null, source: null });
  });

  it('moves the right way for each direction and sign', () => {
    const groceries = h.category('Groceries');
    const cases = [
      ['owed', -50_000, 50_000 - 40_000],
      ['owed', 50_000, 50_000 + 40_000],
      ['lent', -50_000, 50_000 + 40_000],
      ['lent', 50_000, 50_000 - 40_000],
    ] as const;
    for (const [direction, cents, after] of cases) {
      const id = loan(`Loan ${direction} ${cents}`, direction);
      const txn = h.add('CORNER BISTRO', cents, { categoryId: groceries, source: 'manual' });
      put(txn, id, 40_000);
      expect(balance(id), `${direction} ${cents}`).toBe(after);
      expect(unlinkItemTransaction(id, txn, h.alex)).toBe(true);
      expect(balance(id), `${direction} ${cents} unlinked`).toBe(50_000);
      expect(getSplits(txn)).toEqual([]);
    }
  });

  it('takes no more off a loan than is owing on it, and says how large the payment was', () => {
    const work = loan('Work expenses', 'lent', 8_000);
    const txn = pay();
    put(txn, work, 12_000);
    expect(balance(work)).toBe(0);
    expect(payments(txn)).toEqual([{ loan: work, cents: 12_000, applied: 8_000, source: 'manual' }]);
    expect(itemLedger(work, h.alex)).toMatchObject({ rows: [{ amountCents: 12_000, wholeCents: 222_000, appliedCents: 8_000 }], totalAppliedCents: -8_000 });
  });

  it('is the same payment when the amount changes, and a whole link when it is all of it', () => {
    const work = loan('Work expenses', 'lent', 500_000);
    const txn = pay();
    put(txn, work, 12_000);
    put(txn, work, 15_000);
    expect(balance(work)).toBe(485_000);
    expect(payments(txn)).toHaveLength(1);
    expect(parts(txn)).toEqual([[work, null, 15_000], [null, null, 207_000]]);

    put(txn, work, 222_000);
    expect(getSplits(txn)).toEqual([]);
    expect(balance(work)).toBe(278_000);
    expect(name(txn)).toEqual({ text: 'Repayment from Work expenses', source: 'loan' });

    // And back: the part takes the place of the whole, and the purchase has its own name again.
    put(txn, work, 12_000);
    expect(balance(work)).toBe(488_000);
    expect(name(txn)).toEqual({ text: null, source: null });
    expect(restoreLoanDescription(txn, AT)).toBe(false);
  });

  it('is refused in words when the amount cannot be right', () => {
    const work = loan('Work expenses', 'lent');
    const txn = pay();
    for (const cents of [0, -5, 1.5]) expect(() => put(txn, work, cents)).toThrow('Enter an amount above zero.');
    expect(() => put(txn, work, 222_001)).toThrow('The whole transaction is $2,220.00. Enter that or less.');
    expect(() => split(txn, [{ loanItemId: work, categoryId: null, amountCents: 12_000 }, { categoryId: null, amountCents: 200_000 }])).toThrow(/difference/);
    expect(getSplits(txn)).toEqual([]);
    expect(balance(work)).toBe(50_000);
  });

  it('moves nothing on a loan whose balance nobody has entered', () => {
    const work = loan('Work expenses', 'lent', null);
    const txn = pay();
    put(txn, work, 12_000);
    expect(balance(work)).toBeNull();
    expect(payments(txn)).toEqual([{ loan: work, cents: 12_000, applied: 0, source: 'manual' }]);
  });
});

describe('parts chosen one by one', () => {
  it('two parts on one loan are one payment, and parts on two loans are two', () => {
    const [work, trip] = [loan('Work expenses', 'lent'), loan('Trip money', 'lent')];
    const txn = pay();
    const salary = h.category('Salary');
    split(txn, [
      { loanItemId: work, categoryId: null, amountCents: 7_000 },
      { loanItemId: work, categoryId: null, amountCents: 5_000, note: 'the hotel' },
      { loanItemId: trip, categoryId: null, amountCents: 10_000 },
      { categoryId: salary, amountCents: 200_000 },
    ]);
    expect(payments(txn)).toEqual([
      { loan: work, cents: 12_000, applied: 12_000, source: 'manual' },
      { loan: trip, cents: 10_000, applied: 10_000, source: 'manual' },
    ]);
    expect([balance(work), balance(trip)]).toEqual([38_000, 40_000]);
    split(txn, []);
    expect(payments(txn)).toEqual([]);
    expect([balance(work), balance(trip)]).toEqual([50_000, 50_000]);
  });

  it('keep a category only where the part is spending, and paying back needs one', () => {
    const [car, work] = [loan('Car loan', 'owed'), loan('Work expenses', 'lent')];
    const [groceries, general] = [h.category('Groceries'), h.category('General')];
    const txn = h.add('CORNER BISTRO', -50_000);
    expect(() => split(txn, [{ loanItemId: car, categoryId: null, amountCents: -40_000 }, { categoryId: groceries, amountCents: -10_000 }])).toThrow(
      'Pick a category too. Paying back a loan is spending.',
    );
    split(txn, [
      { loanItemId: car, categoryId: general, amountCents: -30_000 },
      { loanItemId: work, categoryId: general, amountCents: -10_000 },
      { categoryId: groceries, amountCents: -10_000 },
    ]);
    expect(parts(txn)).toEqual([[car, general, -30_000], [work, null, -10_000], [null, groceries, -10_000]]);
    // Off the loan, the money is still spent on what a person said.
    unlinkItemTransaction(car, txn, h.alex);
    unlinkItemTransaction(work, txn, h.alex);
    expect(parts(txn)).toEqual([[null, general, -30_000], [null, null, -10_000], [null, groceries, -10_000]]);
  });

  it('need a category for the short way too when paying back, and take the one the purchase has', () => {
    const car = loan('Car loan', 'owed');
    const open = h.add('CORNER BISTRO', -50_000);
    expect(() => put(open, car, 40_000)).toThrow('Pick a category too. Paying back a loan is spending.');
    const filed = h.add('CORNER BISTRO', -50_000, { categoryId: h.category('General'), source: 'manual' });
    put(filed, car, 40_000);
    expect(parts(filed)).toEqual([[car, h.category('General'), -40_000], [null, null, -10_000]]);
  });

  it('give a rest that follows back in one piece when the last of them leaves its loan', () => {
    const [work, trip] = [loan('Work expenses', 'lent'), loan('Trip money', 'lent')];
    const txn = pay();
    split(txn, [
      { loanItemId: work, categoryId: null, amountCents: 12_000 },
      { loanItemId: trip, categoryId: null, amountCents: 10_000 },
      { categoryId: null, amountCents: 200_000 },
    ]);
    unlinkItemTransaction(trip, txn, h.alex);
    expect(parts(txn).sort()).toEqual([[null, null, 210_000], [work, null, 12_000]].sort());
    unlinkItemTransaction(work, txn, h.alex);
    expect(getSplits(txn)).toEqual([]);
    expect([balance(work), balance(trip)]).toEqual([50_000, 50_000]);
  });

  it('are not on a loan the person asking cannot see', () => {
    const work = loan('Work expenses', 'lent');
    const txn = h.add('ACME TOOLS INC', 50_000, { person: h.riley.id });
    expect(() => setLoanPart({ txnId: txn, itemId: work, amountCents: 1_000, viewer: h.riley })).toThrow('That loan no longer exists.');
    const water = addItem('bill', { name: 'Water bill', ownerUserId: h.alex.id });
    expect(() => put(txn, water, 1_000)).toThrow('That loan no longer exists.');
  });
});

describe('in full or by its parts, never both', () => {
  it('a part takes the place of the whole on the same loan, and is refused beside another', () => {
    const [work, car] = [loan('Work expenses', 'lent', 500_000), loan('Car loan', 'owed', 500_000)];
    const txn = pay();
    assignTransactionToLoan({ txnId: txn, itemId: work, viewer: h.alex, at: AT });
    expect(balance(work)).toBe(278_000);
    expect(() => put(txn, car, 12_000)).toThrow('It already counts in full on Work expenses. Unlink it there first.');
    put(txn, work, 12_000);
    expect(balance(work)).toBe(488_000);
    expect(payments(txn)).toHaveLength(1);
  });

  it('nothing takes the whole while a part is on a loan', () => {
    const [work, car] = [loan('Work expenses', 'lent'), loan('Car loan', 'owed')];
    const water = addItem('bill', { name: 'Water bill', ownerUserId: h.alex.id });
    addInstallment({ itemId: water, dueDate: '2026-03-09', amountCents: 6_400 });
    const txn = pay();
    put(txn, work, 12_000);
    const refused = 'Part of it already counts on Work expenses. Unlink it there first.';
    for (const itemId of [work, car]) expect(() => assignTransactionToLoan({ txnId: txn, itemId, viewer: h.alex, at: AT })).toThrow(refused);
    expect(assignTransactionToBill({ txnId: txn, itemId: water, at: AT })).toEqual({ linked: false, reason: refused });
    expect(() => createLoanFromTransaction({ txnId: txn, name: 'New one', direction: 'owed', at: AT }, h.alex)).toThrow('That transaction is already assigned to a loan.');
    expect(payments(txn)).toHaveLength(1);
  });

  it('a part is refused while a bill has the whole', () => {
    const work = loan('Work expenses', 'lent');
    const water = addItem('bill', { name: 'Water bill', ownerUserId: h.alex.id });
    addInstallment({ itemId: water, dueDate: '2026-03-09', amountCents: 6_400 });
    const txn = h.add('CITY WATER', -6_400);
    expect(assignTransactionToBill({ txnId: txn, itemId: water, at: AT }).linked).toBe(true);
    expect(() => put(txn, work, 1_000)).toThrow('It already counts in full on Water bill. Unlink it there first.');
  });

  it('the matchers leave it alone', () => {
    const [work, car] = [loan('Work expenses', 'lent'), loan('Car loan', 'owed')];
    saveLoanRule({ itemId: car, merchantContains: 'CORNER', accountId: null, enabled: true });
    const txn = h.add('CORNER BISTRO', -50_000);
    put(txn, work, 1_000);
    expect(applyPaymentMatchers([txn], AT)).toBe(0);
    expect(payments(txn)).toEqual([{ loan: work, cents: 1_000, applied: 1_000, source: 'manual' }]);
  });
});

describe('what a loan starts from', () => {
  it('a statement newer than the deposit already has the part in it', () => {
    const work = loan('Work expenses', 'lent');
    setLoanAnchor({ itemId: work, asOfDate: '2026-03-20', balanceCents: 30_000, source: 'reconcile', actorUserId: h.alex.id, at: new Date('2026-03-20T14:00:00.000Z') });
    const txn = pay();
    put(txn, work, 12_000, new Date('2026-03-25T14:00:00.000Z'));
    expect(balance(work)).toBe(30_000);
    // It still did its part on its own day, which the newer balance holds.
    expect(payments(txn)).toEqual([{ loan: work, cents: 12_000, applied: 12_000, source: 'manual' }]);
    unlinkItemTransaction(work, txn, h.alex);
    expect(balance(work)).toBe(30_000);
  });

  it('a loan started from a purchase opens at the part of it once it is cut to one', () => {
    const lentOut = h.add('HARBOUR HOTEL', -35_000);
    const { itemId: hotel } = createLoanFromTransaction({ txnId: lentOut, name: 'Hotel', direction: 'lent', at: AT }, h.alex);
    expect(balance(hotel)).toBe(35_000);
    put(lentOut, hotel, 20_000);
    expect(balance(hotel)).toBe(20_000);

    const repaid = h.add('TOOL SHOP', -9_000, { categoryId: h.category('General'), source: 'manual' });
    const { itemId: tools } = createLoanFromTransaction({ txnId: repaid, name: 'Tool loan', direction: 'owed', at: AT }, h.alex);
    expect(balance(tools)).toBe(9_000);
    put(repaid, tools, 4_000);
    expect(balance(tools)).toBe(4_000);
    put(repaid, tools, 9_000);
    expect(balance(tools)).toBe(9_000);
    // A sweep walks them again and finds the same figures.
    postAllDueInterest('2026-03-10', AT);
    expect([balance(hotel), balance(tools)]).toEqual([20_000, 9_000]);
  });

  it('a loan with no statement of its own finds the same balance again', () => {
    const work = loan('Work expenses', 'lent');
    h.t.sqlite.prepare('delete from loan_anchors where item_id = ?').run(work);
    const txn = pay();
    put(txn, work, 12_000);
    put(txn, work, 15_000);
    expect(balance(work)).toBe(35_000);
    postAllDueInterest('2026-03-10', AT);
    expect(balance(work)).toBe(35_000);
    split(txn, []);
    expect(balance(work)).toBe(50_000);
  });
});

describe('what goes takes its part of the loan with it', () => {
  it('the transaction', () => {
    const work = loan('Work expenses', 'lent');
    const txn = pay();
    put(txn, work, 12_000);
    deleteTransaction({ txnId: txn, userId: h.alex.id, viewer: h.alex });
    expect(balance(work)).toBe(50_000);
  });

  it('its import', () => {
    const work = loan('Work expenses', 'lent');
    const txn = pay();
    const { id } = h.t.sqlite.prepare("insert into imports (account_id, filename, imported_by, rows_added, created_at) values (?, 'pay.csv', ?, 1, '2026-03-09') returning id").get(h.account, h.alex.id) as { id: number };
    h.t.sqlite.prepare('update transactions set import_id = ? where id = ?').run(id, txn);
    h.t.sqlite.prepare("insert into transaction_imports (transaction_id, import_id, created_at) values (?, ?, '2026-03-09')").run(txn, id);
    put(txn, work, 12_000);
    undoImport(id);
    expect(h.t.sqlite.prepare('select count(*) as c from transactions where id = ?').get(txn)).toEqual({ c: 0 });
    expect(balance(work)).toBe(50_000);
  });

  it('the loan itself: the money goes back to its transaction, and a split that divides nothing goes', () => {
    const [work, trip] = [loan('Work expenses', 'lent'), loan('Trip money', 'lent')];
    const [short, divided] = [pay(), pay()];
    put(short, work, 12_000);
    split(divided, [
      { loanItemId: work, categoryId: null, amountCents: 12_000 },
      { loanItemId: trip, categoryId: null, amountCents: 10_000 },
      { categoryId: null, amountCents: 200_000 },
    ]);
    expect(deleteWarrantyItem(work)).toBe(true);
    expect(getSplits(short)).toEqual([]);
    expect(parts(divided).sort()).toEqual([[null, null, 212_000], [trip, null, 10_000]].sort());
    expect(balance(trip)).toBe(40_000);
    expect(loanLinksForTransactions([short]).size).toBe(0);
  });

  it('a change of the loan itself keeps the payment', () => {
    const work = loan('Work expenses', 'lent');
    const txn = pay();
    put(txn, work, 12_000);
    const row = h.t.sqlite.prepare('select type_id as typeId from warranty_items where id = ?').get(work) as { typeId: number };
    updateWarrantyItem(work, {
      name: 'Work costs', vendor: null, model: null, serial: null, purchaseDate: '2026-01-05', warrantyMonths: null, isLifetime: false, priceCents: null,
      ownerUserId: h.alex.id, transactionId: null, typeId: row.typeId, notes: null, loanDirection: 'lent', currentBalanceCents: 38_000, balanceUpdatedAt: '2026-01-05T12:00:00.000Z',
    });
    expect(payments(txn)).toEqual([{ loan: work, cents: 12_000, applied: 12_000, source: 'manual' }]);
    expect(balance(work)).toBe(38_000);
  });
});

describe('Undo', () => {
  function change(txnId: number, work: () => void, minute: number): number {
    const before = captureBefore({ rowIds: [txnId] });
    work();
    const id = recordChange({ userId: h.alex.id, kind: 'part_of', label: 'A part', before, at: later(minute) });
    if (id === null) throw new Error('nothing changed');
    return id;
  }
  const state = (txnId: number, loans: number[]) => ({
    ...h.state(),
    parts: getSplits(txnId).map(({ id: _id, ...part }) => part),
    payments: payments(txnId),
    loans: loans.map(balance),
  });
  const undo = (changeId: number, withLater = false) => undoChange({ viewer: h.alex, changeId, now: later(10), withLater });

  it('takes back every step, newest first, to exactly what was there', () => {
    const [work, trip] = [loan('Work expenses', 'lent', 500_000), loan('Trip money', 'lent')];
    const txn = pay();
    const steps = [
      () => assignTransactionToLoan({ txnId: txn, itemId: work, viewer: h.alex, at: AT }),
      () => put(txn, work, 12_000),
      () => put(txn, work, 15_000),
      () => split(txn, [{ loanItemId: work, categoryId: null, amountCents: 5_000 }, { loanItemId: trip, categoryId: null, amountCents: 7_000 }, { categoryId: h.category('Salary'), amountCents: 210_000 }]),
      () => unlinkItemTransaction(work, txn, h.alex),
      () => unlinkItemTransaction(trip, txn, h.alex),
    ];
    const seen: ReturnType<typeof state>[] = [];
    const ids = steps.map((step, n) => {
      seen.push(state(txn, [work, trip]));
      return change(txn, step, n);
    });
    expect(state(txn, [work, trip]).payments).toEqual([]);
    // An older one alone is refused with nothing changed, because a newer one stands on it.
    expect(undo(ids[1]!)).toMatchObject({ ok: false });
    for (const [n, id] of [...ids.entries()].reverse()) {
      expect(undo(id), `step ${n}`).toMatchObject({ ok: true });
      expect(state(txn, [work, trip]), `step ${n}`).toEqual(seen[n]);
    }
  });

  it('takes back an older one with what stands on it', () => {
    const work = loan('Work expenses', 'lent');
    const txn = pay();
    const before = state(txn, [work]);
    const first = change(txn, () => put(txn, work, 12_000), 0);
    change(txn, () => put(txn, work, 15_000), 1);
    expect(undo(first, true)).toMatchObject({ ok: true });
    expect(state(txn, [work])).toEqual(before);
  });

  it('refuses when the loan is gone', () => {
    const work = loan('Work expenses', 'lent');
    const txn = pay();
    put(txn, work, 12_000);
    const id = change(txn, () => unlinkItemTransaction(work, txn, h.alex), 0);
    deleteWarrantyItem(work);
    expect(undo(id)).toMatchObject({ ok: false });
    expect(getSplits(txn)).toEqual([]);
  });
});
