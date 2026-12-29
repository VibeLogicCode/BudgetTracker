import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '@/db/client';
import { transactions } from '@/db/schema';
import {
  alwaysAskSendBackIds,
  confirmCategory,
  previewRerun,
  rerunEngine,
  REVIEW_WHERE,
  ruleImpactCounts,
  setTransferFlag,
} from '@/lib/categorize/engine';
import { setNextTime } from '@/lib/categorize/next-time';
import { cashflowForRange } from '@/lib/reports';
import { fileReview, reviewStores } from '@/lib/review';
import { editRows } from '@/lib/row-edits';
import { getSplits, setLoanPart, setTransactionSplits } from '@/lib/splits';
import { listTransactions, type TransactionFilter } from '@/lib/transactions';
import { addItem } from '../../helpers/items';
import { household, type Household } from '../../helpers/ledger';

/**
 * A deposit of $2,220.00 with $120.00 of it on a loan, and what becomes of the other $2,100.00: it is
 * categorized like any purchase, by a person, a rule or a guess. Every name and figure is invented.
 */
const AT = new Date('2026-03-10T14:00:00.000Z');
const MARCH = { from: '2026-03-01', to: '2026-03-31' };

let h: Household;
let work: number;
beforeEach(() => {
  h = household();
  work = addItem('loan', {
    name: 'Work expenses',
    ownerUserId: h.alex.id,
    loanDirection: 'lent',
    currentBalanceCents: 50_000,
    balanceUpdatedAt: '2026-01-05T12:00:00.000Z',
    balanceAsOfDate: '2026-01-05',
  });
});
afterEach(() => h.t.cleanup());

const waiting = () => getDb().select({ id: transactions.id }).from(transactions).where(REVIEW_WHERE).all().map((row) => row.id);
const income = () => cashflowForRange(MARCH, {}, h.alex).incomeCents;
const list = (filter: TransactionFilter) => listTransactions(filter, h.alex).rows.map((row) => row.id);
function deposit(over: Parameters<Household['add']>[2] = {}): number {
  const txn = h.add('ACME TOOLS INC', 222_000, over);
  setLoanPart({ txnId: txn, itemId: work, amountCents: 12_000, viewer: h.alex, at: AT });
  return txn;
}

describe('the rest of a transaction partly on a loan', () => {
  it('waits in Review while it has no category', () => {
    const txn = deposit();
    expect(waiting()).toEqual([txn]);
    expect(reviewStores(h.alex)).toMatchObject({ waiting: 1, check: [{ rows: [{ id: txn }] }] });
    expect(list({ categoryId: 'uncategorized' })).toEqual([txn]);
    expect(list({ source: 'manual' })).toEqual([]);
    expect(income()).toBe(0);
  });

  it('is filed from Review, and the store remembers it for whole deposits too', () => {
    const txn = deposit();
    const salary = h.category('Salary');
    expect(fileReview({ viewer: h.alex, items: [{ rowIds: [txn], categoryId: salary, nextTime: 'file' }], at: AT })).toMatchObject({ ok: true, filed: 1, skipped: 0, taught: true });
    expect(waiting()).toEqual([]);
    expect(h.row(txn)).toMatchObject({ categoryId: salary, source: 'manual' });
    expect(getSplits(txn).map((part) => part.categoryId)).toEqual([null, null]);
    expect(income()).toBe(210_000);
    expect(list({ categoryId: salary })).toEqual([txn]);
    expect(list({ source: 'manual' })).toEqual([txn]);

    const [next] = h.importRows(['ACME TOOLS INC']);
    expect(h.row(next)).toMatchObject({ categoryId: salary, source: 'rule' });
  });

  it('is filed by what its store does next time, and by a rule run again', () => {
    const txn = deposit();
    const salary = h.category('Salary');
    setNextTime({ viewer: h.alex, normalizedMerchant: 'ACME TOOLS INC', nextTime: { mode: 'file', categoryId: salary }, at: AT });
    expect(previewRerun([txn])).toEqual({ eligible: 1, wouldChange: 1 });
    rerunEngine();
    expect(h.row(txn)).toMatchObject({ categoryId: salary, source: 'rule' });
    expect(waiting()).toEqual([]);
    expect(income()).toBe(210_000);
    const [rule] = h.memories();
    expect(rule).toMatchObject({ kind: 'category', categoryId: salary });
    expect([...ruleImpactCounts().values()]).toContain(1);
  });

  it('is changed, and sent back to Review, like any purchase', () => {
    const txn = deposit({ categoryId: h.category('Salary'), source: 'manual' });
    const other = h.category('Other Income');
    expect(waiting()).toEqual([]);
    expect(editRows({ viewer: h.alex, rowIds: [txn], edit: { categoryId: other }, at: AT })).toMatchObject({ ok: true, skipped: 0 });
    expect(list({ categoryId: other })).toEqual([txn]);
    expect(confirmCategory({ transactionId: txn, categoryId: h.category('Salary'), userId: h.alex.id, actorRole: 'admin', createRule: false })).toMatchObject({ ok: true });
    expect(editRows({ viewer: h.alex, rowIds: [txn], edit: { categoryId: null }, at: AT })).toMatchObject({ ok: true, skipped: 0 });
    expect(waiting()).toEqual([txn]);
    expect(getSplits(txn)).toHaveLength(2);
  });

  it('is sent back when its store is set to ask', () => {
    const txn = deposit({ categoryId: h.category('Salary'), source: 'rule' });
    const whole = h.add('ACME TOOLS INC', 1_000, { categoryId: h.category('Salary'), source: 'rule' });
    h.t.sqlite.prepare("insert into loan_payments (item_id, txn_id, amount_cents, applied_cents, source, created_at) values (?, ?, 1000, 0, 'manual', '2026-03-10T14:00:00.000Z')").run(work, whole);
    const rule = h.rule('ACME TOOLS INC', 'exact', 'always_ask');
    // The one that is a loan payment in full has its answer already.
    expect(alwaysAskSendBackIds(rule)).toEqual([txn]);
  });

  it('is never made a transfer, which would hide the parts', () => {
    const txn = deposit();
    h.rule('ACME TOOLS', 'contains', 'transfer');
    expect(previewRerun([txn])).toEqual({ eligible: 1, wouldChange: 0 });
    rerunEngine();
    expect(h.row(txn)).toMatchObject({ isTransfer: 0, categoryId: null });
    expect(waiting()).toEqual([txn]);
    expect(setTransferFlag({ transactionId: txn, isTransfer: true, userId: h.alex.id, actorRole: 'admin', learnRule: false })).toEqual({ ok: false, reason: 'has_splits' });
  });
});

describe('a split whose parts all have an answer', () => {
  it('is still nobody else\'s to file, and never waits', () => {
    const txn = h.add('ACME TOOLS INC', 222_000);
    const salary = h.category('Salary');
    const parts = [{ loanItemId: work, categoryId: null, amountCents: 12_000 }, { categoryId: salary, amountCents: 210_000 }];
    setTransactionSplits({ txnId: txn, parts, userId: h.alex.id, viewer: h.alex, at: AT });
    h.rule('ACME TOOLS', 'contains', 'category', { categoryId: h.category('Other Income') });
    rerunEngine();
    expect(h.row(txn)).toMatchObject({ categoryId: null, source: 'none' });
    expect(waiting()).toEqual([]);
    expect(list({ categoryId: 'uncategorized' })).toEqual([]);
    expect(list({ source: 'manual' })).toEqual([txn]);
    expect(list({ categoryId: salary })).toEqual([txn]);
    expect(confirmCategory({ transactionId: txn, categoryId: salary, userId: h.alex.id, actorRole: 'admin' })).toEqual({ ok: false, reason: 'has_splits' });
    expect(editRows({ viewer: h.alex, rowIds: [txn], edit: { categoryId: salary }, at: AT })).toMatchObject({ ok: true, skipped: 1 });
  });

  it('has no part under a category that only its transaction has', () => {
    const txn = h.add('ACME TOOLS INC', 222_000, { categoryId: h.category('Salary'), source: 'manual' });
    const parts = [{ loanItemId: work, categoryId: null, amountCents: 12_000 }, { categoryId: h.category('Other Income'), amountCents: 210_000 }];
    setTransactionSplits({ txnId: txn, parts, userId: h.alex.id, viewer: h.alex, at: AT });
    expect(list({ categoryId: h.category('Salary') })).toEqual([]);
    expect(list({ categoryId: h.category('Other Income') })).toEqual([txn]);
  });
});
