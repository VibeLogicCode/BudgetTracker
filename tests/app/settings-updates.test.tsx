// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { UpdatesCard } from '@/app/(app)/settings/updates-card';
import UpdatesPage from '@/app/(app)/settings/updates/page';
import { LEGACY_WATCHTOWER_TOKEN } from '@/lib/update/watchtower';
import { createTestDb, type TestDb } from '../helpers/db';

const role = vi.hoisted(() => ({ value: 'admin' as 'admin' | 'member' }));
vi.mock('@/lib/auth/session', () => ({
  requireAdmin: async () => {
    if (role.value !== 'admin') throw new Error('REDIRECT /dashboard');
    return { id: 1, name: 'Alex', username: 'alex', role: 'admin', visibility: 'household' };
  },
}));

const WATCHTOWER_URL = 'http://watchtower:8080/v1/update';
const TOKEN_LINE = 'Update token: shared default';
let db: TestDb;

beforeEach(() => {
  role.value = 'admin';
  db = createTestDb();
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  db.cleanup();
});

function installOldPresetRules() {
  db.sqlite
    .prepare(
      `insert into merchant_rules
         (pattern, match_type, rule_kind, category_id, rename_to, hit_count, created_at, pack_source, pack_version, installed_at)
       values ('OLD PATTERN', 'exact', 'rename', null, 'Old Pattern', 0, '2026-01-01T00:00:00.000Z', 'canadian-merchants', 0, '2026-01-01T00:00:00.000Z')`,
    )
    .run();
}

function useToken(token: string) {
  vi.stubEnv('WATCHTOWER_URL', WATCHTOWER_URL);
  vi.stubEnv('WATCHTOWER_TOKEN', token);
}

describe('Settings, Updates', () => {
  it('opens for an admin and leads back to Advanced', async () => {
    render(await UpdatesPage());
    expect(screen.getByRole('heading', { level: 1, name: 'Updates' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to Advanced' })).toBeTruthy();
  });

  it('is not a member’s to open', async () => {
    role.value = 'member';
    await expect(UpdatesPage()).rejects.toThrow('REDIRECT /dashboard');
  });

  it('says when newer preset rules are ready', async () => {
    installOldPresetRules();
    render(await UpdatesPage());
    expect(screen.getByText('Preset rules: an update is available')).toBeTruthy();
  });
});

describe('the shared default update token', () => {
  it('is one quiet line with a way to fix it', async () => {
    useToken(LEGACY_WATCHTOWER_TOKEN);
    render(await UpdatesPage());
    expect(screen.getByText(TOKEN_LINE)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Fix' }).getAttribute('aria-haspopup')).toBe('dialog');
  });

  it('says nothing for another value', async () => {
    useToken('f3a9c1d27b8e4a6f90b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d');
    render(await UpdatesPage());
    expect(screen.queryByText(TOKEN_LINE)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Fix' })).toBeNull();
  });

  it('never sends the token or the address to the browser, only that the default is in use', () => {
    useToken(LEGACY_WATCHTOWER_TOKEN);
    const card = UpdatesCard();
    const props = card.props as Record<string, unknown>;
    expect(props.legacyToken).toBe(true);
    const html = renderToStaticMarkup(card);
    expect(html).toContain(TOKEN_LINE);
    for (const sent of [JSON.stringify(props), html]) {
      expect(sent).not.toContain(LEGACY_WATCHTOWER_TOKEN);
      expect(sent).not.toContain(WATCHTOWER_URL);
    }
  });
});
