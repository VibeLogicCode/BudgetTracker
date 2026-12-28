import { afterEach, describe, expect, it } from 'vitest';
import { household, type Household } from '../../helpers/ledger';
import { applyCanadianPackUpdate } from '@/lib/canadian-pack';
import { archiveCategory } from '@/lib/categories';
import { deleteRenameRule, deleteRules, setRuleDisabled, upsertRenameRule } from '@/lib/categorize/engine';
import { setNextTime, storeMemory } from '@/lib/categorize/next-time';
import { setRuleDisabledFlag, type MatchType } from '@/lib/categorize/rules';
import { importRulesPack, PACK_VERSION, parseRulesPack, RULES_PACK_FORMAT } from '@/lib/packs';
import { editRows } from '@/lib/row-edits';

let h: Household;
afterEach(() => h.t.cleanup());

const AT = new Date('2026-03-10T14:00:00.000Z');
const LATER = new Date('2026-03-11T14:00:00.000Z');

function start() {
  h = household();
  const rename = (pattern: string, renameTo: string, matchType: MatchType = 'exact') => {
    const done = upsertRenameRule({ pattern, matchType, renameTo, userId: h.alex.id, actorRole: 'admin', at: AT });
    if (!done.ok) throw new Error('fixture');
    return done.ruleId;
  };
  const asks = (text: string, viewer = h.alex, at = AT) => setNextTime({ viewer, normalizedMerchant: text, nextTime: { mode: 'ask' }, at });
  const files = (text: string, category: string, viewer = h.alex, at = AT) =>
    setNextTime({ viewer, normalizedMerchant: text, nextTime: { mode: 'file', categoryId: h.category(category) }, at });
  const nextTime = (text: string) => storeMemory([text]).get(text)?.nextTime;
  const arrives = (text: string) => h.row(h.importRows([text])[0] as number);
  const patterns = () => h.memories().map((rule) => `${rule.pattern}: ${rule.kind}`);
  return { ...h, rename, asks, files, nextTime, arrives, patterns, filed: (category: string) => ({ mode: 'file', categoryId: h.category(category) }) };
}

describe('what a store does next time follows its name', () => {
  it('a store renamed again still asks, also where a pack has an answer', () => {
    const { rule, rename, asks, importRows, arrives, patterns, category } = start();
    rule('CAFE', 'contains', 'category', { categoryId: category('Restaurants'), pack: true });
    importRows(['CAFE 12']);
    rename('CAFE 12', 'Cafe');
    asks('CAFE 12');
    rename('CAFE 12', 'Corner Cafe');
    expect(patterns()).toEqual(['CORNER CAFE: always_ask']);
    expect(arrives('CAFE 12')).toMatchObject({ categoryId: null, source: 'none' });
  });

  it('a store renamed again still files where a person said', () => {
    const { rename, files, importRows, arrives, memories, alex, category } = start();
    importRows(['CAFE 12']);
    rename('CAFE 12', 'Cafe');
    files('CAFE 12', 'Restaurants');
    rename('CAFE 12', 'Corner Cafe');
    expect(memories()).toEqual([
      { pattern: 'CORNER CAFE', kind: 'category', categoryId: category('Restaurants'), by: alex.id, corrections: 0, switchedFrom: null },
    ]);
    expect(arrives('CAFE 12')).toMatchObject({ categoryId: category('Restaurants'), source: 'rule', newStore: 0 });
  });

  it('moves with a rename that covers more than the store, for every spelling', () => {
    const { rename, asks, add, nextTime, patterns } = start();
    add('NILE.CA*AB1CD2EF3');
    asks('NILE.CA*AB1CD2EF3');
    expect(patterns()).toEqual(['NILE.CA: always_ask']);
    rename('NILE', 'Nile', 'contains');
    expect(patterns()).toEqual(['NILE: always_ask']);
    expect(nextTime('NILE MARKETPLACE')).toEqual({ mode: 'ask' });
  });

  it('moves with no purchase to go by', () => {
    const { rename, asks, files, patterns } = start();
    asks('NILE.CA');
    rename('CAFE 12', 'Cafe');
    files('CAFE 12', 'Restaurants');
    rename('NILE', 'Nile', 'contains');
    rename('CAFE 12', 'Corner Cafe');
    expect(patterns()).toEqual(['CORNER CAFE: category', 'NILE: always_ask']);
  });

  it.each(['removed', 'switched off', 'removed with others'] as const)('goes back to what the bank wrote when the rename is %s', (how) => {
    const { rename, asks, importRows, patterns } = start();
    importRows(['CAFE 12', 'CAFE 12*AB1CD2EF3']);
    const id = rename('CAFE 12', 'Cafe', 'contains');
    asks('CAFE 12');
    if (how === 'removed') deleteRenameRule({ pattern: 'CAFE 12', matchType: 'contains' });
    else if (how === 'switched off') setRuleDisabled({ ruleId: id, disabled: true, at: AT });
    else deleteRules([id]);
    expect(patterns()).toEqual(['CAFE 12: always_ask']);
    if (how === 'switched off') {
      setRuleDisabled({ ruleId: id, disabled: false, at: AT });
      expect(patterns()).toEqual(['CAFE: always_ask']);
    }
  });

  it('a spelling that gets a name of its own takes a copy along, and the store keeps its own', () => {
    const { rename, files, importRows, nextTime, filed, patterns } = start();
    importRows(['AMZN MKTP CA', 'AMAZON.CA']);
    rename('AMZN MKTP', 'Amazon', 'contains');
    rename('AMAZON.CA', 'Amazon');
    files('AMAZON.CA', 'Shopping');
    rename('AMAZON.CA', 'Amazon Fresh');
    expect(patterns()).toEqual(['AMAZON: category', 'AMAZON FRESH: category']);
    expect(nextTime('AMZN MKTP CA')).toEqual(filed('Shopping'));
    // One store again: one rule.
    rename('AMAZON.CA', 'Amazon');
    expect(patterns()).toEqual(['AMAZON: category']);
  });

  it('an amount window and a count move along', () => {
    const { rule, rename, importRows, add, memories, counts, alex, category } = start();
    const broad = rule('BIRCH', 'contains', 'category', { categoryId: category('Shopping') });
    importRows(['BIRCH 7', 'MAPLE INSURANCE 3']);
    rule('MAPLE INSURANCE 3', 'exact', 'category', { categoryId: category('Gifts'), min: 12_000, max: 15_000 });
    const id = add('BIRCH 7', -900, { categoryId: category('Shopping'), source: 'rule' });
    editRows({ viewer: alex, rowIds: [id], edit: { categoryId: category('Gifts') }, at: AT });
    rename('BIRCH 7', 'Birch');
    rename('MAPLE INSURANCE 3', 'Maple');
    expect(counts()).toEqual([{ ruleId: broad, store: 'BIRCH', categoryId: category('Shopping'), corrections: 1 }]);
    expect(memories()).toEqual([expect.objectContaining({ pattern: 'MAPLE', categoryId: category('Gifts') })]);
  });

  it("leaves a rule on one spelling, and other stores' rules, where they are", () => {
    const { rule, rename, importRows, rules, category } = start();
    importRows(['AMZN MKTP CA', 'AMAZON.CA', 'CORNER BISTRO']);
    rename('AMZN MKTP', 'Amazon', 'contains');
    rename('AMAZON.CA', 'Amazon');
    const kept = [rule('AMAZON.CA', 'exact', 'category', { categoryId: category('Gifts') }), rule('CORNER BISTRO', 'exact', 'category', { categoryId: category('Restaurants') })];
    const before = rules().filter((one) => kept.includes(one.id as number));
    rename('AMAZON.CA', 'Amazon Fresh');
    expect(rules().filter((one) => kept.includes(one.id as number))).toEqual(before);
  });
});

describe('two stores that become one', () => {
  /** CAFE 12 and BISTRO 9, each with its own answer, then the same name for both. */
  const joined = (s: ReturnType<typeof start>) => {
    s.rename('CAFE 12', 'Corner Cafe');
    s.rename('BISTRO 9', 'Corner Cafe');
    return s.memories();
  };

  it("keep the newer of two people's decisions, whichever store it was about", () => {
    const s = start();
    s.importRows(['CAFE 12', 'BISTRO 9']);
    s.asks('CAFE 12', s.alex, AT);
    s.files('BISTRO 9', 'Restaurants', s.sam, LATER);
    expect(joined(s)).toEqual([expect.objectContaining({ pattern: 'CORNER CAFE', kind: 'category', by: s.sam.id })]);
  });

  it('keep the newer one also when the store with that name already had it', () => {
    const s = start();
    s.importRows(['CAFE 12', 'BISTRO 9']);
    s.asks('CAFE 12', s.alex, LATER);
    s.files('BISTRO 9', 'Restaurants', s.sam, AT);
    expect(joined(s)).toEqual([expect.objectContaining({ pattern: 'CORNER CAFE', kind: 'always_ask', by: s.alex.id })]);
  });

  it('a decision changed later is the newer one, however old the rule is', () => {
    const s = start();
    s.importRows(['CAFE 12', 'BISTRO 9']);
    s.files('CAFE 12', 'Restaurants', s.alex, new Date('2026-03-08T14:00:00.000Z'));
    s.asks('BISTRO 9', s.sam, AT);
    s.files('CAFE 12', 'Gifts', s.alex, LATER);
    expect(joined(s)).toEqual([expect.objectContaining({ kind: 'category', categoryId: s.category('Gifts') })]);
  });

  it('ask when only one of the two was ever decided and it asks, and when nobody decided either', () => {
    const s = start();
    s.importRows(['CAFE 12', 'BISTRO 9']);
    s.rule('CAFE 12', 'exact', 'always_ask', { by: null });
    s.rule('BISTRO 9', 'exact', 'category', { categoryId: s.category('Restaurants'), by: null, at: LATER });
    expect(joined(s)).toEqual([expect.objectContaining({ pattern: 'CORNER CAFE', kind: 'always_ask' })]);
  });

  it("follow a person over the app's own switch and over a rule that is off or cannot file", () => {
    const s = start();
    s.importRows(['CAFE 12', 'BISTRO 9']);
    s.files('CAFE 12', 'Restaurants', s.alex, AT);
    s.asks('BISTRO 9', s.sam, LATER);
    s.t.sqlite.prepare("update merchant_rules set switched_from = ? where pattern = 'BISTRO 9'").run(s.category('Gifts'));
    expect(joined(s)).toEqual([expect.objectContaining({ kind: 'category', by: s.alex.id })]);

    s.importRows(['DELI 4', 'DINER 5', 'KIOSK 6']);
    s.files('DELI 4', 'Coffee', s.alex, AT);
    s.files('DINER 5', 'Gifts', s.sam, LATER);
    s.asks('KIOSK 6', s.sam, LATER);
    const off = s.rules().find((one) => one.pattern === 'KIOSK 6')?.id as number;
    setRuleDisabledFlag(off, true, LATER);
    archiveCategory(s.category('Gifts'), true);
    for (const text of ['DELI 4', 'DINER 5', 'KIOSK 6']) s.rename(text, 'Deli');
    expect(s.memories().filter((one) => one.pattern === 'DELI')).toEqual([expect.objectContaining({ kind: 'category', categoryId: s.category('Coffee') })]);
    expect(s.memories()).toHaveLength(2);
  });
});

describe('renames a pack writes', () => {
  const pack = (rules: Record<string, unknown>[]) => parseRulesPack({ format: RULES_PACK_FORMAT, version: PACK_VERSION, categories: [], rules });
  const named = (pattern: string, renameTo: string) => ({ pattern, match_type: 'contains', rule_kind: 'rename', category: null, rename_to: renameTo });

  it('carry the memory along, and never move a rule that came in the same pack', () => {
    const { importRows, asks, patterns, nextTime } = start();
    importRows(['CAFE 12', 'NILE.CA']);
    asks('CAFE 12');
    const own = { pattern: 'NILE.CA', match_type: 'exact', rule_kind: 'category', category: 'Shopping', rename_to: null };
    importRulesPack(pack([named('CAFE', 'Cafe'), named('NILE', 'Nile'), own]));
    expect(patterns()).toEqual(['CAFE: always_ask', 'NILE.CA: category']);
    expect(nextTime('CAFE 99')).toEqual({ mode: 'ask' });
  });

  it('carry it along when the preset pack is updated', () => {
    const { rule, importRows, asks, patterns } = start();
    importRows(['CAFE 12']);
    rule('CAFE', 'contains', 'rename', { renameTo: 'Cafe', pack: true });
    asks('CAFE 12');
    applyCanadianPackUpdate({ deleteRemoved: true, at: AT, pack: pack([named('CAFE', 'Corner Cafe')]), toVersion: 9 });
    expect(patterns()).toEqual(['CORNER CAFE: always_ask']);
  });
});
