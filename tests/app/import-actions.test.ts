import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSeededTestDb, type TestDb } from '../helpers/db';

const FAKE_USER: { id: number; name: string; username: string; role: 'admin' | 'member'; visibility: 'household' | 'self' } = {
  id: 1,
  name: 'Alex',
  username: 'alex',
  role: 'admin',
  visibility: 'household',
};

let requestHeaders = new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' });

vi.mock('@/lib/auth/session', () => ({
  requireUser: vi.fn(async () => FAKE_USER),
}));

vi.mock('next/headers', () => ({
  headers: async () => requestHeaders,
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

import { loadImportHistoryAction, saveColumnsAction, setCardPersonAction } from '@/app/(app)/import/actions';
import { CROSS_ORIGIN_ERROR } from '@/lib/auth/csrf';
import { SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { getAccount } from '@/lib/accounts';
import { createProfile, getBuiltinPreset, getProfile, getProfileByName, listProfiles } from '@/lib/import/presets';
import { insertTestAccount, insertTestUser } from '../helpers/db';
import { listAccountCardPeople } from '@/lib/import/card-people';

let current: TestDb | null = null;
let tempDir: string;
let originalDataDir: string | undefined;

beforeEach(() => {
  requestHeaders = new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' });
  FAKE_USER.visibility = 'household';
  FAKE_USER.role = 'admin';
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-import-actions-'));
  originalDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tempDir;
  current = createSeededTestDb();
});

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
  current?.cleanup();
  current = null;
});

function formData(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

const starter = () => getBuiltinPreset('Scotiabank Chequing/Debit');

describe('saveColumnsAction: the columns of a bank nobody has imported from', () => {
  const post = (fields: Record<string, string>) => saveColumnsAction({}, formData({ mapping: JSON.stringify(starter()), ...fields }));

  it('saves them under the account’s bank, and the account uses them from now on', async () => {
    const accountId = insertTestAccount(current!.db, { name: 'Chequing', institution: 'Corner Bank' });
    const result = await post({ accountId: String(accountId) });

    const saved = getProfileByName('Corner Bank');
    expect(result).toEqual({ format: { id: saved!.id, name: 'Corner Bank' } });
    expect(saved).toMatchObject({ institution: 'Corner Bank', isBuiltin: false });
    expect(saved!.mapping).toEqual(starter());
    expect(getAccount(accountId)?.importProfileId).toBe(saved!.id);
  });

  it('takes the name somebody typed, and one that is taken is told apart by the account', async () => {
    const accountId = insertTestAccount(current!.db, { name: 'Chequing', institution: 'Corner Bank' });
    expect((await post({ accountId: String(accountId), bank: 'Birch Bank' })).format?.name).toBe('Birch Bank');
    expect((await post({ accountId: String(accountId), bank: 'TD Chequing/Debit' })).format?.name).toBe('TD Chequing/Debit (Chequing)');
    expect(getProfileByName('TD Chequing/Debit')?.isBuiltin).toBe(true);
  });

  it('refuses an empty name, columns that cannot work and an account that is gone, saving nothing', async () => {
    const accountId = String(insertTestAccount(current!.db));
    const before = listProfiles().length;
    expect((await post({ accountId, bank: ' ' })).error).toBe('Type the name of the bank.');
    expect((await post({ accountId, mapping: JSON.stringify({ ...starter(), descCols: [] }) })).error).toBeTruthy();
    expect((await post({ accountId, mapping: '{not json' })).error).toBe('Those columns could not be read.');
    expect((await post({ accountId: '999' })).error).toBe('That account no longer exists.');
    expect(listProfiles()).toHaveLength(before);
  });

  it('refuses another site and a member who sees only their own', async () => {
    const accountId = String(insertTestAccount(current!.db));
    const before = listProfiles().length;
    requestHeaders = new Headers({ origin: 'http://evil.example', host: 'nas.local:3000' });
    expect((await post({ accountId })).error).toBe(CROSS_ORIGIN_ERROR);

    requestHeaders = new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' });
    FAKE_USER.role = 'member';
    FAKE_USER.visibility = 'self';
    expect((await post({ accountId })).error).toBe(SELF_ONLY_ERROR);
    expect(listProfiles()).toHaveLength(before);
  });
});

describe('setCardPersonAction: saved at once, whatever becomes of the file', () => {
  it('assigns a card value to a person', async () => {
    const accountId = insertTestAccount(current!.db);
    const alexId = insertTestUser(current!.db, { name: 'Alex' });

    const result = await setCardPersonAction({}, formData({ accountId: String(accountId), cardValue: '-1001', person: String(alexId) }));

    expect(result.error).toBeUndefined();
    expect(listAccountCardPeople(accountId)).toMatchObject([{ cardValue: '-1001', userId: alexId, userName: 'Alex' }]);
  });

  it('normalizes the card value the same way the reader will (trim, collapse spaces, uppercase)', async () => {
    const accountId = insertTestAccount(current!.db);
    const alexId = insertTestUser(current!.db, { name: 'Alex' });

    await setCardPersonAction({}, formData({ accountId: String(accountId), cardValue: '  alex  morgan ', person: String(alexId) }));

    expect(listAccountCardPeople(accountId).map((r) => r.cardValue)).toEqual(['ALEX MORGAN']);
  });

  it('re-assigning the same value to a different person updates the row instead of adding a second one', async () => {
    const accountId = insertTestAccount(current!.db);
    const alexId = insertTestUser(current!.db, { name: 'Alex' });
    const samId = insertTestUser(current!.db, { name: 'Sam' });
    await setCardPersonAction({}, formData({ accountId: String(accountId), cardValue: '-1001', person: String(alexId) }));

    const result = await setCardPersonAction({}, formData({ accountId: String(accountId), cardValue: '-1001', person: String(samId) }));

    expect(result.error).toBeUndefined();
    expect(listAccountCardPeople(accountId)).toHaveLength(1);
    expect(listAccountCardPeople(accountId)[0]).toMatchObject({ userId: samId });
  });

  it('choosing nobody deletes the assignment rather than erroring', async () => {
    const accountId = insertTestAccount(current!.db);
    const alexId = insertTestUser(current!.db, { name: 'Alex' });
    await setCardPersonAction({}, formData({ accountId: String(accountId), cardValue: '-1001', person: String(alexId) }));

    const result = await setCardPersonAction({}, formData({ accountId: String(accountId), cardValue: '-1001', person: '' }));

    expect(result.error).toBeUndefined();
    expect(listAccountCardPeople(accountId)).toHaveLength(0);
  });

  it('permits assigning to a person who has since been deactivated', async () => {
    const accountId = insertTestAccount(current!.db);
    const retiredId = insertTestUser(current!.db, { name: 'Retired Member', isActive: false });

    const result = await setCardPersonAction({}, formData({ accountId: String(accountId), cardValue: '-1001', person: String(retiredId) }));

    expect(result.error).toBeUndefined();
    expect(listAccountCardPeople(accountId)).toMatchObject([{ userId: retiredId, userName: 'Retired Member', userIsActive: false }]);
  });

  it('refuses a person id that does not exist, without writing anything', async () => {
    const accountId = insertTestAccount(current!.db);
    const result = await setCardPersonAction({}, formData({ accountId: String(accountId), cardValue: '-1001', person: '999999' }));
    expect(result.error).toMatch(/no longer exists/i);
    expect(listAccountCardPeople(accountId)).toHaveLength(0);
  });

  it('refuses an account id that does not exist', async () => {
    const alexId = insertTestUser(current!.db, { name: 'Alex' });
    const result = await setCardPersonAction({}, formData({ accountId: '999999', cardValue: '-1001', person: String(alexId) }));
    expect(result.error).toMatch(/no longer exists/i);
  });

  it('refuses a malformed person field instead of writing an unusable value', async () => {
    const accountId = insertTestAccount(current!.db);
    const result = await setCardPersonAction({}, formData({ accountId: String(accountId), cardValue: '-1001', person: 'not-a-number' }));
    expect(result.error).toBeTruthy();
    expect(listAccountCardPeople(accountId)).toHaveLength(0);
  });

  it('rejects a cross-origin request before writing anything', async () => {
    const accountId = insertTestAccount(current!.db);
    const alexId = insertTestUser(current!.db, { name: 'Alex' });
    requestHeaders = new Headers({ origin: 'http://evil.example', host: 'nas.local:3000' });

    const result = await setCardPersonAction({}, formData({ accountId: String(accountId), cardValue: '-1001', person: String(alexId) }));

    expect(result.error).toBe(CROSS_ORIGIN_ERROR);
    expect(listAccountCardPeople(accountId)).toHaveLength(0);
  });

  it('refuses a member who sees only their own, writing nothing', async () => {
    const accountId = insertTestAccount(current!.db);
    const alexId = insertTestUser(current!.db, { name: 'Alex' });
    FAKE_USER.role = 'member';
    FAKE_USER.visibility = 'self';

    const result = await setCardPersonAction({}, formData({ accountId: String(accountId), cardValue: '-1001', person: String(alexId) }));

    expect(result.error).toBeTruthy();
    expect(listAccountCardPeople(accountId)).toHaveLength(0);
  });
});

describe('saveColumnsAction: corrected columns kept without importing', () => {
  const post = (profileId: number, accountId: number, mapping: unknown) =>
    saveColumnsAction(
      {},
      formData({
        profileId: String(profileId),
        accountId: String(accountId),
        mapping: typeof mapping === 'string' ? mapping : JSON.stringify(mapping),
      }),
    );

  it('gives the account its own copy of a built-in format, which is never changed itself', async () => {
    const builtin = getProfileByName('TD Visa')!;
    const accountId = insertTestAccount(current!.db, { name: 'Family Visa', importProfileId: builtin.id });
    const edited = { ...builtin.mapping!, dateFormat: 'YYYY-MM-DD' };

    const result = await post(builtin.id, accountId, edited);

    const copy = getProfileByName('TD Visa (Family Visa)')!;
    expect(result).toEqual({ format: { id: copy.id, name: copy.name } });
    expect(copy).toMatchObject({ isBuiltin: false, mapping: edited });
    expect(getProfile(builtin.id)?.mapping?.dateFormat).toBe('MM/DD/YYYY');
    expect(getAccount(accountId)?.importProfileId).toBe(copy.id);
  });

  it('changes a format of the household in place', async () => {
    const id = createProfile({ name: 'Corner Bank', institution: 'Corner Bank', mapping: starter() });
    const accountId = insertTestAccount(current!.db, { name: 'Corner', importProfileId: null });
    const before = listProfiles().length;

    expect(await post(id, accountId, { ...starter(), dateFormat: 'YYYY-MM-DD' })).toEqual({ format: { id, name: 'Corner Bank' } });

    expect(listProfiles()).toHaveLength(before);
    expect(getProfile(id)?.mapping?.dateFormat).toBe('YYYY-MM-DD');
    expect(getAccount(accountId)?.importProfileId).toBe(id);
  });

  it('leaves the format alone when another account reads its files with it', async () => {
    const own = createProfile({ name: 'Corner Bank', institution: 'Corner Bank', mapping: starter() });
    insertTestAccount(current!.db, { name: 'Chequing', importProfileId: own });
    const card = insertTestAccount(current!.db, { name: 'Card', importProfileId: own });
    const edited = { ...starter(), signConvention: 'positive_is_spend' as const };

    expect((await post(own, card, edited)).format?.name).toBe('Corner Bank (Card)');
    expect(getProfile(own)?.mapping).toEqual(starter());
  });

  it('copies nothing when nothing changed, and still remembers the format for the account', async () => {
    const builtin = getProfileByName('TD Chequing/Debit')!;
    const accountId = insertTestAccount(current!.db, { name: 'Chequing', importProfileId: null });
    const before = listProfiles().length;

    expect(await post(builtin.id, accountId, builtin.mapping)).toEqual({ format: { id: builtin.id, name: builtin.name } });

    expect(listProfiles()).toHaveLength(before);
    expect(getAccount(accountId)?.importProfileId).toBe(builtin.id);
  });

  it('refuses another site, a member who sees only their own, and columns it cannot read', async () => {
    const builtin = getProfileByName('TD Visa')!;
    const accountId = insertTestAccount(current!.db, { name: 'Shared Visa', importProfileId: null });
    const before = listProfiles().length;
    const edited = { ...builtin.mapping!, dateFormat: 'YYYY-MM-DD' };

    expect((await post(builtin.id, accountId, '{not json')).error).toBe('Those columns could not be read.');
    requestHeaders = new Headers({ origin: 'http://evil.example', host: 'nas.local:3000' });
    expect((await post(builtin.id, accountId, edited)).error).toBe(CROSS_ORIGIN_ERROR);
    requestHeaders = new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' });
    FAKE_USER.role = 'member';
    FAKE_USER.visibility = 'self';
    expect((await post(builtin.id, accountId, edited)).error).toBe(SELF_ONLY_ERROR);

    expect(listProfiles()).toHaveLength(before);
    expect(getAccount(accountId)?.importProfileId).toBeNull();
  });
});

describe('loadImportHistoryAction', () => {
  function seedImports(count: number) {
    const userId = insertTestUser(current!.db, { name: 'Alex', username: 'alex' });
    const accountId = insertTestAccount(current!.db);
    for (let i = 0; i < count; i += 1) {
      current!.sqlite
        .prepare(
          "insert into imports (account_id, filename, imported_by, rows_added, rows_duplicate, rows_error, created_at) values (?, ?, ?, 1, 0, 0, '2026-08-01T00:00:00.000Z')",
        )
        .run(accountId, `file-${i}.csv`, userId);
    }
  }

  it('returns the next 25 older than the cursor, and whether more remain', async () => {
    seedImports(60);
    const first = await loadImportHistoryAction(61);
    expect(first.rows).toHaveLength(25);
    expect(first.hasMore).toBe(true);
    expect(first.rows![0].id).toBe(60);
    const next = await loadImportHistoryAction(first.rows!.at(-1)!.id);
    expect(next.rows![0].id).toBe(35);
    const tail = await loadImportHistoryAction(11);
    expect(tail.rows).toHaveLength(10);
    expect(tail.hasMore).toBe(false);
  });

  it('refuses a cross-origin call and a self-scoped viewer', async () => {
    seedImports(3);
    requestHeaders = new Headers({ origin: 'http://evil.example', host: 'nas.local:3000' });
    expect((await loadImportHistoryAction(10)).error).toBeTruthy();
    requestHeaders = new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' });
    FAKE_USER.visibility = 'self';
    FAKE_USER.role = 'member';
    const refused = await loadImportHistoryAction(10);
    expect(refused.error).toBeTruthy();
    expect(refused.rows).toBeUndefined();
  });
});
