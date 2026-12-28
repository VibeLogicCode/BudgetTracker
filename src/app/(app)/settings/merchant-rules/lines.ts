import { and, eq, ne, sql } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { transactions } from '@/db/schema';
import type { CategoryRecord } from '@/lib/categories';
import { isBounded } from '@/lib/categorize/amount-bounds';
import { buildContext, ruleImpactCounts, type CategorizeContext } from '@/lib/categorize/engine';
import type { MatchType, MerchantRuleRecord, RuleKind } from '@/lib/categorize/rules';
import { askRuleFor, isMixedStore, isStoreRule, purchaseAsks, storeKey, storeName, storeNameOfKey, storeRuleFor } from '@/lib/categorize/stores';
import { amountWords } from './words';

/** What the page needs to change a rule: its own fields, and whether a preset pack put it here. */
export interface EditableRule {
  id: number;
  pattern: string;
  matchType: MatchType;
  ruleKind: RuleKind;
  categoryId: number | null;
  renameTo: string | null;
  amountMinCents: number | null;
  amountMaxCents: number | null;
  attributedUserId: number | null;
  preset: boolean;
  off: boolean;
}

/** One store, and what it does next time. */
export interface StoreLine {
  id: string;
  /** The bank text Next time is set with. */
  merchant: string;
  name: string;
  detail: string | null;
  /** 'ask' or a category's id. null where the rule is not in use, so there is nothing to change yet. */
  nextTime: string | null;
  /** null: the store asks because the app knows it sells everything. */
  rule: EditableRule | null;
  /** It would still ask without its rule. */
  mixed: boolean;
}

/** Any other rule: what it is about, and what it does. */
export interface RuleLine {
  title: string;
  detail: string;
  rule: EditableRule;
}

export type KindGroup = 'text' | 'amount' | 'person' | 'name' | 'transfer' | 'bill';

export interface RememberedRules {
  ask: StoreLine[];
  file: StoreLine[];
  preset: RuleLine[];
  more: Record<KindGroup, RuleLine[]>;
}

interface Names {
  categories: readonly CategoryRecord[];
  people: readonly { id: number; name: string }[];
}

function editable(rule: MerchantRuleRecord): EditableRule {
  return {
    id: rule.id,
    pattern: rule.pattern,
    matchType: rule.matchType,
    ruleKind: rule.ruleKind,
    categoryId: rule.categoryId,
    renameTo: rule.renameTo,
    amountMinCents: rule.amountMinCents,
    amountMaxCents: rule.amountMaxCents,
    attributedUserId: rule.attributedUserId,
    preset: rule.packSource !== null,
    off: rule.disabledAt !== null,
  };
}

const joined = (parts: readonly (string | null)[]) => parts.filter((part) => part !== null).join(' · ');

function countWords(count: number | undefined): string | null {
  return count === undefined || count === 0 ? null : `${count} ${count === 1 ? 'transaction' : 'transactions'}`;
}

function categoryName(id: number | null, names: Names): string {
  return names.categories.find((category) => category.id === id)?.name ?? 'Uncategorized';
}

const archivedWords = (rule: MerchantRuleRecord, names: Names) => `${categoryName(rule.categoryId, names)} is archived, so this files nothing`;

function groupOf(rule: MerchantRuleRecord): KindGroup {
  switch (rule.ruleKind) {
    case 'attribution':
      return 'person';
    case 'rename':
      return 'name';
    case 'transfer':
    case 'not_transfer':
      return 'transfer';
    case 'recurring':
    case 'not_recurring':
      return 'bill';
    default:
      return isBounded(rule) ? 'amount' : 'text';
  }
}

function titleOf(rule: MerchantRuleRecord): string {
  if (rule.matchType === 'contains') return `Names with “${rule.pattern}” in them`;
  return rule.matchType === 'word' ? `Names with the word “${rule.pattern}”` : rule.pattern;
}

function outcomeOf(rule: MerchantRuleRecord, names: Names): string {
  switch (rule.ruleKind) {
    case 'category':
      return rule.categoryArchived ? archivedWords(rule, names) : `Files as ${categoryName(rule.categoryId, names)}`;
    case 'always_ask':
      return 'Asks every time';
    case 'attribution': {
      const person = names.people.find((candidate) => candidate.id === rule.attributedUserId);
      return person === undefined ? 'Shared' : `For ${person.name}`;
    }
    case 'rename':
      return `Shown as ${rule.renameTo ?? ''}`;
    case 'transfer':
      return 'A transfer, not spending';
    case 'not_transfer':
      return 'Spending, not a transfer';
    case 'recurring':
      return 'A bill';
    case 'not_recurring':
      return 'Not a bill';
  }
}

function lineOf(rule: MerchantRuleRecord, names: Names, counts: ReadonlyMap<number, number>): RuleLine {
  return {
    title: titleOf(rule),
    detail: joined([
      rule.disabledAt === null ? null : 'Turned off',
      outcomeOf(rule, names),
      isBounded(rule) ? amountWords(rule.amountMinCents, rule.amountMaxCents) : null,
      countWords(counts.get(rule.id)),
    ]),
    rule: editable(rule),
  };
}

function storeLineOf(rule: MerchantRuleRecord, names: Names, counts: ReadonlyMap<number, number>, ctx: CategorizeContext): StoreLine {
  const key = storeKey(rule.pattern, ctx);
  const off = rule.disabledAt !== null;
  const silenced = !off && rule.ruleKind === 'category' && storeRuleFor(rule.pattern, null, ctx)?.ruleKind === 'always_ask';
  return {
    id: `rule-${rule.id}`,
    merchant: rule.pattern,
    name: storeNameOfKey(key, ctx),
    detail:
      joined([
        off ? 'Turned off' : null,
        silenced ? 'Not used, because this store asks' : null,
        // Without its select the row has to say what the rule was for.
        off || silenced ? outcomeOf(rule, names) : null,
        !off && rule.categoryArchived ? archivedWords(rule, names) : null,
        rule.pattern === key ? null : `Only for “${rule.pattern}”`,
        rule.switchedFrom === null ? null : `Filed as ${categoryName(rule.switchedFrom, names)} before`,
        countWords(counts.get(rule.id)),
      ]) || null,
    nextTime: off || silenced ? null : rule.ruleKind === 'always_ask' ? 'ask' : String(rule.categoryId),
    rule: editable(rule),
    mixed: isMixedStore(key),
  };
}

/** Stores this household buys from that ask by themselves: on the app's list, with no rule of anybody's. */
function storesOnTheList(ctx: CategorizeContext): StoreLine[] {
  const texts = getDb()
    .select({ merchant: transactions.normalizedMerchant, count: sql<number>`count(*)` })
    .from(transactions)
    .where(and(eq(transactions.isTransfer, false), ne(transactions.normalizedMerchant, '')))
    .groupBy(transactions.normalizedMerchant)
    .all();
  const stores = new Map<string, { merchant: string; name: string; count: number }>();
  for (const { merchant, count } of texts) {
    if (!purchaseAsks(merchant, null, ctx) || askRuleFor(merchant, null, ctx) !== null) continue;
    const key = storeKey(merchant, ctx);
    const known = stores.get(key);
    if (known === undefined) stores.set(key, { merchant, name: storeName(merchant, ctx), count });
    else known.count += count;
  }
  return [...stores].map(([key, store]) => ({
    id: `list-${key}`,
    merchant: store.merchant,
    name: store.name,
    detail: joined(['Asks unless you say otherwise', countWords(store.count)]),
    nextTime: 'ask',
    rule: null,
    mixed: true,
  }));
}

/** Everything the app remembers, in the order the page shows it. */
export function rememberedRules(names: Names, ctx: CategorizeContext = buildContext()): RememberedRules {
  const counts = ruleImpactCounts(ctx);
  const ask = storesOnTheList(ctx);
  const file: StoreLine[] = [];
  const preset: RuleLine[] = [];
  const more: Record<KindGroup, RuleLine[]> = { text: [], amount: [], person: [], name: [], transfer: [], bill: [] };
  for (const rule of ctx.rules) {
    if (rule.packSource !== null) preset.push(lineOf(rule, names, counts));
    else if (isStoreRule(rule) && !isBounded(rule)) (rule.ruleKind === 'always_ask' ? ask : file).push(storeLineOf(rule, names, counts, ctx));
    else more[groupOf(rule)].push(lineOf(rule, names, counts));
  }

  const byName = (a: StoreLine, b: StoreLine) => a.name.localeCompare(b.name) || a.merchant.localeCompare(b.merchant);
  const byText = (a: RuleLine, b: RuleLine) => a.rule.pattern.localeCompare(b.rule.pattern) || a.rule.id - b.rule.id;
  ask.sort(byName);
  file.sort(byName);
  preset.sort(byText);
  for (const lines of Object.values(more)) lines.sort(byText);
  return { ask, file, preset, more };
}
