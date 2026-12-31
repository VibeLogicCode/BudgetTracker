import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { GET } from '@/app/api/loans/[id]/ledger.csv/route';
import { createSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { listItemTypes } from '@/lib/warranty/types';
import { createWarrantyItem } from '@/lib/warranty/items';
import { setUserVisibility } from '@/lib/auth/users';
import { assignTransactionToLoan, setLoanAnchor } from '@/lib/loans';
import { createManualTransaction } from '@/lib/transactions';
import type { InterestBasis } from '@/lib/loans/interest';

/**
 * The ledger download (ledger spec U7). Same origin and session guard as every other CSV route in
 * the app -- a loan's ledger is the most private table it has, so it gets no weaker a gate.
 */
let current: TestDb | null = null;
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-09-20T16:00:00.000Z'), toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  current?.cleanup();
  current = null;
});

function setup(rate: { interestRateBps: number | null; interestRateBasis: InterestBasis | null } = { interestRateBps: 1000, interestRateBasis: 'apr_monthly' }): { token: string; itemId: number; userId: number } {
  current = createSeededTestDb();
  const userId = insertTestUser(current.db, { name: 'Alice', username: 'alice', role: 'admin' });
  const typeId = listItemTypes().find((type) => type.kind === 'loan')!.id;
  const itemId = createWarrantyItem(
    {
      name: 'Car loan',
      vendor: null,
      model: null,
      serial: null,
      purchaseDate: '2026-07-01',
      warrantyMonths: null,
      isLifetime: false,
      priceCents: null,
      ownerUserId: userId,
      transactionId: null,
      typeId,
      notes: null,
      principalCents: 1_000_000,
      ...rate,
      currentBalanceCents: 1_000_000,
    } as Parameters<typeof createWarrantyItem>[0],
    [],
    '2026-09-18T12:00:00.000Z',
  );
  return { token: createSession(userId).token, itemId, userId };
}

function request(itemId: number, token: string | null, origin: string | null = 'http://nas.local:3000') {
  const headers: Record<string, string> = { host: 'nas.local:3000' };
  if (origin !== null) headers.origin = origin;
  if (token !== null) headers.cookie = `${SESSION_COOKIE_NAME}=${token}`;
  return new Request(`http://nas.local:3000/api/loans/${itemId}/ledger.csv`, { headers });
}

const params = (itemId: number) => ({ params: Promise.resolve({ id: String(itemId) }) });

describe('GET /api/loans/[id]/ledger.csv', () => {
  it('returns the ledger as a CSV attachment', async () => {
    const { token, itemId } = setup();
    const response = await GET(request(itemId, token), params(itemId));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/text\/csv/);
    expect(response.headers.get('content-disposition')).toContain(`loan-${itemId}-ledger.csv`);
  });

  /*
    No byte-order mark: every other CSV this app writes goes without one, and one export behaving
    differently from the rest is a worse trade than a spreadsheet nicety is worth.
  */
  it('leads with its column headings', async () => {
    const { token, itemId } = setup();
    const text = await (await GET(request(itemId, token), params(itemId))).text();
    expect(text.split('\n')[0]!.trim()).toBe('Date,What,Amount,Change,Balance,To interest,Off the loan,Description,Account,Note');
  });

  const linesOf = async (itemId: number, token: string) =>
    (await (await GET(request(itemId, token), params(itemId))).text())
      .trim()
      .split(/\r?\n/)
      .slice(1);
  /** A payment typed in from an account, put on the loan. */
  const pay = (itemId: number, userId: number, date: string, cents: number) => {
    const accountId = insertTestAccount(current!.db, { name: `Chequing ${date}`, type: 'chequing', ownerUserId: null });
    const txnId = createManualTransaction({ accountId, date, description: 'MAPLE LENDING', amountCents: -cents, categoryId: null, attributedUserId: null, notes: null, userId, actorRole: 'admin' });
    assignTransactionToLoan({ txnId, itemId, viewer: { id: userId, role: 'admin', visibility: 'household' } as Parameters<typeof assignTransactionToLoan>[0]['viewer'], afterBalance: true });
  };

  it('is the history of the page, oldest first, and ends on what is owed today', async () => {
    const { token, itemId, userId } = setup();
    pay(itemId, userId, '2026-08-05', 500_00);
    setLoanAnchor({ itemId, asOfDate: '2026-09-01', balanceCents: 9_700_00, source: 'reconcile', actorUserId: userId, note: 'From the letter' });
    const lines = await linesOf(itemId, token);
    expect(lines.map((line) => line.split(',').slice(0, 2).join(' '))).toEqual([
      '2026-07-01 Owed at the start',
      '2026-08-01 Interest added',
      '2026-08-05 Payment',
      '2026-09-01 Interest added',
      '2026-09-01 Balance checked',
      '2026-09-20 Interest so far',
    ]);
    expect(lines[1]).toBe('2026-08-01,Interest added,,83.33,10083.33,,,,,');
    expect(lines[2]).toBe('2026-08-05,Payment,500.00,-500.00,9583.33,83.33,416.67,Payment to Car loan,Chequing 2026-08-05,');
    expect(lines[4]).toMatch(/^2026-09-01,Balance checked,,\d+\.\d\d,9700\.00,,,,,From the letter$/);
  });

  it('adds up down the page', async () => {
    const { token, itemId, userId } = setup();
    pay(itemId, userId, '2026-08-05', 500_00);
    pay(itemId, userId, '2026-09-05', 250_00);
    setLoanAnchor({ itemId, asOfDate: '2026-09-10', balanceCents: 9_000_00, source: 'reconcile', actorUserId: userId });
    const cents = (await linesOf(itemId, token)).map((line) => line.split(',').slice(3, 5).map((value) => Math.round(Number(value) * 100)));
    for (let index = 1; index < cents.length; index += 1) expect(cents[index - 1]![1]! + cents[index]![0]!).toBe(cents[index]![1]);
  });

  it('is there for a loan without interest too', async () => {
    const { token, itemId, userId } = setup({ interestRateBps: null, interestRateBasis: null });
    pay(itemId, userId, '2026-08-05', 500_00);
    expect((await linesOf(itemId, token)).map((line) => line.split(',')[1])).toEqual(['Owed at the start', 'Payment']);
  });

  it('refuses a request with no session', async () => {
    const { itemId } = setup();
    expect((await GET(request(itemId, null), params(itemId))).status).toBe(401);
  });

  it('refuses a cross-origin request', async () => {
    const { token, itemId } = setup();
    expect((await GET(request(itemId, token, 'http://evil.example'), params(itemId))).status).toBe(403);
  });

  /** A loan somebody else owns is not readable by a self-scoped member. */
  it('refuses a loan the viewer cannot see', async () => {
    const { itemId } = setup();
    const other = insertTestUser(current!.db, { name: 'Bob', username: 'bob', role: 'member' });
    setUserVisibility(other, 'self');
    const token = createSession(other).token;
    expect((await GET(request(itemId, token), params(itemId))).status).toBe(404);
  });

  it('is a 404 for an item that has no ledger', async () => {
    const { token } = setup();
    expect((await GET(request(9999, token), params(9999))).status).toBe(404);
  });
});
