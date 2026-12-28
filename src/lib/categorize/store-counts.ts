import { and, asc, eq, inArray } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { storeCorrections } from '@/db/schema';
import { listRules } from './rules';

/**
 * How many purchases a person moved away from the category that a rule over many stores files one
 * of them under. A store with a rule of its own keeps its count on that rule (next-time.ts). Here a
 * count is only a number: it files nothing, it goes when the rule is deleted, and it means nothing
 * once the rule files somewhere else.
 */
export type StoreCount = typeof storeCorrections.$inferSelect;

/** SQLite binds at most 999 values to one statement. */
const KEY_CHUNK = 400;

/** The counts on these stores, or every count there is. */
export function storeCounts(keys?: readonly string[]): StoreCount[] {
  if (keys === undefined) return getDb().select().from(storeCorrections).all();
  const wanted = [...new Set(keys)];
  const out: StoreCount[] = [];
  for (let offset = 0; offset < wanted.length; offset += KEY_CHUNK) {
    out.push(
      ...getDb()
        .select()
        .from(storeCorrections)
        .where(inArray(storeCorrections.storeKey, wanted.slice(offset, offset + KEY_CHUNK)))
        .orderBy(asc(storeCorrections.storeKey), asc(storeCorrections.ruleId))
        .all(),
    );
  }
  return out;
}

export function setStoreCount(count: StoreCount): void {
  const { categoryId, corrections } = count;
  getDb()
    .insert(storeCorrections)
    .values(count)
    .onConflictDoUpdate({ target: [storeCorrections.ruleId, storeCorrections.storeKey], set: { categoryId, corrections } })
    .run();
}

/** Somebody decided what this store does, or the app made it ask: what was counted before is over. */
export function dropStoreCounts(key: string): void {
  getDb().delete(storeCorrections).where(eq(storeCorrections.storeKey, key)).run();
}

export function dropStoreCount(count: StoreCount): void {
  getDb()
    .delete(storeCorrections)
    .where(and(eq(storeCorrections.ruleId, count.ruleId), eq(storeCorrections.storeKey, count.storeKey)))
    .run();
}

const sameStore = (a: StoreCount) => (b: StoreCount) => a.ruleId === b.ruleId && a.storeKey === b.storeKey;
const sameCount = (a: StoreCount | undefined, b: StoreCount | undefined) => a?.categoryId === b?.categoryId && a?.corrections === b?.corrections;

/** What a change did to the counts, for its undo. */
export function countsMoved(before: readonly StoreCount[], after: readonly StoreCount[]): { before: StoreCount[]; after: StoreCount[] } {
  return {
    before: before.filter((count) => !sameCount(count, after.find(sameStore(count)))),
    after: after.filter((count) => !sameCount(count, before.find(sameStore(count)))),
  };
}

/** Puts counts back as they were. A count that moved since is newer than the undo, and stays. */
export function restoreStoreCounts(moved: { before: readonly StoreCount[]; after: readonly StoreCount[] }): void {
  const now = storeCounts([...moved.before, ...moved.after].map((count) => count.storeKey));
  for (const count of moved.after) {
    if (!sameCount(count, now.find(sameStore(count))) || moved.before.some(sameStore(count))) continue;
    dropStoreCount(count);
  }
  if (moved.before.length === 0) return;
  // A rule deleted since took its counts with it.
  const rules = new Set(listRules().map((rule) => rule.id));
  for (const count of moved.before) {
    if (rules.has(count.ruleId) && sameCount(moved.after.find(sameStore(count)), now.find(sameStore(count)))) setStoreCount(count);
  }
}
