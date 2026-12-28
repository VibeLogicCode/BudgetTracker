import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertTestAccount } from '../helpers/db';
import { household, type Household } from '../helpers/ledger';
import { CROSS_ORIGIN_ERROR } from '@/lib/auth/csrf';
import type { SessionUser } from '@/lib/auth/session';
import { NOT_YOURS_ERROR, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { ALWAYS_ASK_NO_RULE, ARCHIVED_CATEGORY_NO_RULE } from '@/lib/categorize/engine';
import { AMOUNT_BOUND_ORDER_ERROR, ruleOwnedError } from '@/lib/categorize/rules';
import { archiveCategory } from '@/lib/categories';
import { undoChanges } from '@/lib/changes';
import { commitImport } from '@/lib/import/commit';
import { computeRowHashes } from '@/lib/import/dedup';

let currentUser: SessionUser;
let origin: string;
const revalidated: string[] = [];
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => currentUser }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin, host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: (path: string) => void revalidated.push(path) }));

import {
  createRulesFromRowAction,
  deleteTransactionAction,
  dismissPossibleDuplicateAction,
  keepPossibleDuplicateAction,
  manualEntryAction,
  previewRowRuleAction,
} from '@/app/(app)/transactions/actions';

const AT = new Date('2026-03-12T15:00:00.000Z');
let h: Household;

const as = (viewer: Viewer, name: string) => {
  currentUser = { ...viewer, name, username: name.toLowerCase() };
};

beforeEach(() => {
  vi.useFakeTimers({ now: AT, toFake: ['Date'] });
  h = household();
  as(h.alex, 'Alex');
  origin = 'http://nas.local:3000';
  revalidated.length = 0;
});
afterEach(() => {
  h.t.cleanup();
  vi.useRealTimers();
});

function form(fields: Record<string, string | number>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, String(value));
  return data;
}
const one = <T>(query: string, ...params: unknown[]) => h.t.sqlite.prepare(query).get(...params) as T;
const count = (table: string) => one<{ c: number }>(`select count(*) as c from ${table}`).c;

/** A one-row statement, as an import writes it. */
const statement = (rawDescription: string, amountCents: number, date = '2026-03-10') =>
  commitImport({
    accountId: h.account,
    profileId: null,
    filename: 'march.csv',
    importedBy: h.alex.id,
    rows: computeRowHashes(h.account, [{ rowIndex: 0, rawDate: date, date, rawDescription, amountCents, balanceCents: null, cells: [] }]),
    errors: [],
    origin: 'csv',
    at: AT,
  });

describe('typing one in', () => {
  const typed = (over: Record<string, string | number> = {}) =>
    manualEntryAction({}, form({ amount: '12.34', direction: 'spend', accountId: h.account, date: '2026-03-02', description: 'Coffee', ...over }));
  const last = (userId: number) => one<{ v: number | null }>('select last_account_id as v from users where id = ?', userId).v;

  it('adds it, says which one it is, and remembers the account for the next', async () => {
    expect(last(h.alex.id)).toBeNull();
    const done = await typed({ notes: '  for the office  ', categoryId: h.category('Coffee') });
    expect(done.error).toBeUndefined();
    expect(h.row(done.rowId as number)).toMatchObject({ categoryId: h.category('Coffee'), notes: 'for the office' });
    expect(last(h.alex.id)).toBe(h.account);
    expect(revalidated).toEqual(expect.arrayContaining(['/transactions', '/dashboard', '/budgets', '/reports', '/bills']));
  });

  it('money in is positive whatever sign was typed, and no note is none', async () => {
    const [out, into] = [await typed({ amount: '-12.34' }), await typed({ amount: '+12.34', direction: 'income' })];
    const amount = (id: number | undefined) => one<{ c: number; notes: string | null }>('select amount_cents as c, notes from transactions where id = ?', id);
    expect([amount(out.rowId), amount(into.rowId)]).toEqual([
      { c: -1234, notes: null },
      { c: 1234, notes: null },
    ]);
  });

  it('refuses in a sentence, writes nothing and keeps the account remembered before', async () => {
    const house = insertTestAccount(h.t.db, { name: 'The house', type: 'asset' });
    const refusals: [Record<string, string | number>, string][] = [
      [{ amount: 'twelve' }, 'Amount is not a number.'],
      [{ date: '2 March' }, 'Date must be YYYY-MM-DD.'],
      [{ description: '   ' }, 'Description is required'],
      [{ accountId: house }, 'That account only holds a balance you type in.'],
    ];
    for (const [over, error] of refusals) expect(await typed(over)).toEqual({ error });
    expect(count('transactions')).toBe(0);
    expect(last(h.alex.id)).toBeNull();
  });

  it('is not for a self-only member, on their own account or anybody’s', async () => {
    const own = insertTestAccount(h.t.db, { name: 'Riley cash', type: 'cash', ownerUserId: h.riley.id });
    as(h.riley, 'Riley');
    for (const accountId of [h.account, own, 'cash']) expect(await typed({ accountId })).toEqual({ error: SELF_ONLY_ERROR });
    expect(count('transactions')).toBe(0);
  });
});

describe('a possible duplicate', () => {
  /** One typed in, then the statement that has it a day later: the import holds that one back. */
  async function held(person: number | null = null) {
    await manualEntryAction({}, form({ amount: '42.17', accountId: h.account, date: '2026-03-09', description: 'MAPLE GROCER' }));
    h.t.sqlite.prepare('update accounts set owner_user_id = ? where id = ?').run(person, h.account);
    const { heldIds } = statement('MAPLE GROCER', -4217);
    expect(heldIds).toHaveLength(1);
    revalidated.length = 0;
    return form({ setAsideId: heldIds[0] as number });
  }
  const state = () => one<{ state: string } | undefined>('select state from set_aside_rows')?.state;

  it('Keep both adds it; Delete this one leaves it out for good. Both are in the audit log', async () => {
    let sent = await held(h.sam.id);
    expect((await keepPossibleDuplicateAction({}, sent)).error).toBeUndefined();
    expect([count('transactions'), state()]).toEqual([2, undefined]);
    expect(revalidated).toEqual(expect.arrayContaining(['/transactions', '/dashboard', '/budgets', '/reports']));

    h.t.sqlite.exec('delete from transactions');
    sent = await held(h.sam.id);
    expect((await dismissPossibleDuplicateAction({}, sent)).error).toBeUndefined();
    expect([count('transactions'), state()]).toEqual([1, 'dismissed']);
    expect(h.t.sqlite.prepare("select action from audit_log where action like '%_duplicate' order by id").all()).toEqual([
      { action: 'keep_duplicate' },
      { action: 'dismiss_duplicate' },
    ]);
  });

  it('a member may keep another person’s, and not delete it', async () => {
    const sent = await held(h.alex.id);
    as(h.sam, 'Sam');
    expect(await dismissPossibleDuplicateAction({}, sent)).toEqual({ error: NOT_YOURS_ERROR });
    expect([count('transactions'), state()]).toEqual([1, 'waiting']);
    expect((await keepPossibleDuplicateAction({}, sent)).error).toBeUndefined();
    expect(count('transactions')).toBe(2);
  });

  it('refuses a self-only member, another site and nonsense', async () => {
    const sent = await held(h.riley.id);
    for (const action of [keepPossibleDuplicateAction, dismissPossibleDuplicateAction]) {
      expect(await action({}, form({ setAsideId: 'abc' }))).toEqual({ error: 'Invalid request.' });
      origin = 'http://evil.example';
      expect(await action({}, sent)).toEqual({ error: CROSS_ORIGIN_ERROR });
      origin = 'http://nas.local:3000';
      as(h.riley, 'Riley');
      expect(await action({}, sent)).toEqual({ error: SELF_ONLY_ERROR });
      as(h.alex, 'Alex');
    }
    expect([count('transactions'), state()]).toEqual([1, 'waiting']);
  });
});

describe('deleting one', () => {
  it('an imported one stays out when the same statement comes again', async () => {
    const [id] = statement('FUEL STOP 12', -6130).insertedTransactionIds;
    expect(await deleteTransactionAction(form({ transactionId: id as number }))).toEqual({ message: 'Transaction deleted.' });
    expect(one('select state, reason from set_aside_rows')).toEqual({ state: 'dismissed', reason: 'deleted' });
    expect(one("select detail from audit_log where action = 'delete_transaction'")).toEqual({ detail: 'FUEL STOP 12 (from march.csv)' });
    expect(statement('FUEL STOP 12', -6130).rowsAdded).toBe(0);
  });

  it('refuses a self-only member, another site and nonsense', async () => {
    const id = h.add('ARCADE', -300, { person: h.riley.id });
    expect(await deleteTransactionAction(form({ transactionId: 'abc' }))).toEqual({ error: 'Invalid request.' });
    origin = 'http://evil.example';
    expect(await deleteTransactionAction(form({ transactionId: id }))).toEqual({ error: CROSS_ORIGIN_ERROR });
    origin = 'http://nas.local:3000';
    as(h.riley, 'Riley');
    expect(await deleteTransactionAction(form({ transactionId: id }))).toEqual({ error: SELF_ONLY_ERROR });
    expect(count('transactions')).toBe(1);
  });
});

describe('More options under Next time', () => {
  const rule = (over: Record<string, string | number> = {}) =>
    form({ normalizedMerchant: 'CORNER BISTRO', amountMin: '', amountMax: '', categoryId: h.category('Gifts'), person: '', ...over });

  it('says what it would change, changes that, and one Undo takes back the rule and the rows', async () => {
    const [small, big] = [h.add('CORNER BISTRO', -1_000), h.add('CORNER BISTRO', -9_000)];
    const before = h.state();
    const about = rule({ amountMin: '80.00', amountMax: '100.00', person: h.sam.id });
    expect(await previewRowRuleAction({}, about)).toEqual({
      message: '2 transactions from this store, 1 of them about this much. 1 would change category; 1 would change person.',
    });
    expect(h.state()).toEqual(before);
    const done = await createRulesFromRowAction({}, about);
    expect(done.message).toBe('Filed 1 transaction. Set the person on 1 transaction.');
    expect(h.row(big)).toMatchObject({ categoryId: h.category('Gifts'), person: h.sam.id });
    expect(h.row(small)).toMatchObject({ categoryId: null, person: null });
    expect(undoChanges({ viewer: h.alex, changeIds: done.changeIds ?? [], now: AT })).toMatchObject({ ok: true });
    expect(h.state()).toMatchObject({ rows: before.rows, rules: before.rules });
  });

  it('says when no rule could be kept: an archived category, or a store that asks', async () => {
    h.add('CORNER BISTRO');
    h.rule('CORNER BISTRO', 'exact', 'always_ask');
    expect((await createRulesFromRowAction({}, rule())).message).toContain(ALWAYS_ASK_NO_RULE);
    archiveCategory(h.category('Gifts'), true);
    expect((await createRulesFromRowAction({}, rule())).message).toContain(ARCHIVED_CATEGORY_NO_RULE);
  });

  it('refuses amounts it cannot read, nothing to set, and somebody else’s rule', async () => {
    h.add('CORNER BISTRO');
    const long = `${'0'.repeat(32)}1.00`;
    for (const action of [previewRowRuleAction, createRulesFromRowAction]) {
      expect(await action({}, rule({ amountMin: long }))).toEqual({ error: 'That amount is not a number.' });
      expect(await action({}, rule({ amountMax: long }))).toEqual({ error: 'That amount is not a number.' });
      expect(await action({}, rule({ amountMin: '9.00', amountMax: '1.00' }))).toEqual({ error: AMOUNT_BOUND_ORDER_ERROR });
      expect((await action({}, rule({ categoryId: '' }))).error).toBeTruthy();
    }
    expect(h.rules()).toEqual([]);
    h.rule('CORNER BISTRO', 'exact', 'category', { categoryId: h.category('Restaurants') });
    const before = h.state();
    as(h.sam, 'Sam');
    expect(await createRulesFromRowAction({}, rule())).toEqual({ error: ruleOwnedError('Alex') });
    expect(h.state()).toEqual(before);
  });

  it('is not for a self-only member or another site', async () => {
    h.add('CORNER BISTRO', -1000, { person: h.riley.id });
    const before = h.state();
    for (const action of [previewRowRuleAction, createRulesFromRowAction]) {
      origin = 'http://evil.example';
      expect(await action({}, rule())).toEqual({ error: CROSS_ORIGIN_ERROR });
      origin = 'http://nas.local:3000';
      as(h.riley, 'Riley');
      expect(await action({}, rule())).toEqual({ error: SELF_ONLY_ERROR });
      as(h.alex, 'Alex');
    }
    expect(h.state()).toEqual(before);
  });
});
