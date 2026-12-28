import { and, eq, isNull, sql } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { accounts, monthClosures, simplefinAccountLinks, simplefinConnections, transactions } from '@/db/schema';
import { nowIso } from '@/lib/clock';
import { acceptsTransactions } from '@/lib/accounts';
import { addDaysIso, addMonths, monthEnd, monthOf, todayIso } from '@/lib/dates';
import { readEnv } from '@/lib/env';

/**
 * When a month is over for good, and its summary may go out.
 *
 * Nobody is asked. A month closes once every active account has news from after it: a sync, or a row
 * dated later. A quiet savings account may never have either, so on the seventh day of the next month
 * the month closes regardless. Which account was silent cannot be told apart from a statement that
 * has not been imported, and waiting on it would hold the summary back for good.
 */

/** Days after the month end before a synced account is treated as having caught up: card purchases post late. */
const POSTING_LAG_DAYS = 3;
/** The day of the next month on which a month closes whatever has not arrived. */
const CLOSES_BY_DAY = 7;

export interface AccountReadiness {
  accountId: number;
  name: string;
  /** True when this account is SimpleFIN-linked; its readiness is then decided by the sync. */
  linked: boolean;
  /** For a linked account: has its connection synced past the month end plus the posting lag? */
  synced: boolean;
  lastSyncAt: string | null;
  /** News from after the month: `synced`, or a row dated later on an account no sync feeds. */
  ready: boolean;
}

export interface MonthState {
  month: string;
  closed: boolean;
  closedAt: string | null;
  /** True when an account is imported by hand, so somebody may want to close the month early. */
  needsConfirmation: boolean;
  accounts: AccountReadiness[];
  /** Linked accounts that have not synced past the month end yet — named in the caveat if closed anyway. */
  waiting: string[];
}

/** Each account's newest imported row, or its newest typed one when nothing was ever imported there. */
function newestRowByAccount(): Map<number, string> {
  return new Map(
    getDb()
      .select({
        id: transactions.accountId,
        newest: sql<string>`max(${transactions.date})`,
        imported: sql<string | null>`max(case when ${transactions.origin} <> 'manual' then ${transactions.date} end)`,
      })
      .from(transactions)
      .groupBy(transactions.accountId)
      .all()
      .map((row) => [row.id, row.imported ?? row.newest]),
  );
}

/**
 * Every account that could hold last month's money, with how we know whether its data is in.
 *
 * Inactive accounts are excluded, and accounts that only hold a balance: neither gets transactions,
 * so there is nothing to wait for.
 */
export function accountReadiness(month: string): AccountReadiness[] {
  const cutoff = addDaysIso(monthEnd(month), POSTING_LAG_DAYS);
  const rows = getDb()
    .select({
      accountId: accounts.id,
      name: accounts.name,
      type: accounts.type,
      simplefinId: simplefinAccountLinks.simplefinAccountId,
      lastSyncAt: simplefinConnections.lastSyncAt,
    })
    .from(accounts)
    .leftJoin(simplefinAccountLinks, eq(simplefinAccountLinks.accountId, accounts.id))
    // One connection today, and the schema does not link an account to a specific one, so the
    // most recent successful sync across enabled connections is the honest signal.
    .leftJoin(simplefinConnections, eq(simplefinConnections.enabled, true))
    .where(eq(accounts.isActive, true))
    .all();
  const newest = newestRowByAccount();

  const byAccount = new Map<number, AccountReadiness>();
  for (const row of rows) {
    if (!acceptsTransactions(row.type)) continue;
    const linked = row.simplefinId !== null;
    /*
      E6. last_sync_at is a UTC INSTANT and the cutoff is a household DATE, so slicing the first ten
      characters compared two different things. A 21:00 sync on 2 April in Toronto stamps 03:00 UTC
      on the 3rd, which read as "synced past the 3rd" and closed March a day early -- taking its
      summary, and the chance to catch a late transaction, with it. todayIso is the one place that
      knows what day it is here.
    */
    const synced = linked && row.lastSyncAt !== null && todayIso(new Date(row.lastSyncAt), readEnv().tz) >= cutoff;
    const existing = byAccount.get(row.accountId);
    // Several connection rows can join the same account; keep the most favourable sync.
    if (existing === undefined || (synced && !existing.synced)) {
      byAccount.set(row.accountId, {
        accountId: row.accountId,
        name: row.name,
        linked,
        synced,
        lastSyncAt: row.lastSyncAt ?? null,
        ready: linked ? synced : (newest.get(row.accountId) ?? '') > monthEnd(month),
      });
    }
  }
  return [...byAccount.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The recorded closure for a month, or null. */
export function closureFor(month: string): { closedAt: string; summarySentAt: string | null } | null {
  const row = getDb()
    .select({ closedAt: monthClosures.closedAt, summarySentAt: monthClosures.summarySentAt })
    .from(monthClosures)
    .where(eq(monthClosures.month, month))
    .get();
  return row ?? null;
}

/** Everything the Import page banner needs, for one month. */
export function monthState(month: string): MonthState {
  const closure = closureFor(month);
  const list = accountReadiness(month);
  const manual = list.filter((row) => !row.linked);
  return {
    month,
    closed: closure !== null,
    closedAt: closure?.closedAt ?? null,
    needsConfirmation: manual.length > 0,
    accounts: list,
    waiting: list.filter((row) => row.linked && !row.synced).map((row) => row.name),
  };
}

/**
 * Months that have ended, are not closed, and could hold money — oldest first.
 *
 * Bounded by the household's own history: a month before the first transaction has nothing to
 * summarise and must never appear as an outstanding chore on a fresh install.
 */
export function openMonths(now: Date = new Date(), tz?: string): string[] {
  const first = getDb()
    .select({ earliest: sql<string | null>`min(${transactions.date})` })
    .from(transactions)
    .get();
  if (!first?.earliest) return [];

  const today = todayIso(now, tz);
  const currentMonth = monthOf(today);
  const closed = new Set(
    getDb().select({ month: monthClosures.month }).from(monthClosures).all().map((row) => row.month),
  );

  const out: string[] = [];
  let cursor = monthOf(first.earliest);
  // Ended months only: the month in progress is not late, it is simply not over.
  while (cursor < currentMonth) {
    if (!closed.has(cursor)) out.push(cursor);
    const [y, m] = cursor.split('-').map(Number);
    cursor = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  }
  return out;
}

/** Record a month closed. `closedBy` null means the app decided; a user id means a person did. */
export function closeMonth(month: string, closedBy: number | null, at: Date = new Date()): void {
  getDb()
    .insert(monthClosures)
    .values({ month, closedBy, closedAt: nowIso(at) })
    .onConflictDoNothing()
    .run();
}

/**
 * Close every month that is over: every account has news from after it, or it is day CLOSES_BY_DAY.
 * Returns what it closed, oldest first.
 *
 * Only the month that just ended gets a summary. An older one is marked sent, whether it is closed
 * here (a long history imported in one go, a server that was off) or was closed while nobody had
 * notifications on: a summary months late is not news.
 */
export function closeMonthsAutomatically(now: Date = new Date(), tz?: string): string[] {
  const today = todayIso(now, tz);
  const justEnded = addMonths(monthOf(today), -1);
  const closed: string[] = [];
  for (const month of openMonths(now, tz)) {
    if (month === justEnded && today < addDaysIso(monthEnd(month), CLOSES_BY_DAY)) {
      const list = accountReadiness(month);
      if (list.length === 0 || list.some((row) => !row.ready)) continue;
    }
    closeMonth(month, null, now);
    closed.push(month);
  }
  for (const month of closedMonthsAwaitingSummary()) {
    if (month < justEnded) markMonthSummarySent(month, now);
  }
  return closed;
}

/** Months closed but whose summary has not gone out yet — oldest first. */
export function closedMonthsAwaitingSummary(): string[] {
  return getDb()
    .select({ month: monthClosures.month })
    .from(monthClosures)
    .where(isNull(monthClosures.summarySentAt))
    .orderBy(monthClosures.month)
    .all()
    .map((row) => row.month);
}

/** Marks a month's summary as sent, so it is never enqueued twice. */
export function markMonthSummarySent(month: string, at: Date = new Date()): void {
  getDb()
    .update(monthClosures)
    .set({ summarySentAt: nowIso(at) })
    .where(and(eq(monthClosures.month, month), isNull(monthClosures.summarySentAt)))
    .run();
}
