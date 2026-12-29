import { getDb } from '@/db/client';
import { transactions } from '@/db/schema';
import { isBounded } from './amount-bounds';
import type { CategorizeContext } from './engine';
import { isRecurringMarkKind, rekeyExactRules, type MerchantRuleRecord } from './rules';
import { dropStoreCount, setStoreCount, storeCounts } from './store-counts';
import { canFire, isStoreRule, storeKey } from './stores';

/**
 * What a store does next time hangs on the store's key, and its rename is what makes the key. So
 * every time a rename is written, changed, removed or switched, the memory moves to the key the
 * same purchases have now (renamesChanged, engine.ts); left behind, it would speak for nothing and
 * the next purchase would go to a pack's rule or the guess.
 */

/** The rules on one key that move together: the plain ones, those sharing one amount window, or its bill mark. */
interface Memory {
  key: string;
  rules: MerchantRuleRecord[];
}

/** Whether a store is a bill is its own answer, beside what it does next time. */
const isMark = (rule: MerchantRuleRecord): boolean => rule.matchType === 'exact' && isRecurringMarkKind(rule.ruleKind);

/** Did a person decide this? The app's own switch to asking is nobody's decision. */
function decided(rule: MerchantRuleRecord): boolean {
  if (rule.switchedFrom !== null) return false;
  return rule.decidedAt !== null || rule.createdBy !== null || rule.lastModifiedBy !== null || rule.corrections < 0;
}

/** Which of two rules a store keeps, once it can only keep one. Negative: `a`. */
function byStanding(a: MerchantRuleRecord, b: MerchantRuleRecord): number {
  const asks = (rule: MerchantRuleRecord) => Number(rule.ruleKind === 'always_ask');
  const [since, until] = [a.decidedAt ?? a.createdAt, b.decidedAt ?? b.createdAt];
  const newer = until.localeCompare(since);
  return (
    Number(canFire(b)) - Number(canFire(a)) ||
    Number(decided(b)) - Number(decided(a)) ||
    // Between two decisions the newer one; where nobody decided, asking is the safe answer.
    (decided(a) ? newer || asks(b) - asks(a) : asks(b) - asks(a) || newer)
  );
}

/** The rule that speaks for these: asking comes before filing when both can fire. */
function speaker(rules: readonly MerchantRuleRecord[]): MerchantRuleRecord {
  return rules.find((rule) => rule.ruleKind === 'always_ask' && canFire(rule)) ?? ([...rules].sort(byStanding)[0] as MerchantRuleRecord);
}

/** Where the store that had `key` is now. More than one key when a rename parted its spellings. */
function keysAfter(before: CategorizeContext, after: CategorizeContext): (key: string) => string[] {
  const went = new Map<string, Set<string>>();
  const follow = (text: string) => {
    const key = storeKey(text, before);
    const now = storeKey(text, after);
    const known = went.get(key);
    if (known === undefined) went.set(key, new Set([now]));
    else known.add(now);
  };
  for (const { text } of getDb().selectDistinct({ text: transactions.normalizedMerchant }).from(transactions).all()) follow(text);
  const renames = before.rules.filter((rule) => rule.ruleKind === 'rename' && rule.disabledAt === null);
  // An exact rename names a text the bank prints, with or without a purchase left to show it.
  for (const rule of renames) if (rule.matchType === 'exact') follow(rule.pattern);

  return (key) => {
    const seen = went.get(key);
    if (seen !== undefined) return [...seen];
    // No purchase to go by: what the rename was written on, else the key as a text of its own. A
    // rule on one spelling of a renamed store is neither, and stays on that spelling.
    const named = renames.filter((rule) => storeKey(rule.pattern, before) === key).map((rule) => storeKey(rule.pattern, after));
    if (named.length > 0) return [...new Set(named)];
    return [storeKey(key, before) === key ? storeKey(key, after) : key];
  };
}

/**
 * Moves every store's memory from the key it had under `before` to the one it has under `after`.
 * Two stores that become one keep one answer: a rule that can fire, then a person's decision, then
 * the newer one, and asking over anything nobody decided. A rule written together with the rename
 * was written for the new keys, and stays.
 */
export function moveStoreMemory(before: CategorizeContext, after: CategorizeContext): void {
  const memories = new Map<string, Memory>();
  for (const rule of after.rules) {
    if (!isStoreRule(rule) && !isMark(rule)) continue;
    const slot = JSON.stringify([isMark(rule), rule.pattern, rule.amountMinCents, rule.amountMaxCents]);
    const memory = memories.get(slot);
    if (memory === undefined) memories.set(slot, { key: rule.pattern, rules: [rule] });
    else memory.rules.push(rule);
  }
  const counts = storeCounts();
  if (memories.size === 0 && counts.length === 0) return;

  const keysOf = keysAfter(before, after);
  const old = new Set(before.rules.map((rule) => rule.id));
  const claims = new Map<string, { key: string; by: Memory[] }>();
  for (const memory of memories.values()) {
    const [first] = memory.rules as [MerchantRuleRecord];
    for (const key of memory.rules.some((rule) => old.has(rule.id)) ? keysOf(memory.key) : [memory.key]) {
      const slot = JSON.stringify([isMark(first), key, first.amountMinCents, first.amountMaxCents]);
      const claim = claims.get(slot);
      if (claim === undefined) claims.set(slot, { key, by: [memory] });
      else claim.by.push(memory);
    }
  }

  const won = new Map<Memory, string[]>();
  for (const { key, by } of claims.values()) {
    const [first] = [...by].sort((a, b) => {
      const [one, other] = [speaker(a.rules), speaker(b.rules)];
      return byStanding(one, other) || Number(b.key === key) - Number(a.key === key) || one.id - other.id;
    });
    won.set(first as Memory, [...(won.get(first as Memory) ?? []), key]);
  }

  const change = { drop: [] as number[], move: [] as { id: number; pattern: string }[], copy: [] as { id: number; pattern: string }[] };
  for (const memory of memories.values()) {
    const keys = won.get(memory) ?? [];
    const stays = keys.includes(memory.key);
    const [target, ...rest] = stays ? [memory.key, ...keys.filter((key) => key !== memory.key)] : keys;
    for (const { id } of memory.rules) {
      if (target === undefined) change.drop.push(id);
      else if (!stays) change.move.push({ id, pattern: target });
      for (const pattern of rest) change.copy.push({ id, pattern });
    }
  }
  rekeyExactRules(change);

  // A count goes along too, unless the store has a rule of its own there to count on.
  const settled = new Set([...won].flatMap(([memory, keys]) => {
    const [first] = memory.rules as [MerchantRuleRecord];
    return isBounded(first) || isMark(first) ? [] : keys;
  }));
  const moved = counts.map((count) => ({ count, keys: keysOf(count.storeKey) })).filter(({ count, keys }) => keys.length > 1 || keys[0] !== count.storeKey);
  for (const { count } of moved) dropStoreCount(count);
  for (const { count, keys } of moved) for (const key of keys) if (!settled.has(key)) setStoreCount({ ...count, storeKey: key });
}
