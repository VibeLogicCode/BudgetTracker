import { and, asc, desc, eq, gt, gte, inArray, lte, sql } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { savingsTargets, transactions } from '@/db/schema';
import { listAccounts } from '@/lib/accounts';
import type { Viewer } from '@/lib/auth/viewer';
import { nowIso } from '@/lib/clock';
import { addMonths, isMonthKey, monthEnd, monthStart } from '@/lib/dates';
import { cashflowTrend, type MonthTrendRow } from '@/lib/reports';

/**
 * Savings targets (spec docs/superpowers/plans/2026-08-30-savings-targets.md, Lane 1, v1.17.0).
 * Mirrors drizzle/0015_savings_targets.sql.
 *
 * Ruling T1 is the one this whole module has to respect without restating its own version:
 * "saved" is `income - spend` for the month, transfers excluded, exactly as `cashflowTrend`
 * (src/lib/reports.ts) already computes it. `savingsProgress` below reads that series rather
 * than running a second income/spend query -- a second definition of "saved" is the one thing
 * this release must not invent. Ruling T1a's disclosure line (`movedToSavingsCents`) is
 * computed separately, on purpose: it is information about where the saved money went, never a
 * second input to the saved figure itself.
 */

export type SavingsTargetMode = 'percent' | 'amount';

export interface SavingsTarget {
  month: string;
  mode: SavingsTargetMode;
  value: number;
}

export interface SavingsProgress {
  month: string;
  target: SavingsTarget | null;
  /** The target resolved to cents for THIS month: percent applied to this month's income, or the
   *  fixed amount. null when no target is set, or when a percent target has no income to apply to. */
  targetCents: number | null;
  incomeCents: number;
  spendCents: number;
  netCents: number;
  /** net over targetCents as a whole percent; null when targetCents is null or not positive. */
  pct: number | null;
  met: boolean;
  /** Ruling T1a, disclosure only: flagged transfer deposits landing in a `savings`-type account
   *  this month. NEVER added to netCents, never compared against targetCents. */
  movedToSavingsCents: number;
  /** True when the household has no account of type 'savings' at all, which is the setup where an
   *  unflagged transfer to an outside bank silently understates the month (ruling T1, case 3). */
  noSavingsAccount: boolean;
}

function assertMonth(month: string): void {
  if (!isMonthKey(month)) throw new Error(`Month must be YYYY-MM, got "${month}"`);
}

/**
 * Percent is 1-100 (a whole percent) and an amount is above zero. Checked here as well as by the
 * table so a caller gets a clear message instead of a raw SQLite constraint error.
 */
function assertTarget(input: SavingsTarget): void {
  assertMonth(input.month);
  if (input.mode === 'percent' && (!Number.isInteger(input.value) || input.value < 1 || input.value > 100)) {
    throw new Error('A percent savings target must be a whole percent from 1 to 100.');
  }
  if (input.mode === 'amount' && (!Number.isInteger(input.value) || input.value <= 0)) {
    throw new Error('An amount savings target must be a whole number of cents above zero.');
  }
}

/**
 * A target stays in force until another month changes it, so "no target from here on" needs a row
 * of its own. The table holds a mode and a value and nothing else; an amount of zero was never a
 * target anyone could set, so it is what "none" is stored as.
 */
function isNone(row: SavingsTarget): boolean {
  return row.mode === 'amount' && row.value === 0;
}

/** The target in force: the latest one set in or before `month`. Its own `month` says when it was set. */
export function getSavingsTarget(month: string): SavingsTarget | null {
  assertMonth(month);
  const row = getDb()
    .select({ month: savingsTargets.month, mode: savingsTargets.mode, value: savingsTargets.value })
    .from(savingsTargets)
    .where(lte(savingsTargets.month, month))
    .orderBy(desc(savingsTargets.month))
    .limit(1)
    .get();
  return row === undefined || isNone(row) ? null : row;
}

function writeRow(input: SavingsTarget, at: Date): void {
  const timestamp = nowIso(at);
  getDb()
    .insert(savingsTargets)
    .values({ month: input.month, mode: input.mode, value: input.value, createdAt: timestamp, updatedAt: timestamp })
    .onConflictDoUpdate({
      target: savingsTargets.month,
      set: { mode: input.mode, value: input.value, updatedAt: timestamp },
    })
    .run();
}

/** One household, one row per month: a second save for the same month replaces it. */
export function saveSavingsTarget(input: SavingsTarget, at: Date = new Date()): void {
  assertTarget(input);
  writeRow(input, at);
}

/** No target from `month` on. Months before it keep the one they had. */
export function clearSavingsTarget(month: string, at: Date = new Date()): void {
  if (getSavingsTarget(month) === null) return;
  writeRow({ month, mode: 'amount', value: 0 }, at);
}

/**
 * For the upgrade, once (src/lib/upgrade.ts). A target used to count for its own month only, so each
 * one stored then ends at the first later month with no row of its own. The newest carries on when
 * it is for the month before `month` or later: a household that sets one every month may update
 * before it has set this month's.
 */
export function endSingleMonthTargets(month: string, at: Date): void {
  assertMonth(month);
  const stored = getDb()
    .select({ month: savingsTargets.month, mode: savingsTargets.mode, value: savingsTargets.value })
    .from(savingsTargets)
    .orderBy(asc(savingsTargets.month))
    .all();
  const taken = new Set(stored.map((row) => row.month));
  const targets = stored.filter((row) => !isNone(row));
  const newest = targets[targets.length - 1];
  for (const target of targets) {
    const next = addMonths(target.month, 1);
    if (taken.has(next) || (target === newest && target.month >= addMonths(month, -1))) continue;
    writeRow({ month: next, mode: 'amount', value: 0 }, at);
  }
}

/** Percent applied to this month's income, or the fixed amount. null when there is no target, or
 *  a percent target has no positive income to apply to (never divide by zero). */
function resolveTargetCents(target: SavingsTarget | null, incomeCents: number): number | null {
  if (target === null) return null;
  if (target.mode === 'amount') return target.value;
  if (incomeCents <= 0) return null;
  return Math.round((incomeCents * target.value) / 100);
}

/**
 * C5 (review). The target figure for a run of months, from income the caller already has.
 *
 * The dashboard's savings chart maps over cashflowTrend(12)'s rows and used to call savingsProgress
 * for each one -- and savingsProgress runs cashflowTrend(1) again for that month, plus a savings
 * -account probe. Twelve months of a chart the trend had already computed cost about forty queries
 * to recompute the same income figures.
 *
 * Only the TARGET is derived here, because the target is the only thing those rows were taking from
 * savingsProgress. Ruling T1 still holds: "saved" has one definition and it is the trend's own net,
 * which the caller passes in rather than this function re-deriving.
 */
export function savingsTargetsFor(rows: { month: string; incomeCents: number }[]): Map<string, number | null> {
  const result = new Map<string, number | null>();
  if (rows.length === 0) return result;

  const last = rows.reduce((latest, row) => (row.month > latest ? row.month : latest), rows[0].month);
  const stored = getDb()
    .select({ month: savingsTargets.month, mode: savingsTargets.mode, value: savingsTargets.value })
    .from(savingsTargets)
    .where(lte(savingsTargets.month, last))
    .orderBy(desc(savingsTargets.month))
    .all();

  for (const row of rows) {
    const inForce = stored.find((candidate) => candidate.month <= row.month);
    result.set(row.month, resolveTargetCents(inForce && !isNone(inForce) ? inForce : null, row.incomeCents));
  }
  return result;
}

/**
 * Ruling T1a: flagged transfer DEPOSITS (positive amounts) landing in an account of
 * `type = 'savings'` this month. Disclosure only -- see this module's docblock -- so it is
 * computed independently of cashflowTrend's income/spend series rather than folded into it.
 *
 * `noSavingsAccount` is true when the viewer's household has no savings-type account at all
 * (active accounts only, same as every other balance-facing read in this app -- e.g.
 * src/lib/networth.ts's netWorthOverTime uses listAccounts({}, viewer) the same way): that is
 * exactly the configuration where an unflagged transfer to an outside bank silently understates
 * the month (ruling T1, case 3), so the tile has to say so instead of showing a confident zero.
 *
 * Uses `listAccounts` for its account set so a self-scoped viewer only ever sees deposits into
 * savings accounts THEY own (ruling R2, v1.13.0) -- the same boundary every other account-scoped
 * read in this app respects, rather than re-deriving a person filter here.
 */
function movedToSavings(month: string, viewer: Viewer): { movedToSavingsCents: number; noSavingsAccount: boolean } {
  const savingsAccountIds = listAccounts({}, viewer)
    .filter((account) => account.type === 'savings')
    .map((account) => account.id);
  if (savingsAccountIds.length === 0) return { movedToSavingsCents: 0, noSavingsAccount: true };

  const row = getDb()
    .select({ total: sql<number>`sum(${transactions.amountCents})` })
    .from(transactions)
    .where(
      and(
        eq(transactions.isTransfer, true),
        gt(transactions.amountCents, 0),
        inArray(transactions.accountId, savingsAccountIds),
        gte(transactions.date, monthStart(month)),
        lte(transactions.date, monthEnd(month)),
      ),
    )
    .get();

  return { movedToSavingsCents: row?.total ?? 0, noSavingsAccount: false };
}

/**
 * Ruling T1: gets its income/spend/net from `cashflowTrend(1, { endMonth: month }, viewer)` --
 * NOT a second query -- so this can never drift from the one series every other report reads.
 * `met` is `netCents >= targetCents` with `targetCents !== null`; a month with no target is
 * never "met" and never "missed", it simply has no opinion (matches this file's docblock and
 * the plan's own wording).
 *
 * v1.60.0 item 13c: `opts.row` is that same row when the caller already holds it -- a
 * cashflowTrend row read for this viewer with no person filter. It is used only when its month is
 * `month`; otherwise the row is read here as before.
 */
export function savingsProgress(month: string, viewer: Viewer, opts: { row?: MonthTrendRow } = {}): SavingsProgress {
  assertMonth(month);
  const target = getSavingsTarget(month);
  const [row] = opts.row?.month === month ? [opts.row] : cashflowTrend(1, { endMonth: month }, viewer);
  const incomeCents = row?.incomeCents ?? 0;
  const spendCents = row?.spendCents ?? 0;
  const netCents = row?.netCents ?? incomeCents - spendCents;
  const targetCents = resolveTargetCents(target, incomeCents);
  const met = targetCents !== null && netCents >= targetCents;
  const pct = targetCents !== null && targetCents > 0 ? Math.round((netCents / targetCents) * 100) : null;
  const { movedToSavingsCents, noSavingsAccount } = movedToSavings(month, viewer);

  return { month, target, targetCents, incomeCents, spendCents, netCents, pct, met, movedToSavingsCents, noSavingsAccount };
}

/**
 * Consecutive months ending at `endMonth` whose target was set AND met. Stops at the first miss
 * or the first month with no target -- both are the same "no streak past here" signal, since a
 * monthless gap is not a met month either. Bounded by `max` so a household with years of history
 * cannot make this walk unboundedly far back.
 */
export function savingsStreak(endMonth: string, viewer: Viewer, max: number = 24): number {
  assertMonth(endMonth);
  let streak = 0;
  let month = endMonth;
  while (streak < max) {
    const progress = savingsProgress(month, viewer);
    if (progress.target === null || !progress.met) break;
    streak += 1;
    month = addMonths(month, -1);
  }
  return streak;
}
