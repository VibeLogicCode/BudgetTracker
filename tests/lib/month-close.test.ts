import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { normalizeMerchant } from '@/lib/categorize/normalize';
import { closeMonth, closeMonthsAutomatically, closedMonthsAwaitingSummary, markMonthSummarySent, monthState, openMonths } from '@/lib/month-close';

/**
 * 2026-09-08. Reported: if one account has no entry for 15 days in the next month and there is
 * nothing to import, and transactions can also arrive automatically through SimpleFIN, the
 * inference the app used was not reliable.
 *
 * So nobody is asked. A month closes by itself once every account has news from after it, or on the
 * seventh day of the next month, whichever comes first: a quiet account only ever costs a week.
 */
let t: TestDb;
let userId: number;

beforeEach(() => {
  t = createSeededTestDb();
  userId = insertTestUser(t.db, { username: 'owner' });
});
afterEach(() => t.cleanup());

function spend(accountId: number, date: string, origin: 'manual' | 'csv' = 'csv'): void {
  t.db.run(
    sql`insert into transactions
          (account_id, date, amount_cents, raw_description, normalized_merchant, is_transfer, origin, dedup_hash, created_by, created_at, updated_at)
        values (${accountId}, ${date}, -1000, ${'SHOP'}, ${normalizeMerchant('SHOP')}, 0, ${origin}, ${`h${Math.random()}`}, ${userId}, ${`${date}T00:00:00.000Z`}, ${`${date}T00:00:00.000Z`})`,
  );
}

describe('which months are open', () => {
  it('lists ended months with no closure, oldest first, and never the month in progress', () => {
    const account = insertTestAccount(t.db, { name: 'Chequing' });
    spend(account, '2026-07-05');
    spend(account, '2026-09-02');

    const open = openMonths(new Date('2026-09-08T12:00:00Z'));
    expect(open).toEqual(['2026-07', '2026-08']);
    // September is not late, it is simply not over.
    expect(open).not.toContain('2026-09');
  });

  it('is empty on a household with no transactions at all', () => {
    insertTestAccount(t.db, { name: 'Chequing' });
    // A fresh install must not present months of homework for a period it holds nothing about.
    expect(openMonths(new Date('2026-09-08T12:00:00Z'))).toEqual([]);
  });

  it('drops a month once it is closed', () => {
    const account = insertTestAccount(t.db, { name: 'Chequing' });
    spend(account, '2026-07-05');
    closeMonth('2026-07', userId, new Date('2026-08-02T00:00:00Z'));
    expect(openMonths(new Date('2026-08-08T12:00:00Z'))).toEqual([]);
  });
});

describe('a month closes by itself', () => {
  const noon = (date: string) => new Date(`${date}T12:00:00Z`);

  it('closes on day seven with a silent account, and not before', () => {
    const chequing = insertTestAccount(t.db, { name: 'Chequing' });
    insertTestAccount(t.db, { name: 'Savings' });
    spend(chequing, '2026-07-05');
    spend(chequing, '2026-08-02');
    expect(closeMonthsAutomatically(noon('2026-08-06'))).toEqual([]);
    expect(closeMonthsAutomatically(noon('2026-08-07'))).toEqual(['2026-07']);
    expect(closedMonthsAwaitingSummary()).toEqual(['2026-07']);
    // Once only.
    expect(closeMonthsAutomatically(noon('2026-08-08'))).toEqual([]);
  });

  it('closes at once when every active account has a row from after it', () => {
    const chequing = insertTestAccount(t.db, { name: 'Chequing' });
    const visa = insertTestAccount(t.db, { name: 'Visa' });
    const old = insertTestAccount(t.db, { name: 'Closed account' });
    t.db.run(sql`update accounts set is_active = 0 where id = ${old}`);
    insertTestAccount(t.db, { name: 'House', type: 'asset' });
    spend(chequing, '2026-07-05');
    spend(chequing, '2026-08-01');
    expect(closeMonthsAutomatically(noon('2026-08-02'))).toEqual([]);
    spend(visa, '2026-08-01');
    expect(closeMonthsAutomatically(noon('2026-08-02'))).toEqual(['2026-07']);
    expect(t.sqlite.prepare('select closed_by from month_closures').get()).toEqual({ closed_by: null });
  });

  it('a purchase typed in says nothing about an account whose statements are imported', () => {
    const chequing = insertTestAccount(t.db, { name: 'Chequing' });
    spend(chequing, '2026-07-05', 'csv');
    spend(chequing, '2026-08-01', 'manual');
    expect(closeMonthsAutomatically(noon('2026-08-02'))).toEqual([]);
    spend(chequing, '2026-08-01', 'csv');
    expect(closeMonthsAutomatically(noon('2026-08-02'))).toEqual(['2026-07']);
  });

  it('closes older months without a summary: only the month that just ended is news', () => {
    const chequing = insertTestAccount(t.db, { name: 'Chequing' });
    spend(chequing, '2026-05-05');
    expect(closeMonthsAutomatically(noon('2026-08-10'))).toEqual(['2026-05', '2026-06', '2026-07']);
    expect(closedMonthsAwaitingSummary()).toEqual(['2026-07']);
    // Nobody was told in August, and September's tick does not dig July up.
    expect(closeMonthsAutomatically(noon('2026-09-10'))).toEqual(['2026-08']);
    expect(closedMonthsAwaitingSummary()).toEqual(['2026-08']);
  });

  it('never sends for a month that was closed at the upgrade', () => {
    const chequing = insertTestAccount(t.db, { name: 'Chequing' });
    spend(chequing, '2026-07-05');
    closeMonth('2026-07', null, noon('2026-08-03'));
    markMonthSummarySent('2026-07', noon('2026-08-03'));
    expect(closeMonthsAutomatically(noon('2026-08-10'))).toEqual([]);
    expect(closedMonthsAwaitingSummary()).toEqual([]);
  });

  it('a person closing it first is recorded, and stands', () => {
    const account = insertTestAccount(t.db, { name: 'Savings' });
    spend(account, '2026-07-05');
    closeMonth('2026-07', userId, noon('2026-08-02'));
    closeMonthsAutomatically(noon('2026-08-09'));
    expect(t.sqlite.prepare('select closed_by from month_closures where month = ?').get('2026-07')).toEqual({ closed_by: userId });
  });
});

describe('the summary is enqueued once per closed month', () => {
  it('reports a closed month as awaiting its summary until it is marked sent', () => {
    closeMonth('2026-07', userId, new Date('2026-08-09T00:00:00Z'));
    expect(closedMonthsAwaitingSummary()).toEqual(['2026-07']);

    markMonthSummarySent('2026-07', new Date('2026-08-09T09:00:00Z'));
    expect(closedMonthsAwaitingSummary()).toEqual([]);
  });

  it('returns two closed months oldest first, so a holiday catches up in order', () => {
    closeMonth('2026-08', userId, new Date('2026-09-07T00:00:00Z'));
    closeMonth('2026-07', userId, new Date('2026-09-07T00:00:00Z'));
    expect(closedMonthsAwaitingSummary()).toEqual(['2026-07', '2026-08']);
  });

  it('marking twice is harmless', () => {
    closeMonth('2026-07', userId, new Date('2026-08-09T00:00:00Z'));
    markMonthSummarySent('2026-07', new Date('2026-08-09T09:00:00Z'));
    const first = t.sqlite.prepare('select summary_sent_at from month_closures where month = ?').get('2026-07') as {
      summary_sent_at: string;
    };
    // The second call must not move the timestamp: it is a record of when the household was told.
    markMonthSummarySent('2026-07', new Date('2026-08-20T09:00:00Z'));
    const second = t.sqlite.prepare('select summary_sent_at from month_closures where month = ?').get('2026-07') as {
      summary_sent_at: string;
    };
    expect(second.summary_sent_at).toBe(first.summary_sent_at);
  });
});

/**
 * Review E6. A sync's last_sync_at is a UTC instant; the cutoff it was compared against is a
 * household date. In Toronto a 21:00 sync on 2 April stamps 03:00 UTC on the 3rd, so the account
 * read as "synced past the 3rd" and last month closed a day early -- taking its summary, and the
 * chance to catch a late transaction, with it.
 */
describe('E6: readiness is judged on the household day, not the UTC one', () => {
  function linkedAccount(lastSyncAt: string): void {
    const accountId = insertTestAccount(t.db, { name: 'Chequing' });
    spend(accountId, '2026-03-05');
    t.db.run(
      sql`insert into simplefin_connections
            (access_url_encrypted, claimed_at, last_sync_at, requests_today, requests_date, enabled, created_at)
          values ('x', '2026-01-01T00:00:00.000Z', ${lastSyncAt}, 0, '2026-01-01', 1, '2026-01-01T00:00:00.000Z')`,
    );
    t.db.run(
      sql`insert into simplefin_account_links (simplefin_account_id, account_id, currency, created_at)
          values ('remote-1', ${accountId}, 'CAD', '2026-01-01T00:00:00.000Z')`,
    );
  }

  /** The cutoff for March is 3 April (month end plus the three-day posting lag). */
  it('a 21:00 local sync on 2 April is not yet past a cutoff of 3 April', () => {
    // 2026-04-02T21:00 in Toronto is 2026-04-03T01:00Z: the same instant, a different date.
    linkedAccount('2026-04-03T01:00:00.000Z');
    expect(monthState('2026-03').accounts[0]!.synced).toBe(false);
  });

  it('the same sync a day later does satisfy it', () => {
    linkedAccount('2026-04-04T01:00:00.000Z');
    expect(monthState('2026-03').accounts[0]!.synced).toBe(true);
  });

  it('that sync closes the month before day seven, and an early one leaves it to day seven', () => {
    linkedAccount('2026-04-03T01:00:00.000Z');
    expect(closeMonthsAutomatically(new Date('2026-04-04T12:00:00Z'))).toEqual([]);
    t.db.run(sql`update simplefin_connections set last_sync_at = '2026-04-04T01:00:00.000Z'`);
    expect(closeMonthsAutomatically(new Date('2026-04-04T12:00:00Z'))).toEqual(['2026-03']);
  });
});
