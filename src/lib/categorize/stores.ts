import type { CategorizeContext } from './engine';
import { isMixedPurchase, isMixedStore } from './mixed-stores';
import { isBounded, amountWithinBounds, boundsWidth } from './amount-bounds';
import {
  deleteRule,
  exactRuleOwner,
  isHouseholdRule,
  isRecurringMarkKind,
  matchRule,
  patternMatches,
  recurringMarkFor,
  ruleCategoryArchived,
  ruleOutcomeMissing,
  setRuleDisabledFlag,
  upsertRuleFromCorrection,
  type MerchantRuleRecord,
  type RecurringMark,
} from './rules';
import { dropStoreCounts } from './store-counts';

/**
 * Which bank spellings are one store.
 *
 * A store's key is what its rename shows (every spelling renamed to Amazon is AMAZON), else the
 * bank's own text without the order code a bank prints after a star. What a store does next time is
 * one exact rule on that key (next-time.ts), so the key is always upper case and trimmed, the way
 * the rules table stores a pattern.
 */

/** Processors whose star is followed by the real store's name: SQ *, TST*, PP*. Never cut there. */
const SHORTEST_STORE_BEFORE_STAR = 4;

/** Letters and digits that keep changing places (AB1CD2EF3), or digits alone. BISTRO54 is a name. */
function looksLikeCode(token: string): boolean {
  if (/^\d+$/.test(token)) return true;
  const bare = token.replace(/[^0-9A-Z]/g, '');
  const digits = bare.replace(/\D/g, '').length;
  if (digits < 2) return false;
  let switches = 0;
  for (let at = 1; at < bare.length; at += 1) {
    if (/\d/.test(bare[at] as string) !== /\d/.test(bare[at - 1] as string)) switches += 1;
  }
  return switches >= 2;
}

function withoutCode(text: string): string {
  const cut = text.replace(/\s*(\*+)\s*([^\s*]+)/g, (whole, stars: string, token: string, offset: number) => {
    const before = text.slice(0, offset).trim();
    // Two or more stars mask a reference (E-TRANSFER ***AB1), whatever its letters.
    if (stars.length > 1) return before.length > 0 ? '' : whole;
    if (before.length < SHORTEST_STORE_BEFORE_STAR || /(^| )PAYPAL$/.test(before)) return whole;
    return looksLikeCode(token) ? '' : whole;
  });
  const trimmed = cut.replace(/[\s*]+$/, '').replace(/\s+/g, ' ').trim();
  return trimmed.length > 0 ? trimmed : text.trim();
}

interface Names {
  key: string;
  name: string;
}

const cache = new WeakMap<readonly MerchantRuleRecord[], Map<string, Names>>();

function namesFor(normalizedMerchant: string, ctx: CategorizeContext): Names {
  let known = cache.get(ctx.rules);
  if (known === undefined) {
    known = new Map();
    cache.set(ctx.rules, known);
  }
  let names = known.get(normalizedMerchant);
  if (names === undefined) {
    const rename = matchRule(normalizedMerchant, 'rename', ctx.rules)?.renameTo?.trim() ?? '';
    const name = rename.length > 0 ? rename : withoutCode(normalizedMerchant);
    names = { key: name.toUpperCase(), name };
    known.set(normalizedMerchant, names);
  }
  return names;
}

/** The store a bank text belongs to. An empty text has the key '', which never stands for a store. */
export function storeKey(normalizedMerchant: string, ctx: CategorizeContext): string {
  return namesFor(normalizedMerchant, ctx).key;
}

/** The store's name as people read it: the rename, else the bank's text without its order code. */
export function storeName(normalizedMerchant: string, ctx: CategorizeContext): string {
  return namesFor(normalizedMerchant, ctx).name;
}

/**
 * An exact category or Always ask rule a person's decision stands behind. A rule a preset pack
 * wrote is not one: nobody in the house has looked at that store yet.
 */
export function isStoreRule(rule: Pick<MerchantRuleRecord, 'matchType' | 'ruleKind' | 'packSource'>): boolean {
  return rule.matchType === 'exact' && (rule.ruleKind === 'category' || rule.ruleKind === 'always_ask') && rule.packSource === null;
}

/** On, with an outcome that can still be filed under. */
export function canFire(rule: MerchantRuleRecord): boolean {
  return rule.disabledAt === null && !ruleOutcomeMissing(rule) && !ruleCategoryArchived(rule);
}

interface StoreRules {
  /** Rules that can fire, by their exact text. */
  byPattern: Map<string, MerchantRuleRecord[]>;
  /** Rules that are on but file under an archived category, by their exact text. */
  archived: Map<string, MerchantRuleRecord[]>;
  /** Every store rule, on or off, by the store its text belongs to. */
  byKey: Map<string, MerchantRuleRecord[]>;
  /** The household's own category rules that cover more than one text. */
  broad: MerchantRuleRecord[];
  /** The bill marks that are on, and of those the ones on one exact text. */
  marks: MerchantRuleRecord[];
  exactMarks: MerchantRuleRecord[];
  /** The exact texts whose bill mark is switched off. */
  offMarks: Set<string>;
}

const ruleCache = new WeakMap<readonly MerchantRuleRecord[], StoreRules>();

function storeRulesIn(ctx: CategorizeContext): StoreRules {
  let found = ruleCache.get(ctx.rules);
  if (found === undefined) {
    found = { byPattern: new Map(), archived: new Map(), byKey: new Map(), broad: [], marks: [], exactMarks: [], offMarks: new Set() };
    const put = (map: Map<string, MerchantRuleRecord[]>, key: string, rule: MerchantRuleRecord) => {
      const list = map.get(key);
      if (list === undefined) map.set(key, [rule]);
      else list.push(rule);
    };
    for (const rule of ctx.rules) {
      if (isRecurringMarkKind(rule.ruleKind)) {
        if (rule.disabledAt === null) found.marks.push(rule);
        if (rule.matchType === 'exact' && rule.disabledAt === null) found.exactMarks.push(rule);
        else if (rule.matchType === 'exact') found.offMarks.add(rule.pattern);
      }
      if (rule.ruleKind === 'category' && rule.matchType !== 'exact' && isHouseholdRule(rule) && canFire(rule)) found.broad.push(rule);
      if (!isStoreRule(rule)) continue;
      if (canFire(rule)) put(found.byPattern, rule.pattern, rule);
      else if (rule.disabledAt === null && ruleCategoryArchived(rule)) put(found.archived, rule.pattern, rule);
      const key = storeKey(rule.pattern, ctx);
      put(found.byKey, key, rule);
      // A rename can point at a text that is itself renamed; the rule still speaks for its own text.
      if (rule.pattern !== key) put(found.byKey, rule.pattern, rule);
    }
    ruleCache.set(ctx.rules, found);
  }
  return found;
}

/** Every exact category and Always ask rule on any spelling of this store, bounded and off included. */
export function rulesOfStore(key: string, ctx: CategorizeContext): MerchantRuleRecord[] {
  return key === '' ? [] : (storeRulesIn(ctx).byKey.get(key) ?? []);
}

/** Has a person settled this store, on any of its spellings? */
export function storeIsSettled(key: string, ctx: CategorizeContext): boolean {
  return rulesOfStore(key, ctx).some(canFire);
}

/**
 * The person's own rule that decides this purchase, or null. Asked of the bank's exact text and of
 * the store, in this order: asking (on either), an amount window that holds this amount (the
 * tightest one), the rule on the exact text, the rule on the store. A rule on another spelling of
 * the store never decides: it was written about that text.
 *
 * A window on a broader rule is an exception to the store's own rule too: the person who wrote
 * "between 125 and 155" described one charge, and it has always come before the plain rule.
 */
export function storeRuleFor(
  normalizedMerchant: string,
  amountCents: number | null,
  ctx: CategorizeContext,
): MerchantRuleRecord | null {
  if (normalizedMerchant === '') return null;
  const { byPattern, broad } = storeRulesIn(ctx);
  const key = storeKey(normalizedMerchant, ctx);
  const own = byPattern.get(normalizedMerchant) ?? [];
  const rules = key === normalizedMerchant ? own : [...own, ...(byPattern.get(key) ?? [])];
  if (rules.length === 0) return null;
  const asks = rules.find((rule) => rule.ruleKind === 'always_ask' && !isBounded(rule));
  if (asks !== undefined) return asks;
  const plain = rules.find((rule) => rule.ruleKind === 'category' && !isBounded(rule)) ?? null;
  if (amountCents === null) return plain;
  const holds = (rule: MerchantRuleRecord) => amountWithinBounds(amountCents, rule.amountMinCents, rule.amountMaxCents);
  const tightest = (list: readonly MerchantRuleRecord[], start: MerchantRuleRecord | null) =>
    list.reduce((best, rule) => (best === null || boundsWidth(rule) < boundsWidth(best) ? rule : best), start);
  const exact = tightest(rules.filter((rule) => rule.ruleKind === 'category' && isBounded(rule) && holds(rule)), null);
  if (exact === null && plain === null) return null;
  return (
    tightest(
      broad.filter((rule) => isBounded(rule) && holds(rule) && patternMatches(rule.pattern, rule.matchType, normalizedMerchant)),
      exact,
    ) ?? plain
  );
}

/**
 * Does this purchase wait because the store's own rule files under an archived category? Somebody
 * settled the store, so no broader rule, pack or guess answers for it until a person picks again.
 */
export function storeWaits(normalizedMerchant: string, amountCents: number | null, ctx: CategorizeContext): boolean {
  if (normalizedMerchant === '' || storeRuleFor(normalizedMerchant, amountCents, ctx) !== null) return false;
  const { archived } = storeRulesIn(ctx);
  return [normalizedMerchant, storeKey(normalizedMerchant, ctx)].some((text) =>
    (archived.get(text) ?? []).some(
      (rule) => !isBounded(rule) || (amountCents !== null && amountWithinBounds(amountCents, rule.amountMinCents, rule.amountMaxCents)),
    ),
  );
}

/** The Always ask rule that decides this purchase: the store's own, or one that covers more than one text. */
export function askRuleFor(normalizedMerchant: string, amountCents: number | null, ctx: CategorizeContext): MerchantRuleRecord | null {
  const own = storeRuleFor(normalizedMerchant, amountCents, ctx);
  if (own !== null) return own.ruleKind === 'always_ask' ? own : null;
  return matchRule(normalizedMerchant, 'always_ask', ctx.rules);
}

/**
 * The category rule of the household's that files this purchase, or null: the store's own, else a
 * broader one somebody wrote, unless the purchase is set to ask. A pack's rule is never the answer.
 */
export function householdRuleFor(normalizedMerchant: string, amountCents: number | null, ctx: CategorizeContext): MerchantRuleRecord | null {
  if (askRuleFor(normalizedMerchant, amountCents, ctx) !== null) return null;
  const own = storeRuleFor(normalizedMerchant, amountCents, ctx);
  if (own !== null) return own;
  const { broad } = storeRulesIn(ctx);
  // An amount window is an exception to the store's own rule, also to one that cannot file now.
  const rules = storeWaits(normalizedMerchant, amountCents, ctx) ? broad.filter(isBounded) : broad;
  return matchRule(normalizedMerchant, 'category', rules, amountCents);
}

/**
 * Does this purchase ask, with no category and no guess? The household's rules answer first (the
 * store's own, an Always ask over more than one text, a broader category rule), then the list of
 * mixed stores. A pack's rule comes after that list, so it never keeps a mixed store from asking.
 */
export function purchaseAsks(normalizedMerchant: string, amountCents: number | null, ctx: CategorizeContext): boolean {
  if (askRuleFor(normalizedMerchant, amountCents, ctx) !== null) return true;
  if (householdRuleFor(normalizedMerchant, amountCents, ctx) !== null) return false;
  return isMixedPurchase(normalizedMerchant, storeKey(normalizedMerchant, ctx));
}

/** The bill mark written on this one text, whatever the rest of its store is. */
export function ownBillMark(text: string, ctx: CategorizeContext): RecurringMark | null {
  return recurringMarkFor(text, storeRulesIn(ctx).exactMarks);
}

/**
 * Is this store a bill? The answer given for this exact text, then the one for its store (every
 * spelling at once), then a mark over more than one text. Null while nobody has said. A text whose
 * own mark is switched off does not take its store's answer: nobody has said anything about that one.
 */
export function billMarkFor(text: string, ctx: CategorizeContext): RecurringMark | null {
  if (text === '') return null;
  const { marks, offMarks } = storeRulesIn(ctx);
  return ownBillMark(text, ctx) ?? (offMarks.has(text) ? null : ownBillMark(storeKey(text, ctx), ctx)) ?? recurringMarkFor(text, marks);
}

/** The texts with a bill mark of their own, on or off, that belong to this store. */
export function markedTextsOf(key: string, ctx: CategorizeContext): string[] {
  const { exactMarks, offMarks } = storeRulesIn(ctx);
  return [...new Set([...exactMarks.map((rule) => rule.pattern), ...offMarks])].filter((text) => storeKey(text, ctx) === key);
}

/** The name of a store known by its key: the rename that gives this key, else the key's own name. */
export function storeNameOfKey(key: string, ctx: CategorizeContext): string {
  const rename = ctx.rules.find(
    (rule) => rule.ruleKind === 'rename' && rule.disabledAt === null && rule.renameTo !== null && rule.renameTo.trim().toUpperCase() === key,
  );
  return rename?.renameTo?.trim() ?? storeName(key, ctx);
}

/** What a store does next time, as it is written: one exact rule on the store's key. */
export type StoreDecision = { kind: 'category'; categoryId: number } | { kind: 'always_ask' };

export type StoreRuleWrite =
  | { ok: true; ruleId: number; changed: boolean; enabledAgain: boolean }
  | { ok: false; reason: 'owned_by_another'; ownerName: string };

/** A text with an order code is one purchase's own: a rule on it will never meet another. */
function isOneOff(pattern: string): boolean {
  return withoutCode(pattern) !== pattern;
}

/**
 * Writes what a store does next time, for every spelling at once: one exact rule on the store's
 * key, and the store's other exact category and Always ask rules removed. Amount windows stay, as
 * the exceptions they are.
 *
 * A member may not decide over another person: refused, with nothing written, when a rule that
 * decides this store or one of `texts` is somebody else's, or when "ask" would silence somebody
 * else's category rule. Somebody else's rule on another spelling, or on a text that was one
 * purchase only, is left where it is. A pack's rule is nobody's, so anyone may write over it.
 */
export function writeStoreRule(
  input: {
    key: string;
    /** The bank texts of the purchases this is decided from. */
    texts: readonly string[];
    decision: StoreDecision;
    userId: number;
    actorRole: 'admin' | 'member';
    /** Turn the store's own rule back on when it was switched off. */
    enableDisabled: boolean;
    at: Date;
  },
  ctx: CategorizeContext,
): StoreRuleWrite {
  const { key, decision } = input;
  if (key === '') throw new Error('A purchase with no text belongs to no store.');
  const rules = rulesOfStore(key, ctx).filter((rule) => !isBounded(rule));
  const mayTouch = (rule: MerchantRuleRecord) =>
    input.actorRole === 'admin' || rule.createdBy === null || rule.createdBy === input.userId;
  const decidesHere = (rule: MerchantRuleRecord) =>
    rule.pattern === key ||
    (!isOneOff(rule.pattern) && (input.texts.includes(rule.pattern) || (decision.kind === 'always_ask' && rule.ruleKind === 'category')));
  const blocking = rules.find((rule) => !mayTouch(rule) && decidesHere(rule));
  if (blocking !== undefined) {
    const owner = exactRuleOwner(blocking.pattern, blocking.ruleKind);
    return { ok: false, reason: 'owned_by_another', ownerName: owner?.ownerName ?? 'Another member' };
  }

  const current = rules.find((rule) => rule.pattern === key && rule.ruleKind === decision.kind);
  const others = rules.filter((rule) => rule !== current && mayTouch(rule));
  const off = current !== undefined && current.disabledAt !== null;
  const says = current !== undefined && (decision.kind === 'always_ask' || current.categoryId === decision.categoryId);
  if (current !== undefined && says && others.length === 0 && !(off && input.enableDisabled)) {
    return { ok: true, ruleId: current.id, changed: false, enabledAgain: false };
  }

  for (const rule of others) deleteRule(rule.id);
  dropStoreCounts(key);
  const written = upsertRuleFromCorrection({
    pattern: key,
    matchType: 'exact',
    ruleKind: decision.kind,
    categoryId: decision.kind === 'category' ? decision.categoryId : null,
    createdBy: input.userId,
    actorRole: input.actorRole,
    at: input.at,
  });
  // Settled above for every rule on the key; kept so a refusal here can never pass as a write.
  if (!written.ok) throw new Error(`The rule on ${key} changed hands while it was being written.`);
  if (off && input.enableDisabled) setRuleDisabledFlag(written.ruleId, false, input.at);
  return { ok: true, ruleId: written.ruleId, changed: true, enabledAgain: off && input.enableDisabled };
}

export { isMixedPurchase, isMixedStore };
