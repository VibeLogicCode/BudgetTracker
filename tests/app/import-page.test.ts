import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import type { AddPageProps } from '@/app/(app)/import/add-page';
import ImportPage from '@/app/(app)/import/page';
import type { SessionUser } from '@/lib/auth/session';
import { createProfile, getBuiltinPreset, getProfileByName, setProfileActive } from '@/lib/import/presets';
import { PLACES } from '@/lib/places';
import { insertTestAccount, insertTestUser } from '../helpers/db';
import { household } from '../helpers/ledger';

/** What the server hands the Add transactions screen. */
let user: SessionUser;
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => user }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

let h: ReturnType<typeof household>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T17:00:00.000Z') });
  h = household();
  user = { id: h.alex.id, name: 'Alex', username: 'alex', role: 'admin', visibility: 'household' };
});
afterEach(() => {
  h.t.cleanup();
  vi.useRealTimers();
});

const props = async () => ((await ImportPage()) as ReactElement<AddPageProps>).props;

describe('the Add transactions page', () => {
  it('sends a member who sees only their own to Home', async () => {
    user = { id: h.riley.id, name: 'Riley', username: 'riley', role: 'member', visibility: 'self' };
    await expect(ImportPage()).rejects.toThrow(`NEXT_REDIRECT:${PLACES.home.href}`);
  });

  it('offers accounts a statement can go into, and names the ones the bank fills', async () => {
    insertTestAccount(h.t.db, { name: 'The house', type: 'asset' });
    const linked = insertTestAccount(h.t.db, { name: 'Linked savings', type: 'savings' });
    h.t.db.run(sql`insert into simplefin_account_links (simplefin_account_id, account_id, currency, created_at)
      values ('ACT-1', ${linked}, 'CAD', '2026-12-01T00:00:00.000Z')`);

    const { accounts, synced, typing } = await props();

    expect(accounts.map((account) => account.id)).toEqual([h.account]);
    expect(synced).toEqual(['Linked savings']);
    // Cash and a missed purchase can still be typed into a linked account.
    expect(typing.accounts.map((account) => account.name)).toContain('Linked savings');
    expect(typing.accounts.map((account) => account.name)).not.toContain('The house');
  });

  it('offers the formats that are turned on, and people who are active', async () => {
    createProfile({ name: 'Corner Bank', institution: 'Corner Bank', mapping: getBuiltinPreset('TD Visa') });
    setProfileActive(getProfileByName('TD Visa')!.id, false);
    insertTestUser(h.t.db, { name: 'Morgan', isActive: false });

    const { formats, people } = await props();

    expect(formats.map((format) => format.name)).toContain('Corner Bank');
    expect(formats.map((format) => format.name)).not.toContain('TD Visa');
    expect(people.map((person) => person.name)).not.toContain('Morgan');
  });

  it('brings the newest imports and says whether there are older ones', async () => {
    for (let n = 1; n <= 26; n += 1) {
      h.t.db.run(sql`insert into imports (account_id, filename, imported_by, rows_added, rows_duplicate, rows_error, created_at)
        values (${h.account}, ${`file-${n}.csv`}, ${h.alex.id}, 1, 0, 0, '2026-12-01T00:00:00.000Z')`);
    }
    const { history } = await props();
    expect(history.rows).toHaveLength(25);
    expect(history.rows[0].filename).toBe('file-26.csv');
    expect(history.hasMore).toBe(true);
  });
});
