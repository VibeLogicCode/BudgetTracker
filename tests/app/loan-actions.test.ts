import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { CROSS_ORIGIN_ERROR } from '@/lib/auth/csrf';
import { NOT_YOURS_ERROR, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { addRateChange, itemLedger, listLoanAnchors, loanHistory, loanOnDay } from '@/lib/loans';
import { createWarrantyItem, getWarrantyItem, type WarrantyInput } from '@/lib/warranty/items';
import { createItemType, listItemTypes } from '@/lib/warranty/types';

/** What the loan page can do to a loan: payments and balances, put in, changed and taken out (v2.3.0). */

let currentUser: Viewer & { name: string; username: string } = { id: 1, name: 'Alex', username: 'alex', role: 'member', visibility: 'household' };
let origin = 'http://nas.local:3000';
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => currentUser }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin, host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

import * as loanActions from '@/app/(app)/bills/loan-actions';

const {
  changeLoanPaymentAction: change,
  checkBalanceAction: check,
  countInterestFromAction: countFrom,
  placeLoanPaymentAction: place,
  recordLoanPaymentAction: record,
  deleteBalanceAction: deleteBalance,
  deleteLoanPaymentAction: deletePayment,
  restoreBalanceAction: restoreBalance,
} = loanActions;

const TODAY = '2026-09-18';
const ADMIN: Viewer = { id: 0, role: 'admin', visibility: 'household' };

let t: TestDb;
let dataDir: string;
let originalDataDir: string | undefined;
let alex: number;
let chequing: number;
let savings: number;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-loan-actions-'));
  originalDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
  vi.useFakeTimers({ now: new Date(`${TODAY}T17:00:00.000Z`), toFake: ['Date'] });
  t = createSeededTestDb();
  alex = insertTestUser(t.db, { name: 'Alex', username: 'alex' });
  chequing = insertTestAccount(t.db, { name: 'Joint Chequing' });
  savings = insertTestAccount(t.db, { name: 'Savings', type: 'savings' });
  currentUser = { id: alex, name: 'Alex', username: 'alex', role: 'member', visibility: 'household' };
  origin = 'http://nas.local:3000';
});
afterEach(() => {
  t.cleanup();
  vi.useRealTimers();
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Alex lent Riley $2,000 on Jul 1, with no interest unless said otherwise. */
function loan(over: Partial<WarrantyInput> = {}): number {
  return createWarrantyItem(
    {
      name: 'Loan to Riley',
      vendor: null,
      model: null,
      serial: null,
      purchaseDate: '2026-07-01',
      warrantyMonths: null,
      isLifetime: false,
      priceCents: null,
      ownerUserId: alex,
      transactionId: null,
      typeId: listItemTypes().find((type) => type.kind === 'loan')!.id,
      notes: null,
      loanDirection: 'lent',
      currentBalanceCents: 200_000,
      ...over,
    },
    [],
    `${TODAY}T17:00:00.000Z`,
  );
}

function form(fields: Record<string, string | number>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, String(value));
  return data;
}
const payment = (itemId: number, over: Record<string, string | number> = {}) =>
  form({ itemId, accountId: chequing, what: 'payment', amount: '500', paidOn: '2026-09-10', note: '', ...over });

const balanceOf = (itemId: number) => getWarrantyItem(itemId, ADMIN)!.currentBalanceCents;
const owing = (itemId: number) => loanHistory(itemId, TODAY, ADMIN)!.owingCents;
const rows = (itemId: number) => itemLedger(itemId, ADMIN).rows;
const transactions = () =>
  t.sqlite.prepare('select id, date, amount_cents as cents, raw_description as raw, display_description as name, notes, account_id as account, category_id as category, attributed_user_id as person from transactions order by id').all() as {
    id: number;
    date: string;
    cents: number;
    raw: string;
    name: string | null;
    notes: string | null;
    account: number;
    category: number | null;
    person: number | null;
  }[];

describe('every action here', () => {
  const all = Object.entries(loanActions) as [string, (prev: object, data: FormData) => Promise<{ error?: string }>][];

  it.each(all)('%s refuses another site, and a self-only member', async (_name, run) => {
    const itemId = loan();
    const fields = { itemId, txnId: 1, anchorId: 1, accountId: chequing, amount: '5', paidOn: TODAY, asOfDate: TODAY, balance: '5', day: TODAY };
    origin = 'http://evil.example';
    expect((await run({}, form(fields))).error).toBe(CROSS_ORIGIN_ERROR);
    origin = 'http://nas.local:3000';
    currentUser = { ...currentUser, visibility: 'self' };
    expect((await run({}, form(fields))).error).toBe(SELF_ONLY_ERROR);
    expect(transactions()).toHaveLength(0);
    expect(balanceOf(itemId)).toBe(200_000);
  });
});

describe('recording a payment', () => {
  it('writes a transaction with the loan’s name for it, and says what it did', async () => {
    const itemId = loan();
    expect(await record({}, payment(itemId, { note: 'cash at dinner' }))).toEqual({ message: 'Saved. $500.00 came off what they owe.' });
    expect(transactions()).toEqual([
      expect.objectContaining({ date: '2026-09-10', cents: 50_000, raw: 'Repayment from Riley', name: 'Repayment from Riley', notes: 'cash at dinner', account: chequing, person: alex }),
    ]);
    expect(balanceOf(itemId)).toBe(150_000);
    expect(rows(itemId)[0]).toMatchObject({ typed: true, notes: 'cash at dinner', afterBalance: true });
  });

  it('takes a back-dated one off at its own day, so less interest builds up, and in the right sign for a debt', async () => {
    const debt: Partial<WarrantyInput> = { loanDirection: 'owed', interestRateBps: 600, interestRateBasis: 'apr_daily' };
    const early = loan({ name: 'Line of credit', ...debt });
    await record({}, payment(early, { paidOn: '2026-07-10' }));
    const late = loan({ name: 'Car loan', ...debt });
    await record({}, payment(late, { paidOn: TODAY }));
    expect(owing(early)).toBeLessThan(owing(late));
    expect(transactions().map((row) => row.cents)).toEqual([-50_000, -50_000]);
  });

  it('records more being lent or borrowed too', async () => {
    const lent = loan();
    expect(await record({}, payment(lent, { what: 'more', amount: '200' }))).toEqual({ message: 'Saved. $200.00 was added to what they owe.' });
    const owed = loan({ name: 'Line of credit', loanDirection: 'owed' });
    expect(await record({}, payment(owed, { what: 'more', amount: '200' }))).toEqual({ message: 'Saved. $200.00 was added to what you owe.' });
    expect(transactions().map((row) => [row.cents, row.raw])).toEqual([
      [-20_000, 'Loan to Riley'],
      [20_000, 'Borrowed from Line of credit'],
    ]);
  });

  it('counts one on the day of a balance as after it, unless it is said to be in it', async () => {
    const itemId = loan();
    await record({}, payment(itemId, { paidOn: '2026-07-01' }));
    expect(balanceOf(itemId)).toBe(150_000);
    expect(await record({}, payment(itemId, { paidOn: '2026-07-01', inBalance: 'on' }))).toEqual({
      message: 'Saved. It is already in the balance of Jul 1, so what is owed stays the same.',
    });
    expect(balanceOf(itemId)).toBe(150_000);
  });

  it('refuses what cannot be right, and writes nothing', async () => {
    const itemId = loan();
    const says = async (over: Record<string, string | number>) => (await record({}, payment(itemId, over))).error;
    expect(await says({ amount: 'soon' })).toBe('Enter how much it was.');
    expect(await says({ amount: '0' })).toBe('Enter how much it was.');
    expect(await says({ paidOn: '2026-02-31' })).toBe('Enter the day it happened.');
    expect(await says({ paidOn: '2026-09-19' })).toBe('That day has not come yet.');
    expect(await says({ paidOn: '2026-06-30' })).toBe('The loan started on Jul 1. Pick that day or a later one.');
    expect(await says({ accountId: '' })).toBe('Choose an account.');
    expect(await says({ accountId: insertTestAccount(t.db, { name: 'House', type: 'asset' }) })).toBe('That account only holds a balance you type in.');
    expect(await says({ what: 'gift' })).toBe('Invalid request.');
    const fridge = loan({ name: 'Fridge', typeId: createItemType('Kitchen', 'warranty').id, loanDirection: 'owed', currentBalanceCents: null });
    expect((await record({}, payment(fridge))).error).toBe('Only a loan takes payments this way.');
    expect(transactions()).toHaveLength(0);
  });
});

describe('changing a payment that was typed in', () => {
  it('moves the money, the day and the account, and keeps the rest of what it was', async () => {
    const itemId = loan({ interestRateBps: 600, interestRateBasis: 'apr_daily' });
    await record({}, payment(itemId, { note: 'first one' }));
    const [was] = transactions();
    const category = (t.sqlite.prepare("select id from categories where is_income = 0 limit 1").get() as { id: number }).id;
    const sam = insertTestUser(t.db, { name: 'Sam', username: 'sam' });
    t.sqlite.prepare("update transactions set category_id = ?, categorization_source = 'manual', attributed_user_id = null where id = ?").run(category, was!.id);

    const said = await change({}, payment(itemId, { txnId: was!.id, amount: '650', paidOn: '2026-09-12', accountId: savings, note: 'in two parts' }));

    expect(said).toEqual({ message: 'Saved. $650.00 came off what they owe.' });
    expect(sam).toBeGreaterThan(0);
    expect(transactions()).toEqual([expect.objectContaining({ date: '2026-09-12', cents: 65_000, account: savings, notes: 'in two parts', category, person: null })]);
    const straight = loan({ name: 'Loan to Sam', interestRateBps: 600, interestRateBasis: 'apr_daily' });
    await record({}, payment(straight, { amount: '650', paidOn: '2026-09-12' }));
    expect(owing(itemId)).toBe(owing(straight));
  });

  it('is only for one typed in here, and only for this loan', async () => {
    const itemId = loan();
    const other = loan({ name: 'Loan to Sam' });
    await record({}, payment(other));
    const [row] = transactions();
    expect((await change({}, payment(itemId, { txnId: row!.id }))).error).toBe('That payment is no longer part of this loan.');
    t.sqlite.prepare("update transactions set origin = 'simplefin' where id = ?").run(row!.id);
    expect((await change({}, payment(other, { txnId: row!.id }))).error).toBe('That one can only be unlinked here.');
    expect(balanceOf(other)).toBe(150_000);
  });

  it('leaves the old payment when the new one is refused', async () => {
    const itemId = loan();
    await record({}, payment(itemId));
    const [was] = transactions();
    expect((await change({}, payment(itemId, { txnId: was!.id, paidOn: '2026-09-30' }))).error).toBe('That day has not come yet.');
    expect(transactions()).toEqual([was]);
    expect(balanceOf(itemId)).toBe(150_000);
  });
});

describe('removing a payment that was typed in', () => {
  it('takes it out of Transactions too', async () => {
    const itemId = loan();
    await record({}, payment(itemId));
    const [was] = transactions();
    const said = await deletePayment({}, form({ itemId, txnId: was!.id }));
    expect(said.message).toBe('Payment deleted. It is gone from Transactions too.');
    expect(transactions()).toHaveLength(0);
    expect(balanceOf(itemId)).toBe(200_000);
    expect((await deletePayment({}, form({ itemId, txnId: was!.id }))).error).toBe('That payment is no longer part of this loan.');

    await record({}, form(said.was!));
    expect(transactions()).toEqual([{ ...was, id: was!.id + 1 }]);
    expect(balanceOf(itemId)).toBe(150_000);
  });
});

describe('undoing a deleted payment', () => {
  it('gives it back to the person it was for', async () => {
    const itemId = loan();
    const sam = insertTestUser(t.db, { name: 'Sam', username: 'sam' });
    currentUser = { ...currentUser, role: 'admin' };
    for (const person of [sam, null]) {
      await record({}, payment(itemId));
      const row = transactions().at(-1)!;
      t.sqlite.prepare('update transactions set attributed_user_id = ? where id = ?').run(person, row.id);
      const said = await deletePayment({}, form({ itemId, txnId: row.id }));
      await record({}, form(said.was!));
      expect(transactions().at(-1)).toEqual({ ...row, id: expect.any(Number), person });
    }
  });

  it('works for one from before the loan started', async () => {
    const itemId = loan();
    await record({}, payment(itemId));
    const [row] = transactions();
    t.sqlite.prepare("update transactions set date = '2026-06-10' where id = ?").run(row!.id);
    const said = await deletePayment({}, form({ itemId, txnId: row!.id }));
    expect((await record({}, form(said.was!))).error).toBeUndefined();
    expect(transactions()).toEqual([expect.objectContaining({ date: '2026-06-10', cents: 50_000 })]);
  });
});

describe('saying whether a payment came before or after the balance of its day', () => {
  it('moves what is owed one way and back', async () => {
    const itemId = loan();
    await record({}, payment(itemId, { paidOn: '2026-07-01', inBalance: 'on' }));
    const [row] = transactions();
    expect(await place({}, form({ itemId, txnId: row!.id, after: '1' }))).toEqual({ message: 'Saved. $500.00 came off what they owe.' });
    expect(balanceOf(itemId)).toBe(150_000);
    expect((await place({}, form({ itemId, txnId: row!.id, after: '0' }))).message).toContain('already in the balance of Jul 1');
    expect(balanceOf(itemId)).toBe(200_000);
  });
});

describe('checking the balance', () => {
  const balance = (itemId: number, over: Record<string, string | number> = {}) => form({ itemId, asOfDate: '2026-09-15', balance: '1,950', ...over });

  it('puts it in as one line and says how far off the app was', async () => {
    const itemId = loan();
    expect(await check({}, balance(itemId))).toEqual({ message: 'Balance saved. It is $50.00 less than the app had.' });
    expect(balanceOf(itemId)).toBe(195_000);
    expect(await check({}, balance(itemId, { asOfDate: '2026-09-16' }))).toEqual({ message: 'Balance saved. The app had the same.' });
    expect(await check({}, balance(itemId, { asOfDate: '2026-09-17', balance: '1,960.10' }))).toEqual({ message: 'Balance saved. It is $10.10 more than the app had.' });
  });

  it('leaves a payment that came after it where it is when the figure is put right', async () => {
    const itemId = loan({ currentBalanceCents: 80_000, balanceAsOfDate: TODAY });
    await record({}, payment(itemId, { amount: '100', paidOn: TODAY }));
    expect(owing(itemId)).toBe(70_000);
    expect(loanOnDay(itemId, TODAY)).toMatchObject({ owingCents: null });
    const said = await check({}, form({ itemId, asOfDate: TODAY, balance: '850', change: 'on' }));
    expect(said).toEqual({ message: 'Balance saved.' });
    expect(owing(itemId)).toBe(75_000);
    // A new check of that day is what is owed with everything in it.
    await check({}, form({ itemId, asOfDate: TODAY, balance: '760' }));
    expect(owing(itemId)).toBe(76_000);
  });

  it('is held against the day without what came after it, when it is put right', async () => {
    const itemId = loan();
    await check({}, form({ itemId, asOfDate: TODAY, balance: '1900' }));
    await record({}, payment(itemId, { amount: '100', paidOn: TODAY }));
    expect(loanOnDay(itemId, TODAY).owingCents).toBe(190_000);
    expect(loanOnDay(itemId, TODAY, true).owingCents).toBe(200_000);
  });

  it('says that a newer one still decides', async () => {
    const itemId = loan();
    await check({}, balance(itemId));
    expect(await check({}, balance(itemId, { asOfDate: '2026-08-15', balance: '1,990' }))).toEqual({
      message: 'Balance saved. The one of Sep 15 is newer, so what is owed today still counts from that.',
    });
    expect(balanceOf(itemId)).toBe(195_000);
  });

  it('can leave the interest so far to go on building up', async () => {
    const itemId = loan({ name: 'Line of credit', loanDirection: 'owed', interestRateBps: 600, interestRateBasis: 'apr_daily', postingDay: 1 });
    await check({}, balance(itemId, { balance: '2,000' }));
    const whole = owing(itemId);
    await check({}, balance(itemId, { balance: '2,000', leavesOutInterest: 'on' }));
    expect(owing(itemId)).toBeGreaterThan(whole);
    expect(balanceOf(itemId)).toBe(200_000);
  });

  it('refuses a day or an amount that cannot be right', async () => {
    const itemId = loan();
    const says = async (over: Record<string, string | number>) => (await check({}, balance(itemId, over))).error;
    expect(await says({ asOfDate: '2026-13-01' })).toBe('Enter the day of the balance.');
    expect(await says({ asOfDate: '2026-09-19' })).toBe('That day has not come yet.');
    expect(await says({ asOfDate: '2026-06-01' })).toBe('The loan started on Jul 1. Pick that day or a later one.');
    expect(await says({ balance: '' })).toBe('Enter the balance.');
    expect(listLoanAnchors(itemId)).toHaveLength(1);
  });

  it('is the loan’s owner’s, or an admin’s', async () => {
    const itemId = loan();
    const sam = insertTestUser(t.db, { name: 'Sam', username: 'sam' });
    currentUser = { id: sam, name: 'Sam', username: 'sam', role: 'member', visibility: 'household' };
    expect((await check({}, balance(itemId))).error).toBe(NOT_YOURS_ERROR);
    const anchorId = listLoanAnchors(itemId)[0]!.id;
    expect((await deleteBalance({}, form({ itemId, anchorId }))).error).toBe(NOT_YOURS_ERROR);
    expect((await restoreBalance({}, form({ itemId, anchorId }))).error).toBe(NOT_YOURS_ERROR);
  });

  it('can be taken out, and put back', async () => {
    const itemId = loan();
    await check({}, balance(itemId));
    const [first, second] = listLoanAnchors(itemId);
    expect(await deleteBalance({}, form({ itemId, anchorId: second!.id }))).toEqual({ message: 'Balance deleted.' });
    expect(balanceOf(itemId)).toBe(200_000);
    expect((await deleteBalance({}, form({ itemId, anchorId: second!.id }))).error).toBe('That balance has already been deleted.');
    expect((await deleteBalance({}, form({ itemId, anchorId: first!.id }))).error).toContain('This is the only balance here');
    expect(await restoreBalance({}, form({ itemId, anchorId: second!.id }))).toEqual({ message: 'The balance is back.' });
    expect(balanceOf(itemId)).toBe(195_000);
  });

  it('never reaches a balance of another loan', async () => {
    const own = loan();
    const other = loan({ name: 'Loan to Sam' });
    const [theirs] = listLoanAnchors(other);
    expect((await deleteBalance({}, form({ itemId: own, anchorId: theirs!.id }))).error).toBe('That balance has already been deleted.');
    expect(listLoanAnchors(other)[0]!.retractedAt).toBeNull();
  });
});

/** The file is stored after the figures, so a refused save leaves nothing that no screen lists. */
describe('the statement file behind a balance', () => {
  const PDF = '%PDF-1.7\n%%EOF\n';
  function statement(itemId: number, over: Record<string, string> = {}, bytes: string | null = PDF): FormData {
    const data = form({ itemId, asOfDate: '2026-09-15', balance: '1,950', keepStatement: 'on', ...over });
    if (bytes !== null) data.set('statement', new File([bytes], 'statement.pdf', { type: 'application/pdf' }));
    return data;
  }
  const receipts = () => t.sqlite.prepare('select id, warranty_item_id as item from warranty_receipts order by id').all() as { id: number; item: number }[];
  const latest = () =>
    t.sqlite.prepare('select receipt_id as receipt, prefilled_from as prefilled from loan_anchors order by id desc limit 1').get() as {
      receipt: number | null;
      prefilled: string | null;
    };

  it('becomes a document of the loan, which the balance points at', async () => {
    const itemId = loan();
    expect((await check({}, statement(itemId))).error).toBeUndefined();
    const [kept] = receipts();
    expect(kept).toMatchObject({ item: itemId });
    expect(latest().receipt).toBe(kept!.id);
  });

  it('is not stored when the balance is refused', async () => {
    const itemId = loan();
    expect((await check({}, statement(itemId, { asOfDate: '2026-06-01' }))).error).toBe('The loan started on Jul 1. Pick that day or a later one.');
    expect(receipts()).toHaveLength(0);
    expect(fs.readdirSync(dataDir, { recursive: true }).filter((name) => String(name).endsWith('.pdf'))).toEqual([]);
  });

  it('is left alone when its bytes do not read as a PDF, and the answer says so', async () => {
    const itemId = loan();
    const said = await check({}, statement(itemId, {}, 'date,balance\n2026-09-15,1950.00\n'));
    expect(said.message).toContain('The file was not kept: it is not a PDF.');
    expect(receipts()).toHaveLength(0);
    expect(latest().receipt).toBeNull();
    expect(balanceOf(itemId)).toBe(195_000);
  });

  it('is noted as where the figures came from, kept or not', async () => {
    const itemId = loan();
    await check({}, statement(itemId, { prefilledFrom: 'pdf' }));
    expect(latest().prefilled).toBe('pdf');
    const sheet = statement(itemId, { asOfDate: '2026-09-16', prefilledFrom: 'csv' }, null);
    sheet.delete('keepStatement');
    await check({}, sheet);
    expect(latest()).toEqual({ receipt: null, prefilled: 'csv' });
    await check({}, statement(itemId, { asOfDate: '2026-09-17', prefilledFrom: 'elsewhere' }));
    expect(latest().prefilled).toBeNull();
    expect(receipts()).toHaveLength(2);
  });
});

describe('the day interest counts from', () => {
  it('refuses a day that is not one or has not come, a loan with no rate, and one that is gone', async () => {
    const itemId = loan();
    const on = async (day: string, id = itemId) => (await countFrom({}, form({ itemId: id, day }))).error;
    expect(await on('2026-13-40')).toBe('Invalid request.');
    expect(await on('2026-09-19')).toBe('That day has not come yet.');
    expect(await on('2026-07-05', 999_999)).toBe('That one no longer exists.');
    expect(await on('2026-07-05')).toContain('Nothing changed.');
  });

  it('moves it, and answers with the day it was, for the Undo', async () => {
    const itemId = loan();
    addRateChange({ itemId, effectiveFrom: '2026-08-10', rateBps: 600, basis: 'apr_daily', actorUserId: alex });
    expect(await countFrom({}, form({ itemId, day: '2026-07-01' }))).toEqual({ message: 'Interest is counted from Jul 1 now.', from: '2026-08-10' });
  });
});
