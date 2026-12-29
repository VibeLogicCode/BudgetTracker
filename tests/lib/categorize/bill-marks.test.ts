import { afterEach, describe, expect, it } from 'vitest';
import { household, type Household } from '../../helpers/ledger';
import { SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { billsOverview } from '@/lib/bills-list';
import { setBillMark } from '@/lib/categorize/bill-marks';
import { buildContext, upsertRenameRule } from '@/lib/categorize/engine';
import { setNextTime } from '@/lib/categorize/next-time';
import { billMarkFor } from '@/lib/categorize/stores';
import { captureBefore, recentChanges, recordChange, undoChange, UNDO_STALE_ERROR } from '@/lib/changes';
import { editRows } from '@/lib/row-edits';

let h: Household;
afterEach(() => h.t.cleanup());

const AT = new Date('2026-03-10T14:00:00.000Z');
const SOON = new Date('2026-03-10T14:05:00.000Z');
const TODAY = '2026-03-10';
// One streaming service, a new code after the star each time.
const [FIRST, SECOND, NEXT] = ['STREAMBOX *AB1CD2EF3', 'STREAMBOX *GH4JK5LM6', 'STREAMBOX *NP7QR8ST9'];

const say = (text: string, mark: 'recurring' | 'not_recurring', over: { viewer?: Viewer; alone?: boolean; at?: Date } = {}) =>
  setBillMark({ viewer: h.alex, text, mark, label: `${text}: a bill`, at: AT, ...over });
const markOf = (text: string) => billMarkFor(text, buildContext());
const marks = () => h.rules().filter((rule) => String(rule.rule_kind).endsWith('recurring')).map((rule) => `${rule.pattern}: ${rule.rule_kind}`);
const listed = () => {
  const { ask, everyMonth } = billsOverview({ today: TODAY, viewer: h.alex });
  return { ask: ask.map((row) => row.name), bills: everyMonth.map((row) => `${row.name}, ${row.cadence}`) };
};
const rename = (text: string, renameTo: string) => upsertRenameRule({ pattern: text, matchType: 'exact', renameTo, userId: h.alex.id, actorRole: 'admin', at: AT });

describe('whether a store is a bill', () => {
  it('is one answer for every spelling, now and later, and Undo leaves no answer', () => {
    h = household();
    const before = h.state();
    const said = say(FIRST, 'recurring');
    expect(marks()).toEqual(['STREAMBOX: recurring']);
    expect([FIRST, SECOND, NEXT, 'STREAMBOX', 'CORNER BISTRO'].map(markOf)).toEqual([...Array(4).fill('recurring'), null]);
    if (!said.ok || said.changeId === null) throw new Error('fixture');
    expect(undoChange({ viewer: h.alex, changeId: said.changeId, now: SOON })).toMatchObject({ ok: true });
    expect(h.state()).toEqual(before);
  });

  it('takes the place of an older answer about one spelling, and Undo brings that one back', () => {
    h = household();
    h.rule(FIRST, 'exact', 'not_recurring');
    const before = h.rules();
    expect([FIRST, SECOND].map(markOf)).toEqual(['not_recurring', null]);
    const said = say(SECOND, 'recurring');
    expect([FIRST, SECOND].map(markOf)).toEqual(['recurring', 'recurring']);
    if (!said.ok || said.changeId === null) throw new Error('fixture');
    undoChange({ viewer: h.alex, changeId: said.changeId, now: SOON });
    expect(h.rules()).toEqual(before);
  });

  it('can be said of one text alone, and nothing is written for the same answer twice', () => {
    h = household();
    say(FIRST, 'recurring');
    say(SECOND, 'not_recurring', { alone: true });
    expect([FIRST, SECOND, NEXT].map(markOf)).toEqual(['recurring', 'not_recurring', 'recurring']);
    expect(say(FIRST, 'recurring')).toMatchObject({ ok: true, changeId: expect.any(Number) });
    expect(say(FIRST, 'recurring')).toEqual({ ok: true, changeId: null });
  });

  it('is refused to a self-only member and over another member’s answer', () => {
    h = household();
    say(FIRST, 'not_recurring');
    const before = h.state();
    expect(say(FIRST, 'recurring', { viewer: h.riley })).toEqual({ ok: false, error: SELF_ONLY_ERROR });
    expect(say(SECOND, 'recurring', { viewer: h.sam })).toMatchObject({ ok: false, error: expect.stringContaining('Alex') });
    expect(say('  ', 'recurring')).toMatchObject({ ok: false });
    expect(h.state()).toEqual(before);
  });

  it('follows the store to a new name', () => {
    h = household();
    h.add(FIRST);
    say(FIRST, 'recurring');
    rename(FIRST, 'Film Club');
    expect(marks()).toEqual(['FILM CLUB: recurring']);
    expect(markOf(FIRST)).toBe('recurring');
  });
});

describe('beside the other answers about a store', () => {
  it('filing a purchase and calling the store a bill are taken back one without the other', () => {
    h = household();
    const id = h.add(FIRST);
    const filed = editRows({ viewer: h.alex, rowIds: [id], edit: { categoryId: h.category('Subscriptions') }, at: AT });
    say(FIRST, 'recurring');
    const asks = setNextTime({ viewer: h.alex, normalizedMerchant: FIRST, nextTime: { mode: 'ask' }, at: AT });
    if (!filed.ok || filed.changeId === null || !asks.ok) throw new Error('fixture');
    // The newest answer about next time stands on the filing; the mark on neither.
    expect(recentChanges({ viewer: h.alex, now: SOON }).map((change) => change.undoable)).toEqual([true, true, false]);
    expect(undoChange({ viewer: h.alex, changeId: filed.changeId, now: SOON, withLater: true })).toMatchObject({ ok: true });
    expect([h.row(id).categoryId, h.memories(), marks()]).toEqual([null, [], ['STREAMBOX: recurring']]);
  });
});

describe('after a rename', () => {
  it('the rename is not undone from under an answer about the renamed store, and both go together', () => {
    h = household();
    const id = h.add('STREAMBOX 77', -1899);
    const before = h.state();
    const captured = captureBefore({ rowIds: [id], merchants: ['STREAMBOX 77', 'Film Club'] });
    rename('STREAMBOX 77', 'Film Club');
    const changeId = recordChange({ userId: h.alex.id, kind: 'rename', label: 'STREAMBOX 77: named Film Club', before: captured, at: AT }) as number;
    say('STREAMBOX 77', 'recurring');
    expect(listed().bills).toEqual(['Film Club, once']);
    expect(undoChange({ viewer: h.alex, changeId, now: SOON })).toEqual({ ok: false, error: UNDO_STALE_ERROR });
    expect(recentChanges({ viewer: h.alex, now: SOON }).map((change) => change.undoable)).toEqual([true, false]);
    expect(listed().bills).toEqual(['Film Club, once']);
    expect(undoChange({ viewer: h.alex, changeId, now: SOON, withLater: true })).toMatchObject({ ok: true });
    expect(h.state()).toEqual(before);
  });
});

describe('under Bills', () => {
  it('a first charge is listed once', () => {
    h = household();
    h.add('STREAMBOX', -1899);
    expect(listed()).toEqual({ ask: [], bills: [] });
    say('STREAMBOX', 'recurring');
    expect(listed()).toEqual({ ask: [], bills: ['STREAMBOX, once'] });
  });

  it('a store that asks and is paid the same each month is listed once, before and after', () => {
    h = household();
    setNextTime({ viewer: h.alex, normalizedMerchant: 'STREAMBOX', nextTime: { mode: 'ask' }, at: AT });
    for (const date of ['2026-01-05', '2026-02-05', '2026-03-05']) h.add('STREAMBOX', -1899, { date });
    expect(listed().bills).toEqual(['STREAMBOX, monthly']);
    say('STREAMBOX', 'recurring');
    expect(listed().bills).toEqual(['STREAMBOX, monthly']);
    say('STREAMBOX', 'not_recurring');
    expect(listed()).toEqual({ ask: [], bills: [] });
  });

  it('a new spelling every month is one bill, with its rhythm', () => {
    h = household();
    [FIRST, SECOND, NEXT].forEach((text, index) => h.add(text, -1899, { date: `2026-0${index + 1}-05` }));
    say(SECOND, 'recurring');
    expect(listed().bills).toEqual(['STREAMBOX, monthly']);
    say(NEXT, 'not_recurring');
    expect(listed()).toEqual({ ask: [], bills: [] });
  });

  it('two bills at one store stay two, and a one-off purchase there is not a third', () => {
    h = household();
    for (const text of ['NORTH PHONE', 'NORTH INTERNET', 'NORTH KIOSK']) rename(text, 'North');
    for (const month of ['01', '02', '03']) {
      h.add('NORTH PHONE', -4500, { date: `2026-${month}-02` });
      h.add('NORTH INTERNET', -8000, { date: `2026-${month}-08` });
    }
    h.add('NORTH KIOSK', -300, { date: '2026-02-20' });
    say('NORTH PHONE', 'recurring');
    expect(listed().bills).toEqual(['North, monthly', 'North, monthly']);
    say('NORTH PHONE', 'not_recurring', { alone: true });
    expect(listed().bills).toEqual(['North, monthly']);
  });

  describe('two bills at one store, one of them under the bare name', () => {
    const start = (internet = [8000, 8000, 8000]) => {
      h = household();
      rename('NORTH INTERNET', 'North');
      internet.forEach((cents, index) => {
        h.add('NORTH', -4500, { date: `2026-0${index + 1}-02` });
        h.add('NORTH INTERNET', -cents, { date: `2026-0${index + 1}-08` });
      });
    };

    it('an answer about the bare name leaves the other bill as it was, answered or not', () => {
      for (const known of ['recurring', null] as const) {
        for (const mark of ['not_recurring', 'recurring'] as const) {
          start();
          if (known !== null) say('NORTH', known);
          const before = h.rules();
          const said = say('NORTH', mark, { alone: true, at: SOON });
          expect([markOf('NORTH'), markOf('NORTH INTERNET')]).toEqual([mark, known]);
          expect(listed().bills).toEqual(mark === 'recurring' ? ['North, monthly', 'NORTH, monthly'] : ['North, monthly']);
          if (!said.ok) throw new Error('fixture');
          if (said.changeId !== null) undoChange({ viewer: h.alex, changeId: said.changeId, now: SOON });
          expect(h.rules()).toEqual(before);
          h.t.cleanup();
        }
      }
      start();
    });

    it('the other one is still a question when it was one, and one answer for the store takes both', () => {
      start([7700, 9100, 8300]);
      expect(listed()).toEqual({ ask: ['North'], bills: ['NORTH, monthly'] });
      say('NORTH', 'recurring', { alone: true });
      expect(listed()).toEqual({ ask: ['North'], bills: ['NORTH, monthly'] });
      say('NORTH', 'not_recurring', { alone: true });
      expect(listed()).toEqual({ ask: ['North'], bills: [] });
      say('NORTH', 'not_recurring');
      expect(listed()).toEqual({ ask: [], bills: [] });
    });

    it('anybody may answer about the other one, though somebody else answered about the first', () => {
      start([7700, 9100, 8300]);
      say('NORTH', 'not_recurring', { alone: true });
      expect(say('NORTH INTERNET', 'not_recurring', { viewer: h.sam, alone: true })).toMatchObject({ ok: true });
      expect(listed()).toEqual({ ask: [], bills: [] });
    });
  });
});
