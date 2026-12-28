import { eq, sql } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { accounts, imports } from '@/db/schema';
import { daysBetweenIso, localDateOf, todayIso } from '@/lib/dates';
import { staleThresholdWeeks } from '@/lib/import/cadence';

export interface QuietAccount {
  accountId: number;
  name: string;
  /** The household day of its newest import or sync. */
  lastImportIso: string;
  daysAgo: number;
  /** The gap it was allowed. */
  weeks: number;
}

/**
 * Active accounts with nothing imported for longer than their usual gap, quietest first. An account
 * never imported into is new, not quiet, and one set to 0 weeks is never named. A sync counts: it
 * writes an import too. Names every account of the household, so a self-only member never gets this.
 */
export function quietAccounts(input: { now: Date; tz: string; householdWeeks: number }): QuietAccount[] {
  const today = todayIso(input.now, input.tz);
  return getDb()
    .select({
      accountId: accounts.id,
      name: accounts.name,
      newest: sql<string>`max(${imports.createdAt})`,
      expectedImportWeeks: accounts.expectedImportWeeks,
    })
    .from(imports)
    .innerJoin(accounts, eq(accounts.id, imports.accountId))
    .where(eq(accounts.isActive, true))
    .groupBy(accounts.id)
    .all()
    .map((row) => {
      const lastImportIso = localDateOf(row.newest, input.tz);
      return {
        accountId: row.accountId,
        name: row.name,
        lastImportIso,
        daysAgo: daysBetweenIso(lastImportIso, today),
        weeks: staleThresholdWeeks(row.expectedImportWeeks, input.householdWeeks),
      };
    })
    .filter((row) => row.weeks > 0 && row.daysAgo >= row.weeks * 7)
    .sort((a, b) => b.daysAgo - a.daysAgo);
}
