import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { budgets, monthClosures, transactions, transactionSplits, users } from '@/db/schema';
import { archivedCategoryIds } from '@/lib/categories';
import { nowIso } from '@/lib/clock';
import { buildContext, type CategorizeContext } from '@/lib/categorize/engine';
import { switchToAsk } from '@/lib/categorize/next-time';
import { isBounded } from '@/lib/categorize/amount-bounds';
import { householdRuleFor, isMixedPurchase, purchaseAsks, rulesOfStore, storeKey, storeRuleFor } from '@/lib/categorize/stores';
import { addMonths, currentMonth, monthOf, monthRange } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { endSingleMonthTargets } from '@/lib/savings-target';
import { getSetting, setSetting } from '@/lib/settings';

/**
 * What an existing household needs done once when it moves to the redesigned app. Run at boot only
 * (instrumentation-node.ts), never by opening a database: a test or a script that reads a copy of
 * somebody's data must not change it.
 *
 * Each step and the setting that marks it done are written in one transaction, so a process that
 * stops half way has done a step whole or not at all, and the next start does the rest. None of
 * them raises a notification.
 */
interface UpgradeStep {
  /** The settings key that marks the step done; its value is when. */
  key: string;
  run(now: Date): void;
}

const SETTING_PERSONAL_BUDGETS = 'personal_budgets';

export const UPGRADE_STEPS: readonly UpgradeStep[] = [
  { key: 'upgrade_stores_ask', run: makeMixedHabitsAsk },
  { key: 'upgrade_months_closed', run: closePastMonths },
  { key: 'upgrade_personal_budgets', run: keepPersonalBudgets },
  { key: 'upgrade_savings_targets', run: (now) => endSingleMonthTargets(currentMonth(now, readEnv().tz), now) },
];

export function runUpgradeSteps(now: Date): void {
  const todo = UPGRADE_STEPS.filter((step) => getSetting(step.key) === null);
  if (todo.length === 0) return;
  const fresh = isNewInstall();
  for (const step of todo) {
    try {
      getDb().transaction(() => {
        if (!fresh) step.run(now);
        setSetting(step.key, nowIso(now));
      });
    } catch (error) {
      // Not marked, so the next start tries this one again; the others do not wait for it.
      console.error(`[upgrade] ${step.key} failed; it is tried again at the next start`, error);
    }
  }
}

/** Nobody has signed up and nothing was ever imported: there is no past to bring along. */
function isNewInstall(): boolean {
  const db = getDb();
  const person = db.select({ id: users.id }).from(users).limit(1).get();
  const purchase = db.select({ id: transactions.id }).from(transactions).limit(1).get();
  return person === undefined && purchase === undefined;
}

/**
 * A store somebody has filed under two or more categories by hand asks from now on. The app
 * remembers where it filed until now, so "Keep filing as" can put that back. No row is touched.
 */
function makeMixedHabitsAsk(now: Date): void {
  const filed = getDb()
    .select({
      merchant: transactions.normalizedMerchant,
      amountCents: transactions.amountCents,
      categoryId: transactions.categoryId,
      date: transactions.date,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.categorizationSource, 'manual'),
        eq(transactions.isTransfer, false),
        isNotNull(transactions.categoryId),
        sql`not exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id})`,
      ),
    )
    .orderBy(asc(transactions.date), asc(transactions.id))
    .all();

  const ctx = buildContext();
  const archived = archivedCategoryIds();
  const habits = new Map<string, { counts: Map<number, { count: number; latest: string }>; texts: Set<string> }>();
  for (const row of filed) {
    const key = storeKey(row.merchant, ctx);
    const categoryId = row.categoryId as number;
    if (key === '' || archived.has(categoryId)) continue;
    // An amount rule already says why this one is filed elsewhere, so it is no sign of a mixed store.
    const rule = storeRuleFor(row.merchant, row.amountCents, ctx);
    if (rule !== null && isBounded(rule) && rule.categoryId === categoryId) continue;
    const habit = habits.get(key) ?? { counts: new Map<number, { count: number; latest: string }>(), texts: new Set<string>() };
    habit.counts.set(categoryId, { count: (habit.counts.get(categoryId)?.count ?? 0) + 1, latest: row.date });
    habit.texts.add(row.merchant);
    habits.set(key, habit);
  }

  for (const [key, { counts, texts }] of habits) {
    if (counts.size < 2) continue;
    // Read again each time: the last switch may have changed a rule this store shares.
    const fresh = buildContext();
    // The store asks by its name, yet a broad rule of the household's may file one of its spellings.
    const filesAnyway = [...texts].some((text) => isMixedPurchase(text, key) && !purchaseAsks(text, null, fresh));
    if (purchaseAsks(key, null, fresh) && !filesAnyway) continue;
    switchToAsk({ key, fromCategoryId: filesUnder(key, texts, counts, archived, fresh), at: now }, fresh);
  }
}

/** The category the household's rule files the store under, else the one used most, the latest on a tie. */
function filesUnder(
  key: string,
  texts: ReadonlySet<string>,
  counts: ReadonlyMap<number, { count: number; latest: string }>,
  archived: ReadonlySet<number>,
  ctx: CategorizeContext,
): number {
  const spelling = rulesOfStore(key, ctx).find((rule) => !isBounded(rule) && rule.disabledAt === null && rule.categoryId !== null);
  const broad = [...texts].map((text) => householdRuleFor(text, null, ctx)).find((rule) => rule !== null);
  const own = storeRuleFor(key, null, ctx)?.categoryId ?? spelling?.categoryId ?? broad?.categoryId ?? null;
  if (own !== null && !archived.has(own)) return own;
  const [most] = [...counts].sort(([a, x], [b, y]) => y.count - x.count || y.latest.localeCompare(x.latest) || a - b);
  return (most as [number, unknown])[0];
}

/**
 * Months close by themselves from now on. Without this, a household that never closed one would be
 * sent a summary for every month it has.
 */
function closePastMonths(now: Date): void {
  const db = getDb();
  const at = nowIso(now);
  db.update(monthClosures).set({ summarySentAt: at }).where(isNull(monthClosures.summarySentAt)).run();
  const first = db
    .select({ earliest: sql<string | null>`min(${transactions.date})` })
    .from(transactions)
    .get()?.earliest;
  const last = addMonths(currentMonth(now, readEnv().tz), -1);
  if (!first || monthOf(first) > last) return;
  for (const month of monthRange(monthOf(first), last)) {
    db.insert(monthClosures).values({ month, closedBy: null, closedAt: at, summarySentAt: at }).onConflictDoNothing().run();
  }
}

/** Personal budgets are a setting now: on where somebody has a limit of their own today, else off. */
function keepPersonalBudgets(): void {
  if (getSetting(SETTING_PERSONAL_BUDGETS) !== null) return;
  const rows = getDb()
    .select({ userId: budgets.userId, categoryId: budgets.categoryId, amountCents: budgets.amountCents })
    .from(budgets)
    .where(eq(budgets.scope, 'personal'))
    .orderBy(asc(budgets.effectiveMonth))
    .all();
  // The latest row of a limit decides, and one with no amount took the limit away.
  const latest = new Map(rows.map((row) => [`${row.userId}:${row.categoryId}`, row.amountCents]));
  const inUse = [...latest.values()].some((amount) => amount !== null);
  setSetting(SETTING_PERSONAL_BUDGETS, inUse ? 'on' : 'off');
}
