import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { transactions, transactionSplits } from '@/db/schema';
import { isSelfScoped, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { archivedCategoryIds, listCategories } from '@/lib/categories';
import { captureBefore, recordChange } from '@/lib/changes';
import { nowIso } from '@/lib/clock';
import { getSetting, setSetting } from '@/lib/settings';
import { isBounded } from './amount-bounds';
import { buildContext, categorizeTransaction, type CategorizeContext } from './engine';
import {
  deleteRule,
  exactRuleOwner,
  patternMatches,
  ruleOwnedError,
  setStoreRuleState,
  upsertRuleFromCorrection,
  type MerchantRuleRecord,
} from './rules';
import { dropStoreCounts, setStoreCount, storeCounts } from './store-counts';
import {
  householdRuleFor,
  isMixedStore,
  isStoreRule,
  purchaseAsks,
  rulesOfStore,
  storeKey,
  storeName,
  storeNameOfKey,
  storeRuleFor,
  writeStoreRule,
  type StoreDecision,
} from './stores';

/**
 * What a store does next time: file under one category, or ask. One exact rule on the store's key
 * holds it, so every spelling the bank prints gives the same answer (stores.ts). Without one, a
 * broader rule somebody in the household wrote is the answer. `unset` is a store nobody in the
 * house has decided about; a pack's rule or the guess may still fill its category in.
 */
export type NextTime = { mode: 'file'; categoryId: number } | { mode: 'ask' } | { mode: 'unset' };

export interface StoreMemory {
  key: string;
  name: string;
  nextTime: NextTime;
  /** The two categories its purchases are filed under most, the most used first. */
  usual: { categoryId: number; count: number }[];
  /** The category the store filed under before the app made it ask. */
  switchedFrom: number | null;
}

export interface SwitchedStore {
  key: string;
  name: string;
  fromCategoryId: number;
}

/** One wording, one place: a purchase whose bank text is empty belongs to no store. */
export const NO_STORE_ERROR = 'The bank gave this purchase no name, so there is no store to remember.';
export const UNKNOWN_CATEGORY_ERROR = 'That category no longer exists.';
export const ARCHIVED_NEXT_TIME_ERROR = 'That category is archived, so a store cannot file there. Pick another one.';

/** Moving this many purchases away from the category a store files under makes the store ask. */
export const CORRECTIONS_TO_SWITCH = 2;

const USUAL_MAX = 2;

/** What each of these bank texts' stores does next time, by the text it was asked with. */
export function storeMemory(normalizedMerchants: string[], ctx: CategorizeContext = buildContext()): Map<string, StoreMemory> {
  const usual = usualCategories(new Set(normalizedMerchants.map((text) => storeKey(text, ctx)).filter((key) => key !== '')), ctx);
  const out = new Map<string, StoreMemory>();
  for (const text of normalizedMerchants) {
    if (out.has(text)) continue;
    const key = storeKey(text, ctx);
    const rule = storeRuleFor(text, null, ctx);
    out.set(text, {
      key,
      name: storeName(text, ctx),
      nextTime: nextTimeOf(text, key, ctx),
      usual: usual.get(key) ?? [],
      switchedFrom: rule !== null && rule.ruleKind === 'always_ask' ? rule.switchedFrom : null,
    });
  }
  return out;
}

function nextTimeOf(text: string, key: string, ctx: CategorizeContext): NextTime {
  if (text === '') return { mode: 'unset' };
  if (purchaseAsks(text, null, ctx)) return { mode: 'ask' };
  const rule = householdRuleFor(text, null, ctx);
  if (rule !== null && rule.categoryId !== null) return { mode: 'file', categoryId: rule.categoryId };
  // A text the mixed list leaves out (Costco Gas) still belongs to a store that asks.
  return isMixedStore(key) ? { mode: 'ask' } : { mode: 'unset' };
}

/** Filed purchases only: a guess or a new store's answer nobody has looked at is not a habit yet. */
function usualCategories(keys: ReadonlySet<string>, ctx: CategorizeContext): Map<string, { categoryId: number; count: number }[]> {
  const out = new Map<string, { categoryId: number; count: number }[]>();
  if (keys.size === 0) return out;
  const archived = archivedCategoryIds();
  const rows = getDb()
    .select({
      merchant: transactions.normalizedMerchant,
      categoryId: transactions.categoryId,
      count: sql<number>`count(*)`,
      latest: sql<string>`max(${transactions.date})`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.isTransfer, false),
        eq(transactions.newStore, false),
        isNotNull(transactions.categoryId),
        inArray(transactions.categorizationSource, ['manual', 'rule']),
        sql`not exists (select 1 from ${transactionSplits} where ${transactionSplits.txnId} = ${transactions.id})`,
      ),
    )
    .groupBy(transactions.normalizedMerchant, transactions.categoryId)
    .all();
  const byKey = new Map<string, Map<number, { count: number; latest: string }>>();
  for (const row of rows) {
    const key = storeKey(row.merchant, ctx);
    const categoryId = row.categoryId as number;
    if (!keys.has(key) || archived.has(categoryId)) continue;
    const counts = byKey.get(key) ?? new Map<number, { count: number; latest: string }>();
    const so = counts.get(categoryId) ?? { count: 0, latest: '' };
    counts.set(categoryId, { count: so.count + row.count, latest: so.latest > row.latest ? so.latest : row.latest });
    byKey.set(key, counts);
  }
  for (const [key, counts] of byKey) {
    out.set(
      key,
      [...counts]
        .sort(([a, x], [b, y]) => y.count - x.count || y.latest.localeCompare(x.latest) || a - b)
        .slice(0, USUAL_MAX)
        .map(([categoryId, { count }]) => ({ categoryId, count })),
    );
  }
  return out;
}

/** Why a store cannot file under this category, or null. */
export function categoryProblem(categoryId: number): string | null {
  const category = listCategories({ includeArchived: true }).find((row) => row.id === categoryId);
  if (category === undefined) return UNKNOWN_CATEGORY_ERROR;
  return category.isArchived ? ARCHIVED_NEXT_TIME_ERROR : null;
}

function categoryName(categoryId: number): string {
  return listCategories({ includeArchived: true }).find((row) => row.id === categoryId)?.name ?? 'Uncategorized';
}

type Decided = { mode: 'file'; categoryId: number } | { mode: 'ask' };

/**
 * A person says what the stores of these bank texts do from now on. For a press that is recorded as
 * one change: the caller holds the transaction, records it, and takes it all back when refused.
 */
export function decideStores(
  input: { viewer: Viewer; normalizedMerchants: readonly string[]; nextTime: Decided; at: Date },
  ctx: CategorizeContext,
): { ok: true } | { ok: false; error: string } {
  const { viewer, nextTime, at } = input;
  if (isSelfScoped(viewer)) return { ok: false, error: SELF_ONLY_ERROR };
  if (nextTime.mode === 'file') {
    const problem = categoryProblem(nextTime.categoryId);
    if (problem !== null) return { ok: false, error: problem };
  }
  const decision: StoreDecision = nextTime.mode === 'file' ? { kind: 'category', categoryId: nextTime.categoryId } : { kind: 'always_ask' };
  const textsByKey = new Map<string, string[]>();
  for (const text of new Set(input.normalizedMerchants)) {
    if (text !== '') textsByKey.set(storeKey(text, ctx), [...(textsByKey.get(storeKey(text, ctx)) ?? []), text]);
  }
  for (const [key, texts] of textsByKey) {
    const written = writeStoreRule({ key, texts, decision, userId: viewer.id, actorRole: viewer.role, enableDisabled: true, at }, ctx);
    if (!written.ok) return { ok: false, error: ruleOwnedError(written.ownerName, viewer) };
    // Said anew, so an earlier "Keep filing as" no longer holds the app back, and the count restarts.
    if (!written.changed) setStoreRuleState(written.ruleId, { corrections: 0, switchedFrom: null });
  }
  return { ok: true };
}

/** A person says what a store does from now on. Rows already filed stay as they are. */
export function setNextTime(input: {
  viewer: Viewer;
  normalizedMerchant: string;
  nextTime: Decided;
  at: Date;
}): { ok: true; changeId: number | null } | { ok: false; error: string } {
  const { viewer, nextTime, at } = input;
  if (isSelfScoped(viewer)) return { ok: false, error: SELF_ONLY_ERROR };
  const text = input.normalizedMerchant.trim().toUpperCase();
  if (text === '') return { ok: false, error: NO_STORE_ERROR };

  return getDb().transaction(() => {
    const ctx = buildContext();
    const before = captureBefore({ rowIds: [], merchants: [text] }, ctx);
    // Refused for one store, it has written nothing.
    const decided = decideStores({ viewer, normalizedMerchants: [text], nextTime, at }, ctx);
    if (!decided.ok) return decided;
    const name = storeName(text, ctx);
    const label = nextTime.mode === 'file' ? `${name}: files as ${categoryName(nextTime.categoryId)} from now on` : `${name}: asks from now on`;
    return { ok: true as const, changeId: recordChange({ userId: viewer.id, kind: 'next_time', label, before, at }) };
  });
}

/**
 * The app's own switch: the store's category rule gives way to an Always ask rule that remembers
 * the category. It keeps the author the store's rule had, so the same person can change it back.
 */
export function switchToAsk(input: { key: string; fromCategoryId: number; at: Date }, ctx: CategorizeContext): void {
  const rules = rulesOfStore(input.key, ctx).filter((rule) => !isBounded(rule));
  const own = rules.find((rule) => rule.pattern === input.key && rule.ruleKind === 'category') ?? rules.find((rule) => rule.ruleKind === 'category');
  for (const rule of rules) deleteRule(rule.id);
  dropStoreCounts(input.key);
  const written = upsertRuleFromCorrection({
    pattern: input.key,
    matchType: 'exact',
    ruleKind: 'always_ask',
    categoryId: null,
    createdBy: own?.createdBy ?? null,
    actorRole: 'admin',
    at: input.at,
  });
  if (written.ok) setStoreRuleState(written.ruleId, { switchedFrom: input.fromCategoryId });
}

/** The rule that files this purchase by itself, or null when it asks or only a guess is left. */
function filingRule(merchant: string, amountCents: number, ctx: CategorizeContext): MerchantRuleRecord | null {
  const { matchedRuleId } = categorizeTransaction({ id: 0, normalizedMerchant: merchant, amountCents }, ctx);
  return matchedRuleId === null ? null : (ctx.rules.find((rule) => rule.id === matchedRuleId) ?? null);
}

const textsCache = new WeakMap<CategorizeContext, Map<string, string[]>>();

/** Every bank text on a purchase of this store. */
function textsOfStore(key: string, ctx: CategorizeContext): string[] {
  let byKey = textsCache.get(ctx);
  if (byKey === undefined) {
    byKey = new Map();
    for (const { merchant } of getDb().selectDistinct({ merchant: transactions.normalizedMerchant }).from(transactions).all()) {
      const store = storeKey(merchant, ctx);
      const texts = byKey.get(store);
      if (texts === undefined) byKey.set(store, [merchant]);
      else texts.push(merchant);
    }
    textsCache.set(ctx, byKey);
  }
  return byKey.get(key) ?? [];
}

/**
 * Would an exact rule on the store, saying what `broad` says, change what any of its purchases
 * does? It speaks for every spelling and amount, and another rule or the list of mixed stores can
 * already answer for some of them.
 */
function changesTheStore(key: string, broad: MerchantRuleRecord, ctx: CategorizeContext): boolean {
  const texts = textsOfStore(key, ctx);
  const windows = ctx.rules.filter((rule) => isBounded(rule) && [key, ...texts].some((text) => patternMatches(rule.pattern, rule.matchType, text)));
  const files = (text: string, amountCents: number, context: CategorizeContext) =>
    categorizeTransaction({ id: 0, normalizedMerchant: text, amountCents }, context);
  if (windows.length === 0 && !purchaseAsks(key, null, ctx)) {
    // The usual store, whose every purchase already files there: one more rule saying so changes nothing.
    const same = texts.every((text) => {
      const now = files(text, 0, ctx);
      return now.source === 'rule' && now.categoryId === broad.categoryId;
    });
    if (same) return false;
  }

  const own: MerchantRuleRecord = { ...broad, id: 0, pattern: key, matchType: 'exact', createdBy: null, lastModifiedBy: null, packSource: null };
  const after: CategorizeContext = { ...ctx, rules: [...ctx.rules, own] };
  if (purchaseAsks(key, null, ctx) !== purchaseAsks(key, null, after)) return true;
  // The answer can only turn where an amount window starts or has just ended.
  const amounts = new Set([0]);
  for (const rule of windows) {
    if (rule.amountMinCents !== null) amounts.add(rule.amountMinCents);
    if (rule.amountMaxCents !== null) amounts.add(rule.amountMaxCents + 1);
  }
  return texts.some((text) =>
    [...amounts].some((amountCents) => {
      const [was, is] = [files(text, amountCents, ctx), files(text, amountCents, after)];
      return was.categoryId !== is.categoryId || was.source !== is.source;
    }),
  );
}

/**
 * Counts one more purchase moved away from what `rule` says this store is. Returns the count, or
 * null when it does not count: the store has a rule of its own, on or off, or one saying what
 * `rule` says would change what the store does, which "Keep filing" would then write.
 */
function countCorrection(key: string, rule: MerchantRuleRecord, categoryId: number, ctx: CategorizeContext): number | null {
  // A pack's own exact rule on the store holds the count as well as a person's does.
  if (isStoreRule(rule) || (rule.matchType === 'exact' && rule.pattern === key)) {
    const corrections = rule.corrections + 1;
    if (corrections < CORRECTIONS_TO_SWITCH) setStoreRuleState(rule.id, { corrections });
    return corrections;
  }
  if (exactRuleOwner(key, 'category') !== null || changesTheStore(key, rule, ctx)) return null;
  const known = storeCounts([key]).find((count) => count.ruleId === rule.id && count.categoryId === categoryId);
  const corrections = (known?.corrections ?? 0) + 1;
  if (corrections < CORRECTIONS_TO_SWITCH) setStoreCount({ ruleId: rule.id, storeKey: key, categoryId, corrections });
  return corrections;
}

/**
 * Counts purchases a person moved away from the category their store files under. One change counts
 * once for a store however many of its purchases it moved, and the second one makes the store ask.
 * Only a move away from the store's own category counts, so correcting the same purchase twice does
 * not, and a store somebody said to keep filing never counts again.
 *
 * The count is kept on the store's exact rule. A store only a broad rule files has none, so there
 * it is a number beside that rule (store-counts.ts), never a rule of its own: it would go on filing
 * the store after the broad one was changed or removed.
 */
export function noteCorrections(
  input: { moved: readonly { merchant: string; amountCents: number; fromCategoryId: number | null }[]; toCategoryId: number; at: Date },
  ctx: CategorizeContext,
): SwitchedStore[] {
  const switched: SwitchedStore[] = [];
  const counted = new Set<string>();
  for (const row of input.moved) {
    const key = storeKey(row.merchant, ctx);
    if (key === '' || counted.has(key) || row.fromCategoryId === null || row.fromCategoryId === input.toCategoryId) continue;
    const rule = filingRule(row.merchant, row.amountCents, ctx);
    if (rule === null || rule.categoryId !== row.fromCategoryId || isBounded(rule)) continue;
    counted.add(key);
    if (rulesOfStore(key, ctx).some((other) => other.corrections < 0)) continue;
    const corrections = countCorrection(key, rule, row.fromCategoryId, ctx);
    if (corrections === null || corrections < CORRECTIONS_TO_SWITCH) continue;
    switchToAsk({ key, fromCategoryId: row.fromCategoryId, at: input.at }, ctx);
    switched.push({ key, name: storeName(row.merchant, ctx), fromCategoryId: row.fromCategoryId });
  }
  return switched;
}

/**
 * "Keep filing as X": takes the app's switch back, for good. The store files as before, under the
 * same author, and the app never switches it by itself again until somebody sets it anew.
 */
export function keepFiling(input: { viewer: Viewer; storeKey: string; at: Date }): { ok: boolean } {
  if (isSelfScoped(input.viewer)) return { ok: false };
  return getDb().transaction(() => {
    const ctx = buildContext();
    const key = input.storeKey.trim().toUpperCase();
    const asks = rulesOfStore(key, ctx).find((rule) => rule.pattern === key && rule.ruleKind === 'always_ask' && rule.switchedFrom !== null);
    const categoryId = asks?.switchedFrom ?? null;
    if (asks === undefined || categoryId === null || categoryProblem(categoryId) !== null) return { ok: false };
    const before = captureBefore({ rowIds: [], merchants: [key] }, ctx);
    deleteRule(asks.id);
    const written = upsertRuleFromCorrection({
      pattern: key,
      matchType: 'exact',
      ruleKind: 'category',
      categoryId,
      createdBy: asks.createdBy,
      actorRole: 'admin',
      at: input.at,
    });
    if (!written.ok) return { ok: false };
    setStoreRuleState(written.ruleId, { corrections: -1 });
    recordChange({
      userId: input.viewer.id,
      kind: 'keep_filing',
      label: `${storeNameOfKey(key, ctx)}: keeps filing as ${categoryName(categoryId)}`,
      before,
      at: input.at,
    });
    return { ok: true };
  });
}

const seenKey = (userId: number) => `switched_seen:${userId}`;

/** The stores the app made ask since this person last looked, newest first, for one line on Home. */
export function switchedStores(viewer: Viewer): SwitchedStore[] {
  if (isSelfScoped(viewer)) return [];
  const seen = getSetting(seenKey(viewer.id)) ?? '';
  const ctx = buildContext();
  return ctx.rules
    .filter((rule) => rule.ruleKind === 'always_ask' && rule.disabledAt === null && rule.switchedFrom !== null && rule.createdAt > seen)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.pattern.localeCompare(b.pattern))
    .map((rule) => ({ key: rule.pattern, name: storeNameOfKey(rule.pattern, ctx), fromCategoryId: rule.switchedFrom as number }));
}

/** This person has seen the list. Each person has their own line, so one look never clears another's. */
export function acknowledgeSwitched(viewer: Viewer, at: Date): void {
  if (!isSelfScoped(viewer)) setSetting(seenKey(viewer.id), nowIso(at));
}
