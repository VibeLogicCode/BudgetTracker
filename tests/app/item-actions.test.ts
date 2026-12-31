import { MATCHING_KIND_ERROR } from '@/lib/warranty/constants';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { todayIso } from '@/lib/dates';
import { listLoanAnchors, setLoanAnchor } from '@/lib/loans';
import { sql } from 'drizzle-orm';
import { createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { nowIso } from '@/lib/clock';

let currentUser: { id: number; name: string; username: string; role: 'admin' | 'member'; visibility: 'household' | 'self' } = {
  id: 1,
  name: 'Alex',
  username: 'alex',
  role: 'member',
  visibility: 'household',
};
let originHeaders = { origin: 'http://nas.local:3000', host: 'nas.local:3000' };

vi.mock('@/lib/auth/session', () => ({
  requireUser: vi.fn(async () => currentUser),
}));

vi.mock('next/headers', () => ({
  headers: async () => new Headers(originHeaders),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));
import { revalidatePath } from 'next/cache';

class RedirectSignal extends Error {
  constructor(readonly to: string) {
    super(`NEXT_REDIRECT:${to}`);
  }
}

vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new RedirectSignal(to);
  },
}));

// CRITICAL 1: 'use server' files may export only async functions (Next 15) — the module
// under test cannot also export CROSS_ORIGIN_ERROR. The canonical string lives in
// @/lib/auth/csrf, imported directly here.
import { CROSS_ORIGIN_ERROR } from '@/lib/auth/csrf';
// IMPORTANT 3: a namespace import, not just named ones, so the exhaustiveness check below
// (`Object.keys(warrantyActions)`) reflects the module's REAL export list — a future export
// added to actions.ts without also adding a case to `cases` fails that test immediately,
// instead of silently dodging the cross-origin-first guarantee.
import * as warrantyActions from '@/app/(app)/bills/item-actions';
import {
  addInstallmentAction,
  attachReceiptsAction,
  countInterestFromAction,
  createWarrantyAction,
  deleteLoanRuleAction,
  deleteReceiptAction,
  deleteWarrantyAction,
  editInstallmentAction,
  reconcileLoanAction,
  recordLoanPaymentAction,
  retractLoanAnchorAction,
  recomputeLoanBalanceAction,
  removeInstallmentAction,
  reRunOcrAction,
  saveLoanRuleAction,
  setInstallmentPaidAction,
  unlinkLedgerTransactionAction,
  updateWarrantyAction,
} from '@/app/(app)/bills/item-actions';
import { MAX_RULES_PER_LOAN, assignTransactionToLoan, itemLedger, listLoanRules, unassignTransactionFromLoan } from '@/lib/loans';
import { attachStagedReceipts, createWarrantyItem, getWarrantyItem, getWarrantyReceipt, listWarrantyReceipts } from '@/lib/warranty/items';
import { MAX_FILES_PER_UPLOAD, receiptFileExists } from '@/lib/warranty/receipts';
import { writeSidecar, writeStagedReceipt } from '@/lib/warranty/staging';
import { OCR_QUEUE_MAX_DEPTH, enqueueOcrJob, resetOcrQueueForTests } from '@/lib/warranty/ocr/queue';
import { setOcrEngineForTests } from '@/lib/warranty/ocr/engine';
import { listInstallments } from '@/lib/warranty/installments';
import { createItemType, listItemTypes } from '@/lib/warranty/types';
import { HOUSEHOLD_VIEWER, NOT_YOURS_ERROR, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { listAudit } from '@/lib/audit';

// v1.13.0 ruling R3: a household-visibility, admin-role stand-in used ONLY to read back state for
// assertions after an action runs -- never the viewer an action itself is exercised as. Its id (0)
// never matches a real seeded user; ownerScope() doesn't care, because visibility/role alone decide
// whether a read is scoped, not whether the id is real.
const ADMIN: Viewer = { id: 0, role: 'admin', visibility: 'household' };

let current: TestDb | null = null;
let dataDir: string;
let originalDataDir: string | undefined;
let ownerId: number;

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-warranty-actions-'));
  originalDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
  originHeaders = { origin: 'http://nas.local:3000', host: 'nas.local:3000' };
  current = createSeededTestDb();
  ownerId = insertTestUser(current.db, { name: 'Alex', username: 'alex' });
  currentUser = { id: ownerId, name: 'Alex', username: 'alex', role: 'member', visibility: 'household' };
  resetOcrQueueForTests();
  setOcrEngineForTests({ recognize: async () => ({ text: 'engine text' }) });
});

afterEach(() => {
  setOcrEngineForTests(null);
  resetOcrQueueForTests();
  current?.cleanup();
  current = null;
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function formData(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

function baseFields(over: Record<string, string> = {}): Record<string, string> {
  return {
    kind: 'warranty',
    name: 'Fridge',
    vendor: 'Home Depot',
    model: 'GDT645SYNFS',
    serial: '',
    purchaseDate: '2026-08-16',
    warrantyMonths: '24',
    price: '$1,299.99',
    ownerUserId: String(ownerId),
    transactionId: '',
    notes: '',
    staged: '[]',
    /*
      v1.48.0, D1. The real form's select always posts a value, and readInterestRateBasis drops it
      again when no rate was typed -- so this is safe on a warranty and required on a loan. Putting
      it in the base rather than in each loan case keeps the edit bodies below matching what a
      browser would actually send.
    */
    interestRateBasis: 'apr_monthly',
    ...over,
  };
}

/** Runs a redirecting action and returns the path it redirected to. */
async function redirectPath(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof RedirectSignal) return error.to;
    throw error;
  }
  throw new Error('expected a redirect');
}

/**
 * v1.3.1: baseFields() plus a fresh loan-kind type, so the loan fieldset's readers fire.
 *
 * v1.48.0 adds the two fields the real form now always posts for a loan: a basis (D1 refuses a
 * rate without one) and an as-of date for the balance. The as-of date is TODAY so that no posting
 * period has closed -- these tests are about the readers round-tripping what was typed, and a
 * ledger quietly adding a month of interest underneath them would be testing something else.
 */
function loanForm(over: Record<string, string> = {}): Record<string, string> {
  return baseFields({
    kind: 'loan',
    principal: '',
    interestRate: '',
    interestRateBasis: 'apr_monthly',
    // todayIso(), NOT toISOString().slice(0,10): the app works in local dates, and an evening run
    // in a western timezone would otherwise date this fixture's statement a day AHEAD of the one
    // the action writes -- which is the very confusion v1.48.0 exists to remove.
    balanceAsOfDate: todayIso(),
    currentBalance: '',
    ...over,
  });
}

/** Most recently created item -- for tests that don't need the redirect path itself. */
function latestItem() {
  const row = current!.db.get<{ id: number }>(sql`select id from warranty_items order by id desc limit 1`);
  return getWarrantyItem(row.id, ADMIN)!;
}

/**
 * A loan-kind item, seeded directly through the data layer (synchronous, no action/redirect
 * dance) so tests exercising the rule actions can set up fixtures inline.
 */
function seedLoanItem(opts: { balanceCents?: number } = {}): number {
  const loanType = createItemType(`Loan ${randomUUID()}`, 'loan');
  return createWarrantyItem({
    name: 'Car Loan',
    vendor: null,
    model: null,
    serial: null,
    purchaseDate: '2026-01-01',
    warrantyMonths: null,
    isLifetime: false,
    priceCents: null,
    ownerUserId: ownerId,
    transactionId: null,
    typeId: loanType.id,
    notes: null,
    principalCents: 3_000_000,
    // v1.48.0, D1: a rate needs a basis. These fixtures are about linking payments, so they
    // carry no rate at all rather than switching on a ledger no assertion here looks at.
    interestRateBps: null, interestRateBasis: null,
    currentBalanceCents: opts.balanceCents ?? 2_000_000,
    balanceUpdatedAt: nowIso(),
  });
}

describe('cross-origin rejection comes FIRST (MUST-13.1)', () => {
  const cases: [string, (fd: FormData) => Promise<{ error?: string }>][] = [
    ['createWarrantyAction', (fd) => createWarrantyAction({}, fd)],
    ['updateWarrantyAction', (fd) => updateWarrantyAction({}, fd)],
    ['deleteWarrantyAction', (fd) => deleteWarrantyAction({}, fd)],
    // v1.47.0: reconciling a loan to a statement writes a human balance, so it is refused
    // cross-origin before it reads anything, like every other writer here.
    ['reconcileLoanAction', (fd) => reconcileLoanAction({}, fd)],
    // Reported 2026-09-19: a payment entered by hand, back-dated. It writes a transaction, so it
    // carries the same origin gate every other write on this page does.
    ['recordLoanPaymentAction', (fd) => recordLoanPaymentAction({}, fd)],
    ['retractLoanAnchorAction', (fd) => retractLoanAnchorAction({}, fd)],
    ['attachReceiptsAction', (fd) => attachReceiptsAction({}, fd)],
    ['deleteReceiptAction', (fd) => deleteReceiptAction({}, fd)],
    ['reRunOcrAction', (fd) => reRunOcrAction({}, fd)],
    ['saveLoanRuleAction', (fd) => saveLoanRuleAction({}, fd)],
    ['deleteLoanRuleAction', (fd) => deleteLoanRuleAction(fd)],
    // v1.12.0: the three bill-installment actions (share this file's action-first origin check).
    ['addInstallmentAction', (fd) => addInstallmentAction({}, fd)],
    ['editInstallmentAction', (fd) => editInstallmentAction({}, fd)],
    ['removeInstallmentAction', (fd) => removeInstallmentAction({}, fd)],
    ['setInstallmentPaidAction', (fd) => setInstallmentPaidAction({}, fd)],
    // Item 6 (v1.16.0 plan): the Linked transactions card's own Unlink.
    ['unlinkLedgerTransactionAction', (fd) => unlinkLedgerTransactionAction({}, fd)],
    // Item 6 (v1.21.0 backlog): the balance repair action.
    ['recomputeLoanBalanceAction', (fd) => recomputeLoanBalanceAction({}, fd)],
    ['countInterestFromAction', (fd) => countInterestFromAction({}, fd)],
  ];

  it.each(cases)('%s refuses a mismatched Origin without touching the database', async (_name, run) => {
    originHeaders = { origin: 'http://evil.example', host: 'nas.local:3000' };
    const before = current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c;
    const result = await run(formData(baseFields({ itemId: '1', receiptId: '1' })));
    expect(result.error).toBe(CROSS_ORIGIN_ERROR);
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(before);
  });

  it.each(cases)('%s refuses a self-only member', async (_name, run) => {
    currentUser = { ...currentUser, visibility: 'self' };
    expect((await run(formData(baseFields({ itemId: '1', receiptId: '1' })))).error).toBe(SELF_ONLY_ERROR);
  });

  // IMPORTANT 3: a hardcoded 6-entry list above can't catch a future action added to
  // actions.ts without also being added to `cases` — it would silently ship unguarded. This
  // compares the fixture map against the module's REAL runtime export list, so a drift in
  // either direction fails immediately.
  it('the fixture map above covers exactly the module\'s exported actions', () => {
    const guarded = cases.map(([name]) => name).sort();
    const exported = Object.keys(warrantyActions).sort();
    expect(guarded).toEqual(exported);
  });
});

describe('createWarrantyAction', () => {
  it('creates the item, converts the price to cents, and redirects to the detail page', async () => {
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields())));
    expect(to).toMatch(/^\/bills\/\d+$/);
    const id = Number(to.split('/').pop());
    const item = getWarrantyItem(id, ADMIN)!;
    expect(item.name).toBe('Fridge');
    expect(item.priceCents).toBe(129999);
    expect(item.expiryDate).toBe('2028-08-16');
    expect(item.ownerUserId).toBe(ownerId);
  });

  it('stores a positive magnitude even if the price arrives signed (§17.26)', async () => {
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields({ price: '-1299.99' }))));
    expect(getWarrantyItem(Number(to.split('/').pop()), ADMIN)!.priceCents).toBe(129999);
  });

  it('handles the Lifetime checkbox by clearing the term', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction({}, formData(baseFields({ isLifetime: 'on', warrantyMonths: '' }))),
    );
    const item = getWarrantyItem(Number(to.split('/').pop()), ADMIN)!;
    expect(item.isLifetime).toBe(true);
    expect(item.warrantyMonths).toBeNull();
    expect(item.expiryDate).toBeNull();
  });

  it('rejects lifetime combined with a term', async () => {
    const result = await createWarrantyAction({}, formData(baseFields({ isLifetime: 'on', warrantyMonths: '12' })));
    expect(result.error).toContain('lifetime');
  });

  it('rejects a future purchase date, a name over 200 chars and a non-numeric price', async () => {
    const tomorrow = '2999-01-01';
    expect((await createWarrantyAction({}, formData(baseFields({ purchaseDate: tomorrow })))).error).toBeTruthy();
    expect((await createWarrantyAction({}, formData(baseFields({ name: 'x'.repeat(201) })))).error).toBeTruthy();
    expect((await createWarrantyAction({}, formData(baseFields({ price: 'lots' })))).error).toBeTruthy();
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
  });

  it('commits staged receipts with the item', async () => {
    const stagingId = writeStagedReceipt(JPEG, 'image/jpeg', 1);
    writeSidecar(stagingId, { status: 'done', text: 'STAGED WORD' });
    const to = await redirectPath(() =>
      createWarrantyAction(
        {},
        formData(baseFields({ staged: JSON.stringify([{ stagingId, originalFilename: 'till.jpg' }]) })),
      ),
    );
    const receipts = listWarrantyReceipts(Number(to.split('/').pop()));
    expect(receipts).toHaveLength(1);
    expect(receipts[0].originalFilename).toBe('till.jpg');
    expect(receipts[0].ocrStatus).toBe('done');
  });

  // IMPORTANT 2(a): stagedSchema.safeParse (not .parse) means a shape mismatch never leaks a
  // raw ZodError.message (a JSON dump of `.issues`) to the user.
  it('rejects a malformed staged payload with a written message, not a raw ZodError dump', async () => {
    const result = await createWarrantyAction({}, formData(baseFields({ staged: '{"not":"an array"}' })));
    expect(result.error).toBe('That upload is no longer valid. Please choose the files again.');
    expect(result.error).not.toContain('{');
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
  });

  // IMPORTANT 2(b): invalid JSON must not leak the parser's raw SyntaxError text.
  it('rejects invalid JSON in the staged payload without leaking the parser error', async () => {
    const result = await createWarrantyAction({}, formData(baseFields({ staged: 'not-json' })));
    expect(result.error).toBe('That upload is no longer valid. Please choose the files again.');
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
  });

  // M4: the staged array is capped at MAX_FILES_PER_UPLOAD — an unbounded array must not
  // reach the write transaction.
  it('rejects a staged payload longer than the per-upload cap', async () => {
    const many = Array.from({ length: MAX_FILES_PER_UPLOAD + 1 }, (_, i) => ({
      stagingId: randomUUID(),
      originalFilename: `f${i}.jpg`,
    }));
    const result = await createWarrantyAction({}, formData(baseFields({ staged: JSON.stringify(many) })));
    expect(result.error).toBeTruthy();
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
  });

  // IMPORTANT 2(c): ownerUserId/transactionId are only shape-checked by zod; a value that
  // does not exist reaches the FK constraint and must not leak "FOREIGN KEY constraint
  // failed" — it must read the same as a precheck would have written.
  it('refuses a nonexistent owner without leaking the raw SQLite FK error', async () => {
    const result = await createWarrantyAction({}, formData(baseFields({ ownerUserId: '999999' })));
    expect(result.error).toBe('That person or transaction no longer exists.');
    expect(result.error).not.toMatch(/FOREIGN KEY/i);
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
  });

  it('refuses a nonexistent transactionId without leaking the raw SQLite FK error', async () => {
    const result = await createWarrantyAction({}, formData(baseFields({ transactionId: '999999' })));
    expect(result.error).toBe('That person or transaction no longer exists.');
    expect(result.error).not.toMatch(/FOREIGN KEY/i);
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
  });

  it('accepts a transactionId and links the two', async () => {
    const accountId = insertTestAccount(current!.db, { name: 'Joint Chequing' });
    const txn = current!.db.get<{ id: number }>(sql`
      insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, created_by, created_at, updated_at)
      values (${accountId}, '2026-08-16', 'HOME DEPOT', 'HOME DEPOT', -129999, ${ownerId}, ${nowIso()}, ${nowIso()})
      returning id`);
    const to = await redirectPath(() =>
      createWarrantyAction({}, formData(baseFields({ transactionId: String(txn.id) }))),
    );
    expect(getWarrantyItem(Number(to.split('/').pop()), ADMIN)!.transactionId).toBe(txn.id);
  });

  it('files a bill that repeats as a subscription', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction({}, formData(baseFields({ kind: 'subscription' }))),
    );
    const item = getWarrantyItem(Number(to.split('/').pop()), ADMIN)!;
    expect(item.typeName).toBe('Subscription');
    expect(item.isSubscription).toBe(true);
  });

  it('files a warranty with no type of its own', async () => {
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields())));
    const item = getWarrantyItem(Number(to.split('/').pop()), ADMIN)!;
    expect(item.typeId).toBeNull();
    expect(item.kind).toBe('warranty');
  });

  it('takes the kind from the form alone: a type posted beside it is ignored, a missing kind is refused', async () => {
    const mortgage = createItemType('Mortgage', 'loan');
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields({ typeId: String(mortgage.id) }))));
    expect(getWarrantyItem(Number(to.split('/').pop()), ADMIN)!.kind).toBe('warranty');
    for (const kind of ['', 'contract', 'mortgage']) {
      expect((await createWarrantyAction({}, formData(baseFields({ kind })))).error).toBe('Invalid request.');
    }
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(1);
  });

  it('gives a bill its own category, and refuses one that is gone', async () => {
    const category = current!.db.get<{ id: number }>(sql`select id from categories limit 1`).id;
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields({ kind: 'bill', categoryId: String(category) }))));
    expect(getWarrantyItem(Number(to.split('/').pop()), ADMIN)!.budgetCategoryId).toBe(category);
    const refused = await createWarrantyAction({}, formData(baseFields({ kind: 'bill', categoryId: '999999' })));
    expect(refused.error).toBe('That category no longer exists.');
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(1);
  });

  /** Spec 2026-09-30 §2.1: amount due and due date ride the create form for a bill. */
  it('creates a bill with its first installment when amount due and due date are given', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction({}, formData(baseFields({ kind: 'bill', amountDue: '312.44', dueDate: '2026-11-24' }))),
    );
    const id = Number(to.split('/').pop());
    const rows = current!.db.all<{ due_date: string; amount_cents: number }>(
      sql`select due_date, amount_cents from bill_installments where item_id = ${id}`,
    );
    expect(rows).toEqual([{ due_date: '2026-11-24', amount_cents: 31244 }]);
  });

  /** Review focus 2. */
  it('stores the magnitude of a signed amount due', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction({}, formData(baseFields({ kind: 'bill', amountDue: '-312.44', dueDate: '2026-11-24' }))),
    );
    const id = Number(to.split('/').pop());
    expect(current!.db.get<{ a: number }>(sql`select amount_cents as a from bill_installments where item_id = ${id}`).a).toBe(31244);
  });

  /** Review focus 1. */
  it('refuses half a pair with one sentence, and saves nothing', async () => {
    const before = current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c;
    const result = await createWarrantyAction({}, formData(baseFields({ kind: 'bill', amountDue: '312.44', dueDate: '' })));
    expect(result.error).toBe('Enter both the amount due and the due date, or leave both blank.');
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(before);
  });

  it('refuses the other half of a pair -- a due date with no amount -- the same way', async () => {
    const before = current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c;
    const result = await createWarrantyAction({}, formData(baseFields({ kind: 'bill', amountDue: '', dueDate: '2026-10-31' })));
    expect(result.error).toBe('Enter both the amount due and the due date, or leave both blank.');
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(before);
  });

  /** Both were filled in, so the pair sentence would tell a person to do what they already did. */
  it('refuses an amount due that is not a number with the add-installment sentence, and saves nothing', async () => {
    const before = current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c;
    const result = await createWarrantyAction({}, formData(baseFields({ kind: 'bill', amountDue: 'abc', dueDate: '2026-10-31' })));
    expect(result.error).toBe('Amount is not a number.');
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(before);
  });

  it('refuses a zero amount due with the installment sentence, and saves nothing', async () => {
    const before = current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c;
    const result = await createWarrantyAction({}, formData(baseFields({ kind: 'bill', amountDue: '0', dueDate: '2026-10-31' })));
    expect(result.error).toBe('Amount must be more than zero.');
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(before);
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from bill_installments`).c).toBe(0);
  });

  it('creates a bill with no installment when both are blank -- the schedule comes later', async () => {
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields({ kind: 'bill' }))));
    const id = Number(to.split('/').pop());
    expect(current!.db.get<{ n: number }>(sql`select count(*) as n from bill_installments where item_id = ${id}`).n).toBe(0);
  });

  /** Review focus 3. */
  it('ignores the pair for a kind that has no installments', async () => {
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields({ amountDue: '12.00', dueDate: '2026-10-31' }))));
    const id = Number(to.split('/').pop());
    expect(current!.db.get<{ n: number }>(sql`select count(*) as n from bill_installments where item_id = ${id}`).n).toBe(0);
  });

  /** Review focus 3: half a pair is not a bill's problem to report on a warranty -- the save goes ahead. */
  it('saves a warranty that posts only an amount due, and writes no installment', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction({}, formData(baseFields({ kind: 'warranty', amountDue: '12.00' }))),
    );
    const id = Number(to.split('/').pop());
    expect(current!.db.get<{ n: number }>(sql`select count(*) as n from bill_installments`).n).toBe(0);
  });
});

// v1.3.0 user request: billing cycle + amount for subscriptions/contracts.
describe('createWarrantyAction — billing cycle and amount', () => {
  it('accepts billingCycle/billingAmount for a subscription type and stores cents', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction(
        {},
        formData(baseFields({ kind: 'subscription', billingCycle: 'monthly', billingAmount: '15.99' })),
      ),
    );
    const item = getWarrantyItem(Number(to.split('/').pop()), ADMIN)!;
    expect(item.billingCycle).toBe('monthly');
    expect(item.billingAmountCents).toBe(1599);
  });

  it('leaves billing fields null when omitted, even for a subscription type', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction({}, formData(baseFields({ kind: 'subscription' }))),
    );
    const item = getWarrantyItem(Number(to.split('/').pop()), ADMIN)!;
    expect(item.billingCycle).toBeNull();
    expect(item.billingAmountCents).toBeNull();
  });

  it('rejects an invalid billing cycle value with a written message', async () => {
    const result = await createWarrantyAction(
      {},
      formData(baseFields({ kind: 'subscription', billingCycle: 'weekly' })),
    );
    expect(result.error).toBe('Billing must be Monthly or Annual.');
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
  });

  it('rejects a non-numeric billing amount with a written message', async () => {
    const result = await createWarrantyAction(
      {},
      formData(baseFields({ kind: 'subscription', billingAmount: 'lots' })),
    );
    expect(result.error).toBeTruthy();
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
  });

  it('refuses billing fields on a warranty-kind type and writes nothing', async () => {
    const result = await createWarrantyAction(
      {},
      formData(baseFields({ kind: 'warranty', billingCycle: 'monthly', billingAmount: '9.99' })),
    );
    expect(result.error).toBeTruthy();
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
  });

  it('refuses billing fields on an untyped item and writes nothing', async () => {
    const result = await createWarrantyAction({}, formData(baseFields({ billingCycle: 'monthly' })));
    expect(result.error).toBeTruthy();
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
  });

  it('refuses a PAIRED billing cycle+amount on an untyped item (the kind rule alone, not the pairing rule)', async () => {
    const result = await createWarrantyAction(
      {},
      formData(baseFields({ billingCycle: 'monthly', billingAmount: '9.99' })),
    );
    expect(result.error).toBeTruthy();
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
  });

  // review fix: cycle and amount must be entered together, or not at all.
  describe('billing cycle and amount must be a pair', () => {
    it('rejects a cycle with no amount, with the written pairing message', async () => {
      const result = await createWarrantyAction(
        {},
        formData(baseFields({ kind: 'subscription', billingCycle: 'monthly' })),
      );
      expect(result.error).toBe('Enter both a billing cycle and an amount, or neither.');
      expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
    });

    it('rejects an amount with no cycle, with the written pairing message', async () => {
      const result = await createWarrantyAction(
        {},
        formData(baseFields({ kind: 'subscription', billingAmount: '9.99' })),
      );
      expect(result.error).toBe('Enter both a billing cycle and an amount, or neither.');
      expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_items`).c).toBe(0);
    });

    it('accepts both set together, and neither set at all', async () => {
      const to = await redirectPath(() =>
        createWarrantyAction(
          {},
          formData(baseFields({ kind: 'subscription', billingCycle: 'monthly', billingAmount: '9.99' })),
        ),
      );
      const item = getWarrantyItem(Number(to.split('/').pop()), ADMIN)!;
      expect(item.billingCycle).toBe('monthly');
      expect(item.billingAmountCents).toBe(999);
    });
  });
});

// v1.14.0 (spec BU): readLoanDirection follows readBillingCycle's own shape exactly -- '' means
// "no seed" -> the column's own default, anything else must be one of the two values.
describe('createWarrantyAction — loan direction (spec BU)', () => {
  it('an empty loanDirection field means owed (the same shape readBillingCycle has)', async () => {
    // An old cached page, or a form this app did not render, posts nothing at all -- that must
    // mean the default, not a refusal.
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields({ loanDirection: '' }))));
    const item = getWarrantyItem(Number(to.split('/').pop()), ADMIN)!;
    expect(item.loanDirection).toBe('owed');
  });

  it('stores lent when the form says so', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction({}, formData(loanForm({ loanDirection: 'lent' }))),
    );
    const item = getWarrantyItem(Number(to.split('/').pop()), ADMIN)!;
    expect(item.loanDirection).toBe('lent');
  });

  it('refuses a value that is neither', async () => {
    const result = await createWarrantyAction({}, formData(loanForm({ loanDirection: 'given' })));
    expect(result?.error).toMatch(/direction/i);
  });
});

describe('updateWarrantyAction', () => {
  it('updates fields and recomputes expiry', async () => {
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields())));
    const id = Number(to.split('/').pop());
    const result = await updateWarrantyAction(
      {},
      formData(baseFields({ itemId: String(id), name: 'Dishwasher', warrantyMonths: '12' })),
    );
    expect(result.message).toBeTruthy();
    const item = getWarrantyItem(id, ADMIN)!;
    expect(item.name).toBe('Dishwasher');
    expect(item.expiryDate).toBe('2027-08-16');
  });

  // Bug fix (v1.2.4): the success message used to say "Warranty updated." unconditionally --
  // wrong for a subscription/contract/loan. An untyped item (as created by baseFields() above,
  // which omits typeId) still reads as a plain warranty by the same fallback the client
  // components use.
  it('says "Warranty updated." for an untyped item', async () => {
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields())));
    const id = Number(to.split('/').pop());
    const result = await updateWarrantyAction({}, formData(baseFields({ itemId: String(id) })));
    expect(result.message).toBe('Warranty updated.');
  });

  it('calls a subscription a bill', async () => {
    const to = await redirectPath(
      () => createWarrantyAction({}, formData(baseFields({ kind: 'subscription' }))),
    );
    const id = Number(to.split('/').pop());
    const result = await updateWarrantyAction(
      {},
      formData(baseFields({ itemId: String(id), kind: 'subscription' })),
    );
    expect(result.message).toBe('Bill updated.');
  });

  it('errors on an unknown item id', async () => {
    const result = await updateWarrantyAction({}, formData(baseFields({ itemId: '99999' })));
    expect(result.error).toBeTruthy();
  });

  /** The kind decides what every other figure on the item means, so an edit can never move it. */
  it('keeps the kind an item was added with, whatever an edit posts', async () => {
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields())));
    const id = Number(to.split('/').pop());
    const laptop = listItemTypes().find((t) => t.name === 'Laptop')!;
    const result = await updateWarrantyAction(
      {},
      formData(baseFields({ itemId: String(id), name: 'Renamed', kind: 'loan', typeId: String(laptop.id) })),
    );
    expect(result.error).toBeUndefined();
    expect(getWarrantyItem(id, ADMIN)).toMatchObject({ name: 'Renamed', typeId: null, kind: 'warranty' });
  });
});

describe('addInstallmentAction with a photo of the bill', () => {
  const water = () =>
    createWarrantyItem({
      name: 'Water',
      vendor: null,
      model: null,
      serial: null,
      purchaseDate: '2026-01-05',
      warrantyMonths: null,
      isLifetime: false,
      priceCents: null,
      ownerUserId: ownerId,
      transactionId: null,
      typeId: createItemType(`Bill ${randomUUID()}`, 'bill').id,
      notes: null,
    });
  const due = (itemId: number, staged: string) =>
    addInstallmentAction({}, formData({ itemId: String(itemId), dueDate: '2027-01-12', amount: '312.44', staged }));

  it('keeps the photo it was read from', async () => {
    const itemId = water();
    const stagingId = writeStagedReceipt(JPEG, 'image/jpeg', 1);
    const result = await due(itemId, JSON.stringify([{ stagingId, originalFilename: 'water.jpg' }]));
    expect(result.message).toMatch(/added\.$/);
    expect(listWarrantyReceipts(itemId)).toMatchObject([{ originalFilename: 'water.jpg' }]);
  });

  it('adds the date even when the photo is gone, and says so', async () => {
    const itemId = water();
    const result = await due(itemId, JSON.stringify([{ stagingId: randomUUID(), originalFilename: 'water.jpg' }]));
    expect(result.message).toContain('The file could not be kept.');
    expect(listInstallments(itemId, '2026-12-28', 30)).toHaveLength(1);
  });

  it('adds nothing when the files it is sent make no sense', async () => {
    const itemId = water();
    expect((await due(itemId, 'not-json')).error).toBeTruthy();
    expect(listInstallments(itemId, '2026-12-28', 30)).toEqual([]);
  });
});

describe('deleteWarrantyAction', () => {
  it('removes the item, its receipt rows, its FTS entries and its files, then redirects', async () => {
    const stagingId = writeStagedReceipt(JPEG, 'image/jpeg', 1);
    writeSidecar(stagingId, { status: 'done', text: 'DOOMED WORD' });
    const to = await redirectPath(() =>
      createWarrantyAction(
        {},
        formData(baseFields({ staged: JSON.stringify([{ stagingId, originalFilename: 'till.jpg' }]) })),
      ),
    );
    const id = Number(to.split('/').pop());
    const stored = listWarrantyReceipts(id)[0].storedFilename;

    expect(await redirectPath(() => deleteWarrantyAction({}, formData({ itemId: String(id) })))).toBe('/bills?tab=warranties');
    expect(getWarrantyItem(id, ADMIN)).toBeNull();
    expect(receiptFileExists(stored)).toBe(false);
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_receipts`).c).toBe(0);
    expect(current!.db.get<{ c: number }>(sql`select count(*) as c from warranty_search`).c).toBe(0);
  });
});

// M8: pins §1.3 — warranty items are household-shared, not ownership-gated. Guards against a
// future access-control check creeping in on update/delete.
// M8, revised for v1.13.0 ruling R3: this used to pin "ownership is attribution only, not access
// control" for BOTH update and delete. R3 splits the two -- EDITING a household-shared item stays
// open to every member regardless of ownership (a household shares its subscriptions and its
// contracts); DELETING one does not (see the R3 describe block below, which pins the delete side).
describe('household sharing (§1.3): editing stays open to every member, delete does not (ruling R3)', () => {
  it('lets a member who does not own the item update it, but refuses them the delete', async () => {
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields())));
    const id = Number(to.split('/').pop());
    expect(getWarrantyItem(id, ADMIN)!.ownerUserId).toBe(ownerId);

    const otherId = insertTestUser(current!.db, { name: 'Sam', username: 'sam', role: 'member' });
    currentUser = { id: otherId, name: 'Sam', username: 'sam', role: 'member', visibility: 'household' };

    const updateResult = await updateWarrantyAction(
      {},
      formData(baseFields({ itemId: String(id), name: 'Renamed by Sam' })),
    );
    expect(updateResult.message).toBeTruthy();
    expect(getWarrantyItem(id, ADMIN)!.name).toBe('Renamed by Sam');

    const deleteResult = await deleteWarrantyAction({}, formData({ itemId: String(id) }));
    expect(deleteResult.error).toBe(NOT_YOURS_ERROR);
    expect(getWarrantyItem(id, ADMIN)).not.toBeNull();
  });
});

describe('attachReceiptsAction / deleteReceiptAction / reRunOcrAction', () => {
  it('attaches to an existing item and warns about a duplicate without blocking it', async () => {
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields())));
    const id = Number(to.split('/').pop());

    const first = writeStagedReceipt(JPEG, 'image/jpeg', 1);
    await attachReceiptsAction(
      {},
      formData({ itemId: String(id), staged: JSON.stringify([{ stagingId: first, originalFilename: 'a.jpg' }]) }),
    );
    const second = writeStagedReceipt(JPEG, 'image/jpeg', 1);
    const result = await attachReceiptsAction(
      {},
      formData({ itemId: String(id), staged: JSON.stringify([{ stagingId: second, originalFilename: 'a.jpg' }]) }),
    );
    expect(listWarrantyReceipts(id)).toHaveLength(2);
    expect(result.message).toContain('already');
  });

  it('deletes one receipt', async () => {
    const stagingId = writeStagedReceipt(JPEG, 'image/jpeg', 1);
    const to = await redirectPath(() =>
      createWarrantyAction(
        {},
        formData(baseFields({ staged: JSON.stringify([{ stagingId, originalFilename: 'a.jpg' }]) })),
      ),
    );
    const id = Number(to.split('/').pop());
    const receipt = listWarrantyReceipts(id)[0];
    const result = await deleteReceiptAction({}, formData({ receiptId: String(receipt.id) }));
    expect(result.message).toBeTruthy();
    expect(listWarrantyReceipts(id)).toHaveLength(0);
    expect(receiptFileExists(receipt.storedFilename)).toBe(false);
  });

  it('re-runs OCR and is safe to click twice', async () => {
    const stagingId = writeStagedReceipt(JPEG, 'image/jpeg', 1);
    writeSidecar(stagingId, { status: 'failed', error: 'OCR timed out.' });
    const to = await redirectPath(() =>
      createWarrantyAction(
        {},
        formData(baseFields({ staged: JSON.stringify([{ stagingId, originalFilename: 'a.jpg' }]) })),
      ),
    );
    const receipt = listWarrantyReceipts(Number(to.split('/').pop()))[0];
    expect((await reRunOcrAction({}, formData({ receiptId: String(receipt.id) }))).message).toBeTruthy();
    expect((await reRunOcrAction({}, formData({ receiptId: String(receipt.id) }))).message).toBeTruthy();
  });

  it('says the reader is busy and leaves the receipt as it was when the OCR queue is full', async () => {
    const stagingId = writeStagedReceipt(JPEG, 'image/jpeg', 1);
    writeSidecar(stagingId, { status: 'failed', error: 'OCR timed out.' });
    const to = await redirectPath(() =>
      createWarrantyAction(
        {},
        formData(baseFields({ staged: JSON.stringify([{ stagingId, originalFilename: 'a.jpg' }]) })),
      ),
    );
    const receipt = listWarrantyReceipts(Number(to.split('/').pop()))[0];
    setOcrEngineForTests({ recognize: () => new Promise(() => {}) });
    try {
      // The first job holds the reader; the rest wait behind it.
      enqueueOcrJob({ kind: 'staged', stagingId: writeStagedReceipt(JPEG, 'image/jpeg', 1) });
      for (let index = 0; index < OCR_QUEUE_MAX_DEPTH; index += 1) {
        enqueueOcrJob({ kind: 'staged', stagingId: randomUUID() });
      }
      const result = await reRunOcrAction({}, formData({ receiptId: String(receipt.id) }));
      expect(result.error).toBe('The receipt reader is busy. Try again in a few minutes.');
      expect(getWarrantyReceipt(receipt.id)?.ocrStatus).toBe('failed');
    } finally {
      resetOcrQueueForTests();
    }
  });

  it('errors on unknown ids instead of throwing', async () => {
    expect((await deleteReceiptAction({}, formData({ receiptId: '99999' }))).error).toBeTruthy();
    expect((await reRunOcrAction({}, formData({ receiptId: '99999' }))).error).toBeTruthy();
    expect((await deleteReceiptAction({}, formData({ receiptId: 'abc' }))).error).toBeTruthy();
  });
});

describe('MUST-14.4 / MUST-14.7 / MUST-14.14: the loan readers and the rule actions', () => {
  it('the three readers parse and round-trip, and the rate becomes basis points', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction(
        {},
        formData(loanForm({ principal: '28,000.00', interestRate: '5.49', currentBalance: '$19,550.00' })),
      ),
    );
    const item = getWarrantyItem(Number(to.split('/').pop()), ADMIN)!;
    expect(item.principalCents).toBe(2_800_000);
    expect(item.interestRateBps).toBe(549);
    expect(item.currentBalanceCents).toBe(1_955_000);
    // MUST-14.2 / MUST-11.8: the anchor is written here, and only here.
    expect(item.balanceUpdatedAt).not.toBeNull();
  });

  it('an empty balance sets BOTH the balance and the anchor to null', async () => {
    await redirectPath(() => createWarrantyAction({}, formData(loanForm({ currentBalance: '' }))));
    const item = latestItem();
    expect(item.currentBalanceCents).toBeNull();
    expect(item.balanceUpdatedAt).toBeNull();
  });

  it('both rule actions reject a cross-origin request first', async () => {
    originHeaders = { origin: 'http://evil.example', host: 'nas.local:3000' };
    expect((await saveLoanRuleAction({}, formData({ itemId: '1', merchantContains: 'HONDA' }))).error).toBe(CROSS_ORIGIN_ERROR);
    expect((await deleteLoanRuleAction(formData({ id: '1', itemId: '1' }))).error).toBe(CROSS_ORIGIN_ERROR);
  });

  it('refuses fewer than three characters, the sixth rule, and a duplicate — each with its fixed wording', async () => {
    const itemId = seedLoanItem();
    expect((await saveLoanRuleAction({}, formData({ itemId: String(itemId), merchantContains: 'HO' }))).error).toBe(
      'Use at least three characters, or this will match almost everything.',
    );
    for (let i = 0; i < MAX_RULES_PER_LOAN; i += 1) {
      await saveLoanRuleAction({}, formData({ itemId: String(itemId), merchantContains: `RULE${i}` }));
    }
    expect((await saveLoanRuleAction({}, formData({ itemId: String(itemId), merchantContains: 'ONEMORE' }))).error).toBe(
      'No more than five names.',
    );
    const second = seedLoanItem();
    await saveLoanRuleAction({}, formData({ itemId: String(second), merchantContains: 'HONDA FIN' }));
    expect((await saveLoanRuleAction({}, formData({ itemId: String(second), merchantContains: 'HONDA FIN' }))).error).toBe(
      'That name is already here.',
    );
  });

  it('MUST-14.14: revalidateAll covers /transactions and /reports', async () => {
    const itemId = seedLoanItem();
    vi.mocked(revalidatePath).mockClear();
    await saveLoanRuleAction({}, formData({ itemId: String(itemId), merchantContains: 'HONDA FIN' }));
    const calls = vi.mocked(revalidatePath).mock.calls.map((call) => call[0]);
    expect(calls).toContain('/transactions');
    expect(calls).toContain('/reports');
  });

  // Task 9 review finding (MED), carried into this task: the edit form used to omit the four
  // loan money fields entirely, and readItemInput() normalises an absent field to null -- so
  // editing only the item's NAME used to silently wipe principal/rate/balance/anchor on every
  // loan.
  //
  // F7 fix-round: what THIS test actually proves is narrower than the fix as a whole. The
  // FormData below is hand-built with principal/interestRate/currentBalance already populated
  // -- exactly what a FIXED edit form would submit -- so this is an ACTION-layer round-trip
  // proof: given a resubmission that carries the values forward, updateWarrantyAction does not
  // wipe them and (F6 fix-round) does not move the anchor when the balance is unchanged. It
  // would pass just as well against the PRE-fix client, because the bug lived entirely in
  // EditForm never rendering/submitting these fields in the first place -- that half of the
  // fix (the fieldset is actually seeded from the item, so a real edit form really does
  // resubmit them) is proven separately, by warranty-detail-client.test.tsx's "seeds the edit
  // form's loan fields from the item's existing values" test, which reads the rendered
  // <input>s' own values rather than constructing FormData by hand.
  //
  // balanceUpdatedAt is asserted BYTE-IDENTICAL, not merely non-null (F6 fix-round):
  // readItemInput() only re-stamps the anchor when the parsed balance actually DIFFERS from
  // what's already stored, so an unrelated edit that resubmits the same figure must not move
  // it at all.
  it('regression (Task 9 review, MED / F6 fix-round): the ACTION round-trips principal/rate/balance/anchor when an edit resubmits them unchanged', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction({}, formData(loanForm({ principal: '30,000.00', interestRate: '5.49', currentBalance: '25,000.00' }))),
    );
    const id = Number(to.split('/').pop());
    const before = getWarrantyItem(id, ADMIN)!;
    expect(before.currentBalanceCents).not.toBeNull();

    const result = await updateWarrantyAction(
      {},
      formData(
        baseFields({
          itemId: String(id),
          typeId: String(before.typeId),
          name: 'Renamed Loan',
          principal: '30,000.00',
          interestRate: '5.49',
          currentBalance: '25,000.00',
          // Fix wave item 4: a real (post-fix) edit form also posts the seed it was rendered
          // with, here the same figure the field itself carries -- an untouched field.
          currentBalanceSeed: '25,000.00',
        }),
      ),
    );
    expect(result.message).toBeTruthy();

    const after = getWarrantyItem(id, ADMIN)!;
    expect(after.name).toBe('Renamed Loan');
    expect(after.principalCents).toBe(before.principalCents);
    expect(after.interestRateBps).toBe(before.interestRateBps);
    expect(after.currentBalanceCents).toBe(before.currentBalanceCents);
    expect(after.balanceUpdatedAt).toBe(before.balanceUpdatedAt);
  });

  it('F6 fix-round: a CHANGED balance still gets a fresh anchor', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction({}, formData(loanForm({ principal: '30,000.00', interestRate: '5.49', currentBalance: '25,000.00' }))),
    );
    const id = Number(to.split('/').pop());
    const before = getWarrantyItem(id, ADMIN)!;

    await updateWarrantyAction(
      {},
      formData(
        baseFields({
          itemId: String(id),
          typeId: String(before.typeId),
          principal: '30,000.00',
          interestRate: '5.49',
          currentBalance: '24,000.00',
          currentBalanceSeed: '25,000.00',
        }),
      ),
    );
    const after = getWarrantyItem(id, ADMIN)!;
    expect(after.currentBalanceCents).toBe(2_400_000);
    expect(after.balanceUpdatedAt).not.toBeNull();
    /*
      v1.48.0, D5. balance_updated_at is now a DATE, derived from the statement's as-of day rather
      than the instant of the save -- that is what stopped an evening save printing tomorrow. Two
      edits on the same day therefore share it, so the fresh-anchor claim is checked where the fact
      now lives: a new row in the loan's statement history.
    */
    expect(listLoanAnchors(id).at(-1)).toMatchObject({ balanceCents: 2_400_000, source: 'form' });
  });
});

/**
 * Fix wave item 4 (final pre-tag fix wave, LOW): readItemInput() used to decide "was the
 * balance touched by this submit" by comparing the posted figure against whatever is stored
 * in the database AT SAVE TIME (getWarrantyItem, fetched fresh in updateWarrantyAction). A
 * matcher rule can move that stored value while an edit form sits open in a browser tab; the
 * form's own visible field is a controlled React input seeded once at mount and never
 * refetches, so it keeps posting the STALE pre-move figure. The old comparison read that as
 * "the balance changed" (stale != freshly-moved) and used the posted, stale value --
 * silently reverting the automatic move on a completely unrelated (e.g. name-only) save.
 *
 * The fix compares the posted balance against `currentBalanceSeed` instead: the value the
 * form was rendered with, posted back unconditionally alongside the visible field
 * (warranty-detail-client.tsx). Only a figure that differs from ITS OWN seed can be a real
 * edit; an untouched field can therefore never overwrite a balance that moved underneath it.
 */
describe('Fix wave item 4: the seed decides "untouched", not the live stored value', () => {
  it('a matcher moving the balance while the form is open survives a name-only save; the anchor does not move', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction({}, formData(loanForm({ principal: '30,000.00', interestRate: '5.49', currentBalance: '25,000.00' }))),
    );
    const id = Number(to.split('/').pop());
    const before = getWarrantyItem(id, ADMIN)!;
    expect(before.currentBalanceCents).toBe(2_500_000);

    // The matcher rule moves the balance directly, exactly as a real matched payment does
    // (MUST-11.8: never touches balance_updated_at), WHILE the edit form -- rendered with the
    // OLD $25,000.00 figure -- is still open in a browser tab.
    current!.sqlite.prepare(`update warranty_items set current_balance_cents = ? where id = ?`).run(2_000_000, id);

    // The tab submits a name-only change: the visible field still shows the STALE $25,000.00
    // it was rendered with (a controlled input, never refetched), and the seed field posts
    // that exact same stale figure, because it too was seeded from what the page loaded.
    const result = await updateWarrantyAction(
      {},
      formData(
        baseFields({
          itemId: String(id),
          typeId: String(before.typeId),
          name: 'Renamed Loan',
          principal: '30,000.00',
          interestRate: '5.49',
          currentBalance: '25,000.00',
          currentBalanceSeed: '25,000.00',
        }),
      ),
    );
    expect(result.message).toBeTruthy();

    const after = getWarrantyItem(id, ADMIN)!;
    expect(after.name).toBe('Renamed Loan');
    // The automatic move survives: the stale $25,000.00 the tab had did NOT clobber it.
    expect(after.currentBalanceCents).toBe(2_000_000);
    // And the human anchor was not stamped -- nothing the person did counts as an edit.
    expect(after.balanceUpdatedAt).toBe(before.balanceUpdatedAt);
  });

  it('a real edit still writes, even though the stored value also moved underneath it', async () => {
    const to = await redirectPath(() =>
      createWarrantyAction({}, formData(loanForm({ principal: '30,000.00', interestRate: '5.49', currentBalance: '25,000.00' }))),
    );
    const id = Number(to.split('/').pop());
    const before = getWarrantyItem(id, ADMIN)!;

    current!.sqlite.prepare(`update warranty_items set current_balance_cents = ? where id = ?`).run(2_000_000, id);

    const result = await updateWarrantyAction(
      {},
      formData(
        baseFields({
          itemId: String(id),
          typeId: String(before.typeId),
          principal: '30,000.00',
          interestRate: '5.49',
          currentBalance: '24,000.00',
          currentBalanceSeed: '25,000.00',
        }),
      ),
    );
    expect(result.message).toBeTruthy();

    const after = getWarrantyItem(id, ADMIN)!;
    // The person's own new figure wins -- not the stale seed, and not whatever the matcher
    // left behind either.
    expect(after.currentBalanceCents).toBe(2_400_000);
    expect(after.balanceUpdatedAt).not.toBeNull();
    /*
      v1.48.0, D5. balance_updated_at is now a DATE, derived from the statement's as-of day rather
      than the instant of the save -- that is what stopped an evening save printing tomorrow. Two
      edits on the same day therefore share it, so the fresh-anchor claim is checked where the fact
      now lives: a new row in the loan's statement history.
    */
    expect(listLoanAnchors(id).at(-1)).toMatchObject({ balanceCents: 2_400_000, source: 'form' });
  });
});

describe('F9 fix-round: the backfill checkbox only treats "on" as checked', () => {
  it('an omitted backfill field skips backfillLoanRule entirely (no "past payments linked" copy)', async () => {
    const itemId = seedLoanItem();
    const result = await saveLoanRuleAction({}, formData({ itemId: String(itemId), merchantContains: 'HONDA FIN' }));
    expect(result.message).toBe('Name added. It finds payments from now on.');
  });

  it('backfill="on" still runs the historical pass', async () => {
    const itemId = seedLoanItem();
    const result = await saveLoanRuleAction(
      {},
      formData({ itemId: String(itemId), merchantContains: 'HONDA FIN', backfill: 'on' }),
    );
    expect(result.message).toMatch(/past payments? linked/);
  });
});

describe('F10 fix-round: deleteLoanRuleAction verifies the rule belongs to itemId', () => {
  it('refuses to delete a rule that exists but belongs to a DIFFERENT item', async () => {
    const itemA = seedLoanItem();
    const itemB = seedLoanItem();
    await saveLoanRuleAction({}, formData({ itemId: String(itemA), merchantContains: 'HONDA FIN' }));
    const ruleId = listLoanRules(itemA)[0]!.id;

    const result = await deleteLoanRuleAction(formData({ id: String(ruleId), itemId: String(itemB) }));
    expect(result.error).toBe('That name no longer exists.');
    // Untouched -- still there under its real item.
    expect(listLoanRules(itemA)).toHaveLength(1);
  });

  it('deletes the rule when the pair actually matches', async () => {
    const itemId = seedLoanItem();
    await saveLoanRuleAction({}, formData({ itemId: String(itemId), merchantContains: 'HONDA FIN' }));
    const ruleId = listLoanRules(itemId)[0]!.id;

    const result = await deleteLoanRuleAction(formData({ id: String(ruleId), itemId: String(itemId) }));
    expect(result.message).toBeTruthy();
    expect(listLoanRules(itemId)).toHaveLength(0);
  });

  // S-02: deleteLoanRuleAction discarded requireUser()'s return and never checked the item at
  // all -- a self-scoped member could delete any household member's loan matching rule.
});

/** A plain (non-loan) warranty item owned by `ownerUserId`, seeded directly through the data layer. */
function seedItem(ownerUserId: number, name = 'Item'): number {
  return createWarrantyItem({
    name,
    vendor: null,
    model: null,
    serial: null,
    purchaseDate: '2026-01-01',
    warrantyMonths: null,
    isLifetime: false,
    priceCents: null,
    ownerUserId,
    transactionId: null,
    typeId: null,
    notes: null,
  });
}

describe('ruling R3: destructive actions are owner-or-admin, and are recorded', () => {
  let adminId: number;
  let memberId: number;
  let adminOwnedItemId: number;
  let memberOwnedItemId: number;
  let receiptOnAdminItem: number;

  beforeEach(() => {
    adminId = insertTestUser(current!.db, { name: 'Admin', role: 'admin' });
    memberId = insertTestUser(current!.db, { name: 'Sam', role: 'member' });
    adminOwnedItemId = seedItem(adminId, 'Admin Item');
    memberOwnedItemId = seedItem(memberId, 'Member Item');

    const stagingId = writeStagedReceipt(JPEG, 'image/jpeg', 1);
    writeSidecar(stagingId, { status: 'done', text: 'admin receipt text' });
    [receiptOnAdminItem] = attachStagedReceipts(adminOwnedItemId, [{ stagingId, originalFilename: 'a.jpg' }]);
  });

  it('a member deleting another person item is refused and the row survives', async () => {
    currentUser = { id: memberId, name: 'Sam', username: 'sam', role: 'member', visibility: 'household' };
    const form = new FormData();
    form.set('itemId', String(adminOwnedItemId));
    expect((await deleteWarrantyAction({}, form)).error).toBe(NOT_YOURS_ERROR);
    expect(getWarrantyItem(adminOwnedItemId, ADMIN)).not.toBeNull();
    expect(listAudit()).toEqual([]);
  });

  it('an owner deleting their own item succeeds and appends exactly one audit row', async () => {
    currentUser = { id: memberId, name: 'Sam', username: 'sam', role: 'member', visibility: 'household' };
    const form = new FormData();
    form.set('itemId', String(memberOwnedItemId));
    // redirect() throws by design -- a successful delete signals via a thrown RedirectSignal.
    await expect(deleteWarrantyAction({}, form)).rejects.toThrow();
    expect(getWarrantyItem(memberOwnedItemId, ADMIN)).toBeNull();
    const audit = listAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      userId: memberId,
      action: 'delete_item',
      entity: 'warranty_items',
      entityId: memberOwnedItemId,
    });
  });

  it('an admin may delete anyone item, and the audit row names the admin', async () => {
    currentUser = { id: adminId, name: 'Admin', username: 'admin', role: 'admin', visibility: 'household' };
    const form = new FormData();
    form.set('itemId', String(memberOwnedItemId));
    await expect(deleteWarrantyAction({}, form)).rejects.toThrow();
    expect(listAudit()[0]?.userId).toBe(adminId);
  });

  it('a member deleting a receipt on another person item is refused', async () => {
    currentUser = { id: memberId, name: 'Sam', username: 'sam', role: 'member', visibility: 'household' };
    const form = new FormData();
    form.set('receiptId', String(receiptOnAdminItem));
    expect((await deleteReceiptAction({}, form)).error).toBe(NOT_YOURS_ERROR);
    expect(getWarrantyReceipt(receiptOnAdminItem)).not.toBeNull();
  });
});

/** A real transaction row, inserted the same way every other test in this file does. */
function seedTransaction(accountId: number, over: Partial<{ date: string; merchant: string; amountCents: number }> = {}): number {
  const merchant = over.merchant ?? 'HONDA FIN';
  return current!.db.get<{ id: number }>(sql`
    insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, created_by, created_at, updated_at)
    values (${accountId}, ${over.date ?? '2026-06-14'}, ${merchant}, ${merchant}, ${over.amountCents ?? -450_00}, ${ownerId}, ${nowIso()}, ${nowIso()})
    returning id`).id;
}

describe('unlinkLedgerTransactionAction (item 6, v1.16.0 plan)', () => {
  it('unlinks a loan payment (unassignTransactionFromLoan) and the ledger row disappears', async () => {
    const itemId = seedLoanItem({ balanceCents: 200_000 });
    const accountId = insertTestAccount(current!.db, { name: 'Chequing' });
    const txnId = seedTransaction(accountId);
    expect(assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId }).linked).toBe(true);
    expect(itemLedger(itemId, HOUSEHOLD_VIEWER).rows).toHaveLength(1);

    const result = await unlinkLedgerTransactionAction({}, formData({ itemId: String(itemId), txnId: String(txnId) }));
    expect(result.message).toBeTruthy();
    expect(itemLedger(itemId, HOUSEHOLD_VIEWER).rows).toHaveLength(0);
  });

  it('unlinks a paid bill installment (the un-mark path) and the ledger row disappears', async () => {
    const billItemId = createWarrantyItem({
      name: 'Property Tax',
      vendor: null,
      model: null,
      serial: null,
      purchaseDate: '2024-01-15',
      warrantyMonths: null,
      isLifetime: true,
      priceCents: null,
      ownerUserId: ownerId,
      transactionId: null,
      typeId: createItemType(`Bill ${randomUUID()}`, 'bill').id,
      notes: null,
    });
    const accountId = insertTestAccount(current!.db, { name: 'Chequing' });
    const txnId = seedTransaction(accountId, { merchant: 'CITY TAX OFFICE', amountCents: -120_000 });
    const installmentId = current!.db.get<{ id: number }>(
      sql`insert into bill_installments (item_id, due_date, amount_cents, paid_at, paid_txn_id, created_at)
          values (${billItemId}, '2026-06-15', 120000, ${nowIso()}, ${txnId}, ${nowIso()}) returning id`,
    ).id;
    expect(itemLedger(billItemId, HOUSEHOLD_VIEWER).rows).toMatchObject([{ txnId, source: 'installment' }]);

    const result = await unlinkLedgerTransactionAction({}, formData({ itemId: String(billItemId), txnId: String(txnId) }));
    expect(result.message).toBeTruthy();
    expect(itemLedger(billItemId, HOUSEHOLD_VIEWER).rows).toHaveLength(0);
    const row = current!.db.get<{ paidAt: string | null; paidTxnId: number | null }>(
      sql`select paid_at as paidAt, paid_txn_id as paidTxnId from bill_installments where id = ${installmentId}`,
    );
    expect(row.paidAt).toBeNull();
    expect(row.paidTxnId).toBeNull();
  });

  it('refuses when the transaction is not actually linked to this item', async () => {
    const itemId = seedLoanItem();
    const result = await unlinkLedgerTransactionAction({}, formData({ itemId: String(itemId), txnId: '999999' }));
    expect(result.error).toBe('That transaction is no longer part of this.');
  });

  // Authorization: the SAME viewer guard every other action in this file uses (getWarrantyItem),
  // not a new one -- a self-scoped viewer who cannot see the item at all must be refused exactly
  // like every other action's "unknown item" case, never widened into a different message that
  // would leak whether the item exists.
});

describe('recomputeLoanBalanceAction (item 6, v1.21.0 backlog)', () => {
  it('recomputes and reports the corrected figure', async () => {
    const itemId = seedLoanItem({ balanceCents: 1_955_000 });
    const accountId = insertTestAccount(current!.db, { name: 'Chequing' });
    const txnId = seedTransaction(accountId, { amountCents: -45_000 });
    expect(assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId }).linked).toBe(true);
    expect(getWarrantyItem(itemId, currentUser)?.currentBalanceCents).toBe(1_910_000);

    const result = await recomputeLoanBalanceAction({}, formData({ itemId: String(itemId) }));
    expect(result.message).toBe('Worked out again: $19,100.00.');
    expect(getWarrantyItem(itemId, currentUser)?.currentBalanceCents).toBe(1_910_000);
  });

  it('refuses a bill-kind item -- there is no balance for it to recompute', async () => {
    const billItemId = createWarrantyItem({
      name: 'Property Tax',
      vendor: null,
      model: null,
      serial: null,
      purchaseDate: '2024-01-15',
      warrantyMonths: null,
      isLifetime: true,
      priceCents: null,
      ownerUserId: ownerId,
      transactionId: null,
      typeId: createItemType(`Bill ${randomUUID()}`, 'bill').id,
      notes: null,
    });
    const result = await recomputeLoanBalanceAction({}, formData({ itemId: String(billItemId) }));
    expect(result.error).toBe(MATCHING_KIND_ERROR);
  });

  it('refuses a loan with no balance being tracked', async () => {
    const itemId = seedLoanItem();
    current!.db.run(sql`update warranty_items set current_balance_cents = null, balance_updated_at = null where id = ${itemId}`);
    const result = await recomputeLoanBalanceAction({}, formData({ itemId: String(itemId) }));
    expect(result.error).toBe('This loan has no balance being tracked yet.');
  });
});

describe('countInterestFromAction', () => {
  it('refuses a day that is not one or has not come, a loan with no rate, and one that is gone', async () => {
    const itemId = seedLoanItem();
    const on = async (day: string, id = itemId) => (await countInterestFromAction({}, formData({ itemId: String(id), day }))).error;
    expect(await on('2026-13-40')).toBe('Invalid request.');
    expect(await on('2999-01-01')).toBe('Interest cannot be counted from a day after today.');
    expect(await on('2024-01-15', 999_999)).toBe('That one no longer exists.');
    current!.sqlite.prepare('delete from loan_rate_history where item_id = ?').run(itemId);
    expect(await on('2024-01-15')).toContain('Nothing changed.');
  });
});

/**
 * Review A10. The statement PDF was stored BEFORE the anchor row that references it, so a refused
 * date -- or any other failure below it -- left the file on disk with a warranty_receipts row
 * nothing pointed at. The sweep will not collect it (it is a real row) and no screen lists it.
 */
describe('A10: the statement file is stored after the statement row', () => {
  function statementForm(over: Record<string, string> = {}, bytes: Buffer = Buffer.from('%PDF-1.7\n%%EOF\n')): FormData {
    const itemId = seedLoanItem({ balanceCents: 1_000_000 });
    const fd = new FormData();
    fd.set('itemId', String(itemId));
    fd.set('asOfDate', todayIso());
    fd.set('statementBalance', '9500.00');
    fd.set('keepStatement', 'on');
    for (const [key, value] of Object.entries(over)) fd.set(key, value);
    fd.set('statement', new File([new Uint8Array(bytes)], 'statement.pdf', { type: 'application/pdf' }));
    return fd;
  }

  const receiptCount = () =>
    (current!.db.get<{ n: number }>(sql`select count(*) as n from warranty_receipts`) ?? { n: 0 }).n;

  it('stores nothing when the statement itself is refused', async () => {
    const before = receiptCount();
    /*
      A date BEFORE the loan started. This is the reachable orphan: the bound is checked after the
      file handling used to run, so the old order wrote the PDF, stored a warranty_receipts row,
      and then returned an error -- leaving a row nothing referenced.
    */
    const result = await reconcileLoanAction({}, statementForm({ asOfDate: '2025-06-01' }));
    expect(result.error).toBe('The statement date is before the loan started.');
    expect(receiptCount()).toBe(before);
  });

  it('keeps the statement and points the row at it on a good save', async () => {
    const result = await reconcileLoanAction({}, statementForm());
    expect(result.error).toBeUndefined();
    const anchor = current!.db.get<{ receipt_id: number | null }>(
      sql`select receipt_id from loan_anchors where source = 'reconcile' order by id desc limit 1`,
    );
    expect(anchor?.receipt_id).not.toBeNull();
  });

  it('says in the history that the figures came from a file, kept or not', async () => {
    const lastSource = () =>
      current!.db.get<{ prefilled_from: string | null }>(sql`select prefilled_from from loan_anchors where source = 'reconcile' order by id desc limit 1`)
        ?.prefilled_from;
    await reconcileLoanAction({}, statementForm({ prefilledFrom: 'pdf' }));
    expect(lastSource()).toBe('pdf');
    const before = receiptCount();
    const sheet = statementForm({ prefilledFrom: 'csv' });
    sheet.delete('statement');
    sheet.delete('keepStatement');
    await reconcileLoanAction({}, sheet);
    expect(lastSource()).toBe('csv');
    expect(receiptCount()).toBe(before);
    await reconcileLoanAction({}, statementForm({ prefilledFrom: 'elsewhere' }));
    expect(lastSource()).toBeNull();
  });

  it('keeps a statement file only when its bytes read as a PDF, and says so', async () => {
    const before = receiptCount();
    const result = await reconcileLoanAction({}, statementForm({}, Buffer.from('date,balance\n2026-09-01,9500.00\n')));
    expect(result.error).toBeUndefined();
    expect(result.message).toContain('The file was not kept: it is not a PDF.');
    expect(receiptCount()).toBe(before);
    const anchor = current!.db.get<{ receipt_id: number | null }>(
      sql`select receipt_id from loan_anchors where source = 'reconcile' order by id desc limit 1`,
    );
    expect(anchor?.receipt_id).toBeNull();
  });
});

/**
 * Reported 2026-09-19: a loan needed a manual payment option for a payment that was not in
 * transactions, back-datable, that recomputes the interest.
 *
 * The answer had been no: a loan's balance could only be moved by importing the transaction first
 * and linking it. Cash, an e-transfer nobody has imported, or a month of payments entered after the
 * fact had no route in at all.
 */
describe('recordLoanPaymentAction: a payment entered by hand', () => {
  function loanWithLedger(): number {
    const itemId = seedLoanItem({ balanceCents: 1_000_000 });
    current!.sqlite
      .prepare("update warranty_items set interest_rate_bps = 1200, interest_rate_basis = 'apr_monthly' where id = ?")
      .run(itemId);
    setLoanAnchor({
      itemId,
      asOfDate: '2026-06-01',
      balanceCents: 1_000_000,
      source: 'reconcile',
      actorUserId: ownerId,
      at: new Date('2026-06-01T12:00:00.000Z'),
    });
    return itemId;
  }

  function payment(itemId: number, over: Record<string, string> = {}): FormData {
    const accountId = insertTestAccount(current!.db, { name: `Chequing ${randomUUID()}` });
    const fd = new FormData();
    fd.set('itemId', String(itemId));
    fd.set('accountId', String(accountId));
    fd.set('amount', '450.00');
    fd.set('paidOn', todayIso());
    for (const [key, value] of Object.entries(over)) fd.set(key, value);
    return fd;
  }

  const balanceOf = (itemId: number) =>
    current!.db.get<{ b: number }>(sql`select current_balance_cents as b from warranty_items where id = ${itemId}`).b;

  it('writes a real transaction, links it, and takes it off the balance', async () => {
    const itemId = loanWithLedger();
    const before = balanceOf(itemId);

    const result = await recordLoanPaymentAction({}, payment(itemId));

    expect(result.error).toBeUndefined();
    expect(result.message).toMatch(/Payment of \$450\.00 recorded/);
    /*
      The seed's own clock is the statement date, so nothing was due yet when it was written --
      linking this payment is what runs the catch-up. The balance is therefore the statement, plus
      every cycle that has closed since, less the payment: stated against the postings themselves
      rather than a figure typed here, which would only be this test agreeing with itself.
    */
    const posted = current!.db.get<{ total: number }>(
      sql`select coalesce(sum(interest_cents), 0) as total from loan_postings where item_id = ${itemId}`,
    ).total;
    expect(posted).toBeGreaterThan(0);
    expect(balanceOf(itemId)).toBe(before + posted - 45_000);
    // MUST-13.2: it is an ordinary transaction, so every other total in the app still sees it.
    const txn = current!.db.get<{ amount: number; date: string }>(
      sql`select amount_cents as amount, date from transactions order by id desc limit 1`,
    );
    expect(txn.amount).toBe(-45_000);
    expect(current!.db.get<{ n: number }>(sql`select count(*) as n from loan_payments`).n).toBe(1);
  });

  /**
   * The point of the feature, as an A/B rather than a hand-computed figure: the SAME payment, the
   * same loan, differing only in its date. Paid back in June it has been reducing the balance every
   * cycle since, so the interest charged after it is smaller and the loan ends up lower than the
   * identical payment made today.
   */
  it('applies a back-dated payment at its own date and works the interest out again', async () => {
    const backdated = loanWithLedger();
    await recordLoanPaymentAction({}, payment(backdated, { paidOn: '2026-06-15', amount: '1000.00' }));

    const todayPaid = loanWithLedger();
    await recordLoanPaymentAction({}, payment(todayPaid, { paidOn: todayIso(), amount: '1000.00' }));

    expect(balanceOf(backdated)).toBeLessThan(balanceOf(todayPaid));
  });

  it('refuses a date in the future or before the loan started', async () => {
    const itemId = loanWithLedger();
    expect((await recordLoanPaymentAction({}, payment(itemId, { paidOn: '2099-01-01' }))).error).toBe(
      'A payment cannot be dated after today.',
    );
    expect((await recordLoanPaymentAction({}, payment(itemId, { paidOn: '2020-01-01' }))).error).toBe(
      'That date is before the loan started.',
    );
    expect(current!.db.get<{ n: number }>(sql`select count(*) as n from transactions`).n).toBe(0);
  });

  it('refuses an amount that is not one, and a non-loan item', async () => {
    const itemId = loanWithLedger();
    expect((await recordLoanPaymentAction({}, payment(itemId, { amount: 'soon' }))).error).toBe('Enter how much was paid.');

    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields())));
    const warrantyId = Number(to.split('/').pop());
    expect((await recordLoanPaymentAction({}, payment(warrantyId))).error).toBe('Only a loan takes payments this way.');
  });

  it('v1.58.1: an account that only holds a typed balance is refused for everyone', async () => {
    const itemId = loanWithLedger();
    const asset = insertTestAccount(current!.db, { name: 'Family Home', type: 'asset' });

    const result = await recordLoanPaymentAction({}, payment(itemId, { accountId: String(asset) }));

    expect(result.error).toBe('That account only holds a balance you type in.');
    expect(current!.db.get<{ n: number }>(sql`select count(*) as n from transactions`).n).toBe(0);
  });

  /** Money lent OUT: a repayment received is money in, so the transaction is positive (ruling P4). */
  it('records a repayment on a lent loan as money coming in', async () => {
    const itemId = loanWithLedger();
    current!.sqlite.prepare("update warranty_items set loan_direction = 'lent' where id = ?").run(itemId);

    await recordLoanPaymentAction({}, payment(itemId));

    expect(
      current!.db.get<{ amount: number }>(sql`select amount_cents as amount from transactions order by id desc limit 1`)
        .amount,
    ).toBe(45_000);
  });
});

describe('v1.58.1: updateWarrantyAction owner changes', () => {
  async function seedItemOwnedByAlice(): Promise<number> {
    const to = await redirectPath(() => createWarrantyAction({}, formData(baseFields())));
    return Number(to.split('/').pop());
  }

  it('a household member who does not own the item cannot reassign it, but can edit other fields', async () => {
    const id = await seedItemOwnedByAlice();
    const samId = insertTestUser(current!.db, { name: 'Sam', username: 'sam', role: 'member' });
    currentUser = { id: samId, name: 'Sam', username: 'sam', role: 'member', visibility: 'household' };

    const reassign = await updateWarrantyAction({}, formData(baseFields({ itemId: String(id), ownerUserId: String(samId) })));
    expect(reassign.error).toBe(NOT_YOURS_ERROR);
    expect(getWarrantyItem(id, ADMIN)!.ownerUserId).toBe(ownerId);

    const rename = await updateWarrantyAction({}, formData(baseFields({ itemId: String(id), name: 'Dishwasher' })));
    expect(rename.error).toBeUndefined();
    expect(getWarrantyItem(id, ADMIN)!.name).toBe('Dishwasher');
    expect(getWarrantyItem(id, ADMIN)!.ownerUserId).toBe(ownerId);
  });

  it('the owner and an admin can reassign it', async () => {
    const id = await seedItemOwnedByAlice();
    const samId = insertTestUser(current!.db, { name: 'Sam', username: 'sam', role: 'member' });

    const byOwner = await updateWarrantyAction({}, formData(baseFields({ itemId: String(id), ownerUserId: String(samId) })));
    expect(byOwner.error).toBeUndefined();
    expect(getWarrantyItem(id, ADMIN)!.ownerUserId).toBe(samId);

    const adminId = insertTestUser(current!.db, { name: 'Root', username: 'root', role: 'admin' });
    currentUser = { id: adminId, name: 'Root', username: 'root', role: 'admin', visibility: 'household' };
    const byAdmin = await updateWarrantyAction({}, formData(baseFields({ itemId: String(id), ownerUserId: String(ownerId) })));
    expect(byAdmin.error).toBeUndefined();
    expect(getWarrantyItem(id, ADMIN)!.ownerUserId).toBe(ownerId);
  });
});

describe('v1.58.1: retractLoanAnchorAction binds the anchor to the gated item', () => {
  const NOW = '2026-03-10T12:00:00.000Z';

  it("own item id with another member's anchor id withdraws nothing", async () => {
    const own = seedLoanItem({ balanceCents: 1_000_000 });
    const otherOwner = insertTestUser(current!.db, { name: 'Sam', username: 'sam', role: 'member' });
    const otherLoanType = createItemType(`Loan ${randomUUID()}`, 'loan');
    const other = createWarrantyItem({
      name: 'Boat Loan', vendor: null, model: null, serial: null, purchaseDate: '2026-01-01', warrantyMonths: null,
      isLifetime: false, priceCents: null, ownerUserId: otherOwner, transactionId: null, typeId: otherLoanType.id, notes: null,
      principalCents: 3_000_000, interestRateBps: null, interestRateBasis: null,
      currentBalanceCents: 2_000_000, balanceUpdatedAt: NOW,
    });
    setLoanAnchor({ itemId: other, asOfDate: '2026-03-01', balanceCents: 900_000, source: 'reconcile', actorUserId: otherOwner });
    const anchorId = listLoanAnchors(other)[0]!.id;
    const balance = () =>
      current!.db.get<{ b: number }>(sql`select current_balance_cents as b from warranty_items where id = ${other}`).b;
    const before = balance();

    const result = await retractLoanAnchorAction({}, formData({ itemId: String(own), anchorId: String(anchorId) }));

    expect(result.error).toBe('That statement has already been withdrawn.');
    expect(listLoanAnchors(other)[0]!.retractedAt).toBeNull();
    expect(balance()).toBe(before);
  });
});
