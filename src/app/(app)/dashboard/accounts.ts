import { and, inArray, lte, max } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { transactions } from '@/db/schema';
import { acceptsTransactions, listAccounts } from '@/lib/accounts';
import type { Viewer } from '@/lib/auth/viewer';
import { latestSnapshots } from '@/lib/networth';

export interface AccountBalance {
  id: number;
  name: string;
  balanceCents: number;
  /** The last day this balance knows about: the day it was given, or the newest purchase after it. */
  asOf: string;
}

/** Every open account with a known balance. A house or a car is on Reports, not here. */
export function accountBalances(today: string, viewer: Viewer): AccountBalance[] {
  const open = new Map(
    listAccounts({}, viewer)
      .filter((account) => acceptsTransactions(account.type))
      .map((account) => [account.id, account.name]),
  );
  const known = latestSnapshots(today, viewer).filter((snapshot) => open.has(snapshot.accountId));
  if (known.length === 0) return [];
  const newest = new Map(
    getDb()
      .select({ accountId: transactions.accountId, date: max(transactions.date) })
      .from(transactions)
      .where(and(inArray(transactions.accountId, known.map((snapshot) => snapshot.accountId)), lte(transactions.date, today)))
      .groupBy(transactions.accountId)
      .all()
      .map((row) => [row.accountId, row.date ?? '']),
  );
  return known.map((snapshot) => ({
    id: snapshot.accountId,
    name: open.get(snapshot.accountId) as string,
    balanceCents: snapshot.balanceCents,
    asOf: [snapshot.date, newest.get(snapshot.accountId) ?? ''].sort().at(-1) as string,
  }));
}
