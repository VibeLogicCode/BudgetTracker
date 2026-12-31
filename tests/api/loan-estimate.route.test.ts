import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { createSeededTestDb, insertTestUser, type TestDb } from '../helpers/db';
import { GET } from '@/app/api/loans/[id]/estimate/route';
import { createSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { listItemTypes } from '@/lib/warranty/types';
import { createWarrantyItem } from '@/lib/warranty/items';
import { setLoanAnchor } from '@/lib/loans';

let current: TestDb | null = null;
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-09-20T16:00:00.000Z'), toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  current?.cleanup();
  current = null;
});

function setup(): { token: string; itemId: number; userId: number } {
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
      interestRateBps: 1000,
      interestRateBasis: 'apr_monthly',
      currentBalanceCents: 1_000_000,
    } as Parameters<typeof createWarrantyItem>[0],
    [],
    '2026-09-18T12:00:00.000Z',
  );
  return { token: createSession(userId).token, itemId, userId };
}

function request(itemId: number, token: string | null, asOf = '2026-09-18', origin: string | null = 'http://nas.local:3000', more = '') {
  const headers: Record<string, string> = { host: 'nas.local:3000' };
  if (origin !== null) headers.origin = origin;
  if (token !== null) headers.cookie = `${SESSION_COOKIE_NAME}=${token}`;
  return new Request(`http://nas.local:3000/api/loans/${itemId}/estimate?asOf=${asOf}${more}`, { headers });
}

const params = (itemId: number) => ({ params: Promise.resolve({ id: String(itemId) }) });

/** Review F3: a balance is held against what the app has for ITS day, never for today. */
describe('GET /api/loans/[id]/estimate', () => {
  it('answers with owing-today for the date asked for', async () => {
    const { token, itemId } = setup();
    const response = await GET(request(itemId, token, '2026-09-18'), params(itemId));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { asOf: string; owingCents: number | null };
    expect(body.asOf).toBe('2026-09-18');
    expect(body.owingCents).toBeGreaterThan(1_000_000);
  });

  /** An earlier date owes less: the interest between the two has not been charged yet. */
  it('gives a smaller figure for an earlier date', async () => {
    const { token, itemId } = setup();
    const later = (await (await GET(request(itemId, token, '2026-09-18'), params(itemId))).json()) as { owingCents: number };
    const earlier = (await (await GET(request(itemId, token, '2026-08-05'), params(itemId))).json()) as { owingCents: number };
    expect(earlier.owingCents).toBeLessThan(later.owingCents);
  });

  it('refuses a date in the future, and a date that is not one', async () => {
    const { token, itemId } = setup();
    expect((await GET(request(itemId, token, '2099-01-01'), params(itemId))).status).toBe(400);
    expect((await GET(request(itemId, token, 'last tuesday'), params(itemId))).status).toBe(400);
  });

  it('carries the same gate as the ledger download', async () => {
    const { token, itemId } = setup();
    expect((await GET(request(itemId, null), params(itemId))).status).toBe(401);
    expect((await GET(request(itemId, token, '2026-09-18', 'http://evil.example'), params(itemId))).status).toBe(403);
  });

  const answer = async (itemId: number, token: string, asOf: string, more = '') =>
    (await (await GET(request(itemId, token, asOf, 'http://nas.local:3000', more), params(itemId))).json()) as Record<string, unknown>;

  it('says how much is interest so far, and which balance is newer', async () => {
    const { token, itemId, userId } = setup();
    setLoanAnchor({ itemId, asOfDate: '2026-09-10', balanceCents: 990_000, source: 'reconcile', actorUserId: userId });
    expect(await answer(itemId, token, '2026-08-20')).toMatchObject({ hasBalance: false, newerOn: '2026-09-10', accruedCents: expect.any(Number) });
    const sameDay = await answer(itemId, token, '2026-09-10');
    // The balance of that very day is the one being replaced, so it is not what the new one is held against.
    expect(sameDay).toMatchObject({ hasBalance: true, newerOn: null });
    expect(sameDay.owingCents).toBeGreaterThan(1_000_000);
  });

  it('says what a payment would do, from the walk that will save it', async () => {
    const { token, itemId } = setup();
    const paid = await answer(itemId, token, '2026-09-18', '&cents=50000&what=payment&after=1');
    expect(paid.preview).toMatchObject({ appliedCents: 50_000, insideBalanceOf: null });
    const more = await answer(itemId, token, '2026-09-18', '&cents=50000&what=more&after=1');
    expect((more.preview as { owingCents: number }).owingCents - (paid.preview as { owingCents: number }).owingCents).toBeGreaterThanOrEqual(100_000);
    expect((await answer(itemId, token, '2026-09-18')).preview).toBeUndefined();
  });

  it('takes no amount that is not one', async () => {
    const { token, itemId } = setup();
    for (const more of ['&cents=0&what=payment', '&cents=-5&what=payment', '&cents=1.5&what=payment', '&cents=99999999999999&what=payment', '&cents=500&what=gift']) {
      expect((await GET(request(itemId, token, '2026-09-18', 'http://nas.local:3000', more), params(itemId))).status).toBe(400);
    }
  });

  it('is a 404 for an item the viewer cannot see', async () => {
    const { token, itemId } = setup();
    expect((await GET(request(itemId + 999, token), params(itemId + 999))).status).toBe(404);
  });
});
