import { describe, it, expect, vi, afterEach } from 'vitest';
import { createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { nowIso } from '@/lib/clock';

let currentUser = { id: 1, name: 'Alex', username: 'alex', role: 'admin' as const };
const requestHeaders = vi.hoisted(() => ({ origin: 'http://nas.local:3000' }));

vi.mock('@/lib/auth/session', () => ({ requireAdmin: vi.fn(async () => currentUser) }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ origin: requestHeaders.origin, host: 'nas.local:3000' }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { requireAdmin } from '@/lib/auth/session';
import { revalidatePath } from 'next/cache';
import { deleteProfileAction, saveProfileMappingAction, setProfileActiveAction } from '@/app/(app)/settings/formats/actions';
import { PROFILE_RENDERING_ROUTES } from '@/app/(app)/settings/formats/revalidation-routes';
import { BUILTIN_PRESET_NAMES, createProfile, getBuiltinPreset, getProfile, getProfileByName, listProfiles } from '@/lib/import/presets';

let current: TestDb | null = null;
afterEach(() => {
  requestHeaders.origin = 'http://nas.local:3000';
  current?.cleanup();
  current = null;
});

function formData(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

function setup() {
  current = createSeededTestDb();
  const userId = insertTestUser(current.db, { name: 'Alex', username: 'alex' });
  currentUser = { id: userId, name: 'Alex', username: 'alex', role: 'admin' };
  return { db: current.db, userId };
}

describe('deleteProfileAction', () => {
  it('refuses to delete a built-in profile', async () => {
    setup();
    const builtin = getProfileByName('TD Visa')!;
    const result = await deleteProfileAction({}, formData({ profileId: String(builtin.id) }));
    expect(result.error).toMatch(/came with the app/);
    expect(listProfiles()).toHaveLength(BUILTIN_PRESET_NAMES.length);
  });

  it('deletes an unused custom format and revalidates its page', async () => {
    setup();
    const id = createProfile({
      name: 'Tangerine Chequing',
      institution: 'Tangerine',
      mapping: getBuiltinPreset('Scotiabank Chequing/Debit'),
    });
    vi.mocked(revalidatePath).mockClear();
    const result = await deleteProfileAction({}, formData({ profileId: String(id) }));
    expect(result.message).toBeTruthy();
    expect(getProfile(id)).toBeNull();
    expect(vi.mocked(revalidatePath).mock.calls.map((call) => call[0])).toContain('/settings/formats');
  });

  it('deletes a profile an account still uses, clearing the reference and reporting it in the message', async () => {
    const { db } = setup();
    const id = createProfile({
      name: 'Tangerine Chequing',
      institution: 'Tangerine',
      mapping: getBuiltinPreset('Scotiabank Chequing/Debit'),
    });
    const accountId = insertTestAccount(db, { name: 'Joint Chequing', importProfileId: id });
    const result = await deleteProfileAction({}, formData({ profileId: String(id) }));
    expect(result.error).toBeUndefined();
    expect(result.message).toMatch(/account/i);
    expect(getProfile(id)).toBeNull();
    const row = current!.sqlite.prepare('select import_profile_id from accounts where id = ?').get(accountId) as {
      import_profile_id: number | null;
    };
    expect(row.import_profile_id).toBeNull();
  });

  it('deletes a profile a past import still references, clearing the reference and reporting it in the message', async () => {
    const { db, userId } = setup();
    const accountId = insertTestAccount(db, { name: 'Old Account' });
    const id = createProfile({
      name: 'Tangerine Chequing',
      institution: 'Tangerine',
      mapping: getBuiltinPreset('Scotiabank Chequing/Debit'),
    });
    current!.sqlite
      .prepare(
        `insert into imports (account_id, profile_id, filename, imported_by, created_at) values (?, ?, ?, ?, ?)`,
      )
      .run(accountId, id, 'old.csv', userId, nowIso());

    const result = await deleteProfileAction({}, formData({ profileId: String(id) }));
    expect(result.error).toBeUndefined();
    expect(result.message).toMatch(/import/i);
    expect(getProfile(id)).toBeNull();
  });

  it('refuses a non-admin caller', async () => {
    setup();
    const id = createProfile({
      name: 'Tangerine Chequing',
      institution: 'Tangerine',
      mapping: getBuiltinPreset('Scotiabank Chequing/Debit'),
    });
    vi.mocked(requireAdmin).mockRejectedValueOnce(new Error('not admin'));
    await expect(deleteProfileAction({}, formData({ profileId: String(id) }))).rejects.toThrow(/not admin/);
    expect(getProfile(id)).not.toBeNull();
  });
});

describe('setProfileActiveAction', () => {
  it('deactivates a BUILT-IN profile -- deleteProfileAction refuses built-ins, this must not', async () => {
    setup();
    const builtin = getProfileByName('Scotiabank Chequing/Debit')!;
    const result = await setProfileActiveAction({}, formData({ profileId: String(builtin.id), isActive: '0' }));
    expect(result.error).toBeUndefined();
    expect(getProfile(builtin.id)?.isActive).toBe(false);
    expect(getProfile(builtin.id)?.isBuiltin).toBe(true);
  });

  it('reactivates a deactivated profile', async () => {
    setup();
    const builtin = getProfileByName('TD Visa')!;
    await setProfileActiveAction({}, formData({ profileId: String(builtin.id), isActive: '0' }));
    const result = await setProfileActiveAction({}, formData({ profileId: String(builtin.id), isActive: '1' }));
    expect(result.error).toBeUndefined();
    expect(getProfile(builtin.id)?.isActive).toBe(true);
  });

  it('warns with the REAL pinned-account count in the deactivate message, and leaves the pin in the database', async () => {
    const { db } = setup();
    const builtin = getProfileByName('Scotiabank Chequing/Debit')!;
    const accountId = insertTestAccount(db, { name: 'Joint Chequing', importProfileId: builtin.id });
    insertTestAccount(db, { name: 'Solo Chequing', importProfileId: builtin.id });

    const result = await setProfileActiveAction({}, formData({ profileId: String(builtin.id), isActive: '0' }));

    expect(result.message).toMatch(/2 account/i);
    const row = current!.sqlite.prepare('select import_profile_id from accounts where id = ?').get(accountId) as {
      import_profile_id: number | null;
    };
    expect(row.import_profile_id).toBe(builtin.id); // nothing nulled, unlike deleteProfileAction
  });

  it('says nothing about accounts when none are pinned', async () => {
    setup();
    const builtin = getProfileByName('TD Chequing/Debit')!;
    const result = await setProfileActiveAction({}, formData({ profileId: String(builtin.id), isActive: '0' }));
    expect(result.message).not.toMatch(/account/i);
  });

  it('rejects an invalid profileId', async () => {
    setup();
    const result = await setProfileActiveAction({}, formData({ profileId: 'nope', isActive: '0' }));
    expect(result.error).toBeTruthy();
  });

  it('errors for an unknown profile instead of silently no-op-ing', async () => {
    setup();
    const result = await setProfileActiveAction({}, formData({ profileId: '999999', isActive: '0' }));
    expect(result.error).toBeTruthy();
  });

  it('refuses a non-admin caller', async () => {
    setup();
    const builtin = getProfileByName('TD Visa')!;
    vi.mocked(requireAdmin).mockRejectedValueOnce(new Error('not admin'));
    await expect(setProfileActiveAction({}, formData({ profileId: String(builtin.id), isActive: '0' }))).rejects.toThrow(/not admin/);
    expect(getProfile(builtin.id)?.isActive).toBe(true);
  });

  it('revalidates every route that renders a profile list', async () => {
    setup();
    const builtin = getProfileByName('TD Visa')!;
    vi.mocked(revalidatePath).mockClear();
    await setProfileActiveAction({}, formData({ profileId: String(builtin.id), isActive: '0' }));
    const calls = vi.mocked(revalidatePath).mock.calls.map((call) => call[0]);
    for (const route of PROFILE_RENDERING_ROUTES) expect(calls).toContain(route);
  });
});

describe('saveProfileMappingAction reads the posted mapping safely', () => {
  it('answers malformed JSON with a plain error and changes nothing', async () => {
    setup();
    const profileId = createProfile({ name: 'Corner Bank', institution: 'Corner Bank', mapping: getBuiltinPreset('TD Visa') });
    const result = await saveProfileMappingAction({}, formData({ profileId: String(profileId), mapping: '{not json' }));
    expect(result.error).toBe('Those columns could not be read.');
    expect(getProfile(profileId)?.mapping).toEqual(getBuiltinPreset('TD Visa'));
  });

  it('saves a format that came with the app as a copy, and leaves the original alone', async () => {
    setup();
    const builtin = getProfileByName('TD Visa')!;
    const mapping = { ...getBuiltinPreset('TD Visa'), headerRows: 3 };
    const result = await saveProfileMappingAction({}, formData({ profileId: String(builtin.id), mapping: JSON.stringify(mapping) }));
    expect(result.message).toMatch(/copy named TD Visa \(custom\)/);
    expect(getProfile(builtin.id)?.mapping).toEqual(getBuiltinPreset('TD Visa'));
    expect(getProfileByName('TD Visa (custom)')?.mapping).toMatchObject({ headerRows: 3 });
  });

  it('refuses a request from another site', async () => {
    setup();
    const id = createProfile({ name: 'Corner Bank', institution: 'Corner Bank', mapping: getBuiltinPreset('TD Visa') });
    requestHeaders.origin = 'http://elsewhere.test';
    for (const act of [saveProfileMappingAction, deleteProfileAction, setProfileActiveAction]) {
      expect((await act({}, formData({ profileId: String(id), isActive: '0' }))).error).toMatch(/cross-origin/i);
    }
    expect(getProfile(id)?.isActive).toBe(true);
  });
});
