import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { household, type Household } from '../../helpers/ledger';
import { applyCanadianPackUpdate, removeCanadianPack } from '@/lib/canadian-pack';
import { clearCategory, deleteRenameRule, deleteRules, setTransferFlag, upsertRenameRule } from '@/lib/categorize/engine';
import { setNextTime } from '@/lib/categorize/next-time';
import { deleteExactRule, deleteRule } from '@/lib/categorize/rules';
import { captureBefore, recordChange, undoChange } from '@/lib/changes';
import { PACK_VERSION, parseRulesPack, RULES_PACK_FORMAT } from '@/lib/packs';
import { pickForRows } from '@/lib/pick-rows';
import { editRows } from '@/lib/row-edits';

/**
 * Migration 0016 folded duplicate rules into one and noted each in merchant_rule_merges, which
 * points at the rule that was kept. Deleting that rule has to work wherever a rule is deleted.
 */
let h: Household;
beforeEach(() => {
  h = household();
});
afterEach(() => h.t.cleanup());

const AT = new Date('2026-03-10T14:00:00.000Z');
const LATER = new Date('2026-03-10T14:05:00.000Z');

/** A rule that absorbed a duplicate spelled in small letters. */
function kept(...args: Parameters<Household['rule']>): number {
  const id = h.rule(...args);
  h.t.sqlite
    .prepare(
      `insert into merchant_rule_merges (kept_rule_id, dropped_pattern, dropped_match_type, dropped_rule_kind, dropped_hit_count, dropped_created_at, merged_at)
       values (?, ?, ?, ?, 2, '2025-12-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
    )
    .run(id, args[0].toLowerCase(), args[1], args[2]);
  return id;
}
const merges = () => h.t.sqlite.prepare('select kept_rule_id from merchant_rule_merges order by kept_rule_id').pluck().all();
const there = (id: number) => h.rules().some((rule) => rule.id === id);
const undone = (changeId: number | null) => expect(undoChange({ viewer: h.alex, changeId: changeId as number, now: LATER })).toMatchObject({ ok: true });

describe('a rule that absorbed a duplicate', () => {
  it('is deleted alone, by its text and with others, and takes only its own records along', () => {
    const files = { categoryId: h.category('Gas') };
    const other = kept('OTHER', 'exact', 'category', files);
    deleteRule(kept('SHELL', 'exact', 'category', files));
    kept('SHELL', 'exact', 'category', files);
    expect(deleteExactRule('SHELL', 'category')).toBe(1);
    expect(deleteRules([kept('SHELL', 'contains', 'category', files), kept('SHELL', 'contains', 'rename', { renameTo: 'Shell' })]).deleted).toBe(2);
    kept('ESSO', 'exact', 'rename', { renameTo: 'Esso' });
    expect(deleteRenameRule({ pattern: 'ESSO', matchType: 'exact' }).ruleId).not.toBeNull();
    expect(h.rules().map((rule) => rule.id)).toEqual([other]);
    expect(merges()).toEqual([other]);
  });

  it('gives way to Next time, for one store and for many, and Undo brings it back', () => {
    const id = kept('CORNER BISTRO', 'exact', 'category', { categoryId: h.category('Restaurants') });
    const row = h.add('CORNER BISTRO', -900, { categoryId: h.category('Restaurants'), source: 'rule' });
    const before = h.rules();
    const one = setNextTime({ viewer: h.alex, normalizedMerchant: 'CORNER BISTRO', nextTime: { mode: 'ask' }, at: AT });
    if (!one.ok) throw new Error(one.error);
    expect(there(id)).toBe(false);
    undone(one.changeId);
    expect(h.rules()).toEqual(before);

    const many = pickForRows({ viewer: h.alex, rowIds: [row], pick: { nextTime: 'ask' }, at: AT });
    if (!many.ok) throw new Error(many.error);
    undone(many.changeIds[0] ?? null);
    expect(h.rules()).toEqual(before);
  });

  it("gives way to the app's own switch, and Undo brings it back", () => {
    const id = kept('CORNER BISTRO', 'exact', 'category', { categoryId: h.category('Restaurants') });
    const [a, b] = [1, 2].map(() => h.add('CORNER BISTRO', -900, { categoryId: h.category('Restaurants'), source: 'rule' })) as [number, number];
    const move = (rowId: number) => {
      const done = editRows({ viewer: h.alex, rowIds: [rowId], edit: { categoryId: h.category('Gifts') }, at: AT });
      if (!done.ok) throw new Error(done.error);
      return done;
    };
    move(a);
    const before = h.rules();
    const second = move(b);
    expect(second.switched).toHaveLength(1);
    expect(there(id)).toBe(false);
    undone(second.changeId);
    expect(h.rules()).toEqual(before);
  });

  it('gives way when a rename makes two stores one, and Undo brings it back', () => {
    const id = kept('CAFE 12', 'exact', 'category', { categoryId: h.category('Coffee'), by: null });
    h.rule('BISTRO 9', 'exact', 'category', { categoryId: h.category('Restaurants') });
    h.add('CAFE 12');
    const before = h.rules();
    const seen = captureBefore({ rowIds: [], merchants: ['CAFE 12', 'BISTRO 9'] });
    expect(upsertRenameRule({ pattern: 'CAFE 12', matchType: 'exact', renameTo: 'Bistro 9', userId: h.alex.id, actorRole: 'admin', at: AT }).ok).toBe(true);
    expect(there(id)).toBe(false);
    undone(recordChange({ userId: h.alex.id, kind: 'rename', label: 'x', before: seen, at: AT }));
    expect(h.rules()).toEqual(before);
  });

  it('gives way to the other answer about transfers, and to a cleared category', () => {
    kept('MAPLE TRANSFER', 'exact', 'transfer');
    const row = h.add('MAPLE TRANSFER', -900, { isTransfer: true });
    setTransferFlag({ transactionId: row, isTransfer: false, userId: h.alex.id, actorRole: 'admin', learnRule: true, at: AT });
    kept('CORNER BISTRO', 'exact', 'category', { categoryId: h.category('Restaurants') });
    const filed = h.add('CORNER BISTRO', -900, { categoryId: h.category('Restaurants'), source: 'rule' });
    expect(clearCategory({ transactionId: filed, userId: h.alex.id, deleteRule: true, at: AT })).toBe(true);
    expect(merges()).toEqual([]);
  });

  it('goes when a pack update drops it, and when the pack is removed', () => {
    const pack = parseRulesPack({ format: RULES_PACK_FORMAT, version: PACK_VERSION, categories: [], rules: [] });
    kept('CEDAR', 'contains', 'rename', { renameTo: 'Cedar', pack: true });
    expect(applyCanadianPackUpdate({ deleteRemoved: true, at: AT, pack, toVersion: 9 }).removedDeleted).toBe(1);
    kept('CEDAR', 'contains', 'category', { categoryId: h.category('Gas'), pack: true });
    removeCanadianPack();
    expect([h.rules(), merges()]).toEqual([[], []]);
  });
});
