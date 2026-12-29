import fs from 'node:fs';
import path from 'node:path';
import { revalidatePath } from 'next/cache';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  balanceCheckedAction,
  dismissInsightAction,
  restoreInsightAction,
  sendDigestNowAction,
  undoBalanceCheckedAction,
} from '@/app/(app)/dashboard/actions';
import { CROSS_ORIGIN_ERROR } from '@/lib/auth/csrf';
import type { SessionUser } from '@/lib/auth/session';
import { SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { listDismissedKeys } from '@/lib/insight-dismissals';
import { loanBalanceChecks } from '@/lib/loan-balance-checks';
import { saveEmailTarget, saveSmtp } from '@/lib/notify/config';
import { resetOutboxPumpForTests } from '@/lib/notify/outbox';
import { resetNotifyRateLimitsForTests } from '@/lib/notify/ratelimit';
import { resetNotifySenderForTests, setNotifySenderForTests } from '@/lib/notify/send';
import { moneyFixture, type MoneyFixture } from '../helpers/money-fixture';

let user: SessionUser;
let origin = 'http://nas.local:3000';
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => user }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin, host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

let s: MoneyFixture;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T17:00:00.000Z') });
  origin = 'http://nas.local:3000';
  vi.mocked(revalidatePath).mockClear();
  s = moneyFixture();
  user = { id: s.alex, name: 'Alex', username: 'alex', role: 'admin', visibility: 'household' };
});
afterEach(() => {
  s.cleanup();
  vi.useRealTimers();
});
const asSam = () => {
  user = { id: s.sam, name: 'Sam', username: 'sam', role: 'member', visibility: 'self' };
};
const form = (field: string, value: string) => {
  const data = new FormData();
  data.set(field, value);
  return data;
};

describe('clearing a finding from To do', () => {
  const clear = (key: string) => dismissInsightAction({}, form('key', key));
  const restore = (key: string) => restoreInsightAction({}, form('key', key));

  it('clears it for the household, and brings it back', async () => {
    const key = `unusual:${s.row({ date: '2026-12-27', cents: -92000 })}`;
    expect(await clear(key)).toEqual({ message: 'Cleared.' });
    expect([...listDismissedKeys()]).toEqual([key]);
    expect(vi.mocked(revalidatePath).mock.calls).toEqual([['/dashboard']]);
    expect(await restore(key)).toEqual({ message: 'Back on the list.' });
    expect([...listDismissedKeys()]).toEqual([]);
  });

  it('refuses a key no finding has, and one about a charge that is not there', async () => {
    for (const key of ['merchant:GROCERY STORE', '', 'unusual:']) expect((await clear(key)).error).toBe('Invalid request.');
    expect((await clear('unusual:999999')).error).toBeDefined();
    expect([...listDismissedKeys()]).toEqual([]);
  });

  it('refuses a self-only member, even about their own charge, and another site', async () => {
    const key = `unusual:${s.row({ date: '2026-12-27', cents: -92000, person: s.sam })}`;
    asSam();
    expect(await clear(key)).toEqual({ error: SELF_ONLY_ERROR });
    expect(await restore(key)).toEqual({ error: SELF_ONLY_ERROR });
    origin = 'http://evil.example';
    expect(await clear(key)).toEqual({ error: CROSS_ORIGIN_ERROR });
    expect([...listDismissedKeys()]).toEqual([]);
  });
});

describe('saying a loan balance is still right', () => {
  const check = (id: string) => balanceCheckedAction({}, form('itemId', id));

  it('answers for that loan, and refuses anything that is not one', async () => {
    const loan = s.item({ name: 'Car loan', kind: 'loan', balanceCents: 900_000, balanceAt: '2026-08-09T12:00:00.000Z' });
    const bill = s.item({ name: 'Water bill', kind: 'bill' });
    for (const id of ['', '0', '-1', '1.5', 'car']) expect(await check(id)).toEqual({ error: 'Invalid request.' });
    for (const id of [bill, 999_999]) expect(await check(String(id))).toEqual({ error: 'That loan no longer exists.' });
    expect(loanBalanceChecks().size).toBe(0);
    expect((await check(String(loan))).error).toBeUndefined();
    expect([...loanBalanceChecks()]).toEqual([[loan, '2026-12-28']]);
  });

  it('refuses a self-only member and another site', async () => {
    const loan = String(s.item({ name: 'Car loan', kind: 'loan', balanceCents: 900_000, balanceAt: '2026-08-09T12:00:00.000Z' }));
    asSam();
    expect(await check(loan)).toEqual({ error: SELF_ONLY_ERROR });
    expect(await undoBalanceCheckedAction({}, form('itemId', loan))).toEqual({ error: SELF_ONLY_ERROR });
    origin = 'http://evil.example';
    expect(await check(loan)).toEqual({ error: CROSS_ORIGIN_ERROR });
    expect(loanBalanceChecks().size).toBe(0);
  });
});

describe('sending a spending summary on demand', () => {
  beforeEach(() => {
    // Sending drains the outbox at once, so without this a test would look for a real mail server.
    setNotifySenderForTests(async () => {});
    resetOutboxPumpForTests();
  });
  afterEach(() => {
    // The limit is kept in memory and outlives a database.
    resetNotifyRateLimitsForTests();
    resetNotifySenderForTests();
    resetOutboxPumpForTests();
  });

  /** A channel to deliver on. The weekly summary's own switch stays off: a press sends anyway. */
  const withChannel = () => {
    saveSmtp({
      preset: 'brevo',
      host: 'smtp-relay.brevo.com',
      port: 587,
      security: 'starttls',
      username: 'me@example.invalid',
      password: 'pw',
      fromEmail: 'me@example.invalid',
      fromName: 'Budget Tracker',
      enabled: true,
    });
    saveEmailTarget({ userId: user.id, destination: 'someone@example.invalid', enabled: true });
  };
  const send = (scope: string) => sendDigestNowAction({}, form('scope', scope));

  it('sends though the scheduled summary is switched off, and says to whom', async () => {
    withChannel();
    expect(await send('self')).toEqual({ sent: 'self' });
  });

  it('says so when there is no channel to deliver on', async () => {
    const answer = await send('self');
    expect(answer.sent).toBeUndefined();
    expect(answer.error).toMatch(/Nothing was sent/);
  });

  it('drains the outbox rather than leaving the message for the next tick', () => {
    // A source check, because the drain is fire-and-forget and has no answer to wait for.
    const source = fs.readFileSync(path.join(process.cwd(), 'src/app/(app)/dashboard/actions.ts'), 'utf8');
    const enqueueAt = source.indexOf('evaluateWeeklyDigest({');
    expect(enqueueAt).toBeGreaterThan(-1);
    expect(source.lastIndexOf('kickOutbox(now)')).toBeGreaterThan(enqueueAt);
  });

  it('refuses a scope it does not know, and that costs nothing', async () => {
    withChannel();
    expect((await send('everyone-on-the-internet')).error).toBe('Invalid request.');
    for (const _ of [1, 2, 3]) expect((await send('self')).error).toBeUndefined();
  });

  it('refuses the household to a self-only member, who may still have their own', async () => {
    asSam();
    withChannel();
    expect((await send('household')).error).toBe('Not available on this account.');
    expect((await send('self')).sent).toBe('self');
  });

  it('limits repeated presses and says when to try again', async () => {
    withChannel();
    for (const _ of [1, 2, 3]) expect((await send('self')).error).toBeUndefined();
    const refused = await send('self');
    expect(refused.sent).toBeUndefined();
    expect(refused.error).toMatch(/Too many summaries sent just now\. Try again in \d+ minutes?\./);
  });

  it('refuses another site before doing anything', async () => {
    withChannel();
    origin = 'http://evil.example';
    expect((await send('household')).error).toBe(CROSS_ORIGIN_ERROR);
  });
});
