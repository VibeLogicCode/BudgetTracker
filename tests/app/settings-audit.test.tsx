// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, within } from '@testing-library/react';
import fs from 'node:fs';
import { appendAudit, type AuditAction } from '@/lib/audit';
import { createSeededTestDb, insertTestUser, type TestDb } from '../helpers/db';

/**
 * v1.13.0 ruling R3. AuditPage is requireAdmin()-gated and read-only, so this follows the same
 * render-the-real-page-with-a-seeded-db pattern tests/app/budgets-page.test.tsx uses for its own
 * viewer-scoped page.
 */
const currentUser = vi.hoisted(() => ({
  value: { id: 0, name: '', username: '', role: 'admin' as 'admin' | 'member', visibility: 'household' as const },
}));

vi.mock('@/lib/auth/session', () => ({
  requireUser: async () => currentUser.value,
  requireAdmin: async () => currentUser.value,
}));

let current: TestDb | null = null;
afterEach(() => {
  cleanup();
  current?.cleanup();
  current = null;
});

const lines = () => within(screen.getByRole('list')).getAllByRole('listitem').map((line) => (line.textContent ?? '').replace(/\s+/g, ' ').trim());

describe('AuditPage', () => {
  it('shows an empty state, with a way back, when nothing has ever been deleted', async () => {
    current = createSeededTestDb();
    const adminId = insertTestUser(current.db, { name: 'Admin', username: 'admin', role: 'admin' });
    currentUser.value = { id: adminId, name: 'Admin', username: 'admin', role: 'admin', visibility: 'household' };

    const { default: AuditPage } = await import('@/app/(app)/settings/audit/page');
    render(await AuditPage());

    expect(screen.getByText(/nobody has deleted anything yet/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to Advanced' })).toBeTruthy();
  });

  it('lists a deletion, newest first, with who did it and a readable label for the action', async () => {
    current = createSeededTestDb();
    const adminId = insertTestUser(current.db, { name: 'Admin', username: 'admin', role: 'admin' });
    currentUser.value = { id: adminId, name: 'Admin', username: 'admin', role: 'admin', visibility: 'household' };

    appendAudit({
      userId: adminId,
      action: 'delete_item',
      entity: 'warranty_items',
      entityId: 42,
      detail: 'Deleted "Old Fridge"',
      at: '2026-08-20T10:00:00.000Z',
    });
    appendAudit({
      userId: adminId,
      action: 'undo_import',
      entity: 'imports',
      entityId: 7,
      at: '2026-08-21T10:00:00.000Z',
    });

    const { default: AuditPage } = await import('@/app/(app)/settings/audit/page');
    render(await AuditPage());

    expect(screen.getByText('Deleted "Old Fridge"')).toBeTruthy();
    expect(screen.getByText('Deleted a bill, loan or warranty')).toBeTruthy();
    expect(screen.getByText('Undid an import')).toBeTruthy();
    
    // Newest first: undo_import (Aug 21) renders before delete_item (Aug 20).
    expect(lines()).toEqual([
      'Undid an importAdmin, Aug 21 at 06:00',
      'Deleted a bill, loan or warrantyDeleted "Old Fridge"Admin, Aug 20 at 06:00',
    ]);
  });

  it('labels the local AI actions (v1.64.0)', async () => {
    current = createSeededTestDb();
    const adminId = insertTestUser(current.db, { name: 'Admin', username: 'admin', role: 'admin' });
    currentUser.value = { id: adminId, name: 'Admin', username: 'admin', role: 'admin', visibility: 'household' };
    appendAudit({ userId: adminId, action: 'set_local_ai', entity: 'settings', entityId: 0, detail: 'Local AI on: test-model:1b at 192.168.1.50:11434', at: '2026-03-10T10:00:00.000Z' });
    appendAudit({ userId: adminId, action: 'forget_ai_suggestions', entity: 'settings', entityId: 0, detail: 'Forgot 3 AI suggestions', at: '2026-03-10T11:00:00.000Z' });

    const { default: AuditPage } = await import('@/app/(app)/settings/audit/page');
    render(await AuditPage());

    expect(screen.getByText('Changed local AI')).toBeTruthy();
    expect(screen.getByText('Forgot AI suggestions')).toBeTruthy();
    expect(screen.getByText('Local AI on: test-model:1b at 192.168.1.50:11434')).toBeTruthy();
  });

  it('still reads as words for an action it does not know', async () => {
    current = createSeededTestDb();
    const adminId = insertTestUser(current.db, { name: 'Admin', username: 'admin', role: 'admin' });
    currentUser.value = { id: adminId, name: 'Admin', username: 'admin', role: 'admin', visibility: 'household' };

    // audit_log.action is free text by design (no CHECK constraint) -- appendAudit's own type
    // only allows the three known actions, so a future/unknown one is written straight to the
    // database the way a not-yet-supported release would.
    current.sqlite
      .prepare(
        `insert into audit_log (at, user_id, action, entity, entity_id, detail)
         values ('2026-08-22T10:00:00.000Z', ?, 'archive_bill', 'warranty_items', 99, null)`,
      )
      .run(adminId);

    const { default: AuditPage } = await import('@/app/(app)/settings/audit/page');
    render(await AuditPage());

    expect(screen.getByText('Archive bill')).toBeTruthy();
  });

  /** A code such as undo_bulk_action means nothing to the person reading. */
  it('has plain words for everything the app records', async () => {
    current = createSeededTestDb();
    const adminId = insertTestUser(current.db, { name: 'Admin', username: 'admin', role: 'admin' });
    currentUser.value = { id: adminId, name: 'Admin', username: 'admin', role: 'admin', visibility: 'household' };
    const source = fs.readFileSync('src/lib/audit.ts', 'utf8');
    const union = source.slice(source.indexOf('export type AuditAction ='), source.indexOf(';', source.indexOf('export type AuditAction =')));
    const actions = [...union.matchAll(/'([a-z_]+)'/g)].map((match) => match[1] as AuditAction);
    expect(actions.length).toBeGreaterThan(15);
    for (const action of actions) appendAudit({ userId: adminId, action, entity: 'settings', entityId: 0 });

    const { default: AuditPage } = await import('@/app/(app)/settings/audit/page');
    render(await AuditPage());

    expect(lines()).toHaveLength(actions.length);
    expect(lines().filter((line) => line.includes('_') || line.includes('#'))).toEqual([]);
  });
});
