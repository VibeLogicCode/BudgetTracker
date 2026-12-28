// @vitest-environment jsdom
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { SessionUser } from '@/lib/auth/session';
import { personalBudgetsOn, setPersonalBudgets } from '@/lib/personal-budgets';
import { PLACES } from '@/lib/places';
import { createSeededTestDb, insertTestUser, type TestDb } from '../helpers/db';

const session = vi.hoisted(() => ({ user: null as unknown }));
vi.mock('@/lib/auth/session', async (original) => ({
  ...(await original<typeof import('@/lib/auth/session')>()),
  requireUser: async () => session.user,
  requireAdmin: async () => {
    if ((session.user as SessionUser).role !== 'admin') throw new Error('REDIRECT /dashboard');
    return session.user;
  },
}));
const origin = vi.hoisted(() => ({ value: 'http://localhost:3000' }));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin: origin.value, host: 'localhost:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('next/navigation', () => ({
  redirect: (address: string) => {
    throw new Error(`REDIRECT ${address}`);
  },
}));

const NOW = new Date('2026-06-15T16:00:00Z');
let db: TestDb;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  db = createSeededTestDb();
  origin.value = 'http://localhost:3000';
  vi.stubEnv('DATA_DIR', path.dirname(db.path));
});
afterEach(() => {
  cleanup();
  db.cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function signIn(role: 'admin' | 'member', visibility: 'household' | 'self' = 'household') {
  const id = insertTestUser(db.db, { name: 'Alex', username: 'alex', role });
  session.user = { id, name: 'Alex', username: 'alex', role, visibility };
  return id;
}

async function open() {
  const { default: SettingsPage } = await import('@/app/(app)/settings/page');
  render(await SettingsPage());
}

const group = (name: string) => within(screen.getByRole('region', { name }));
const names = (name: string) =>
  group(name)
    .getAllByRole('link')
    .map((link) => link.querySelector('span > span')?.textContent);

describe('Settings', () => {
  it('is three groups, one line per page', async () => {
    signIn('admin');
    await open();
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['You', 'Household', 'System']);
    expect(names('You')).toEqual(['Name and password', 'Two-step sign-in', 'What I am told about', 'Light or dark']);
    expect(names('Household')).toEqual(['People', 'Accounts', 'Categories', 'Remembered rules']);
    expect(names('System')).toEqual(['Backups', 'Email and Telegram', 'Advanced']);
  });

  it('says on each line how things stand', async () => {
    signIn('admin');
    insertTestUser(db.db, { name: 'Sam' });
    insertTestUser(db.db, { name: 'Riley', isActive: false });
    await open();
    expect(group('Household').getByRole('link', { name: /People/ }).textContent).toContain('2 people');
    expect(group('You').getByRole('link', { name: /Two-step sign-in/ }).textContent).toContain('Off');
    expect(group('System').getByRole('link', { name: /Backups/ }).textContent).toContain('None yet');
    expect(group('System').getByRole('link', { name: /Email and Telegram/ }).textContent).toContain('Not set up');
  });

  it('shows a member only the lines they can use', async () => {
    signIn('member');
    await open();
    expect(screen.queryByRole('region', { name: 'Household' })).toBeNull();
    const addresses = screen.getAllByRole('link').map((link) => link.getAttribute('href')!.split(/[#?]/)[0]);
    expect(new Set(addresses)).toEqual(new Set([PLACES.signIn.href, PLACES.notifications.href, '/settings/about']));
  });

  it('sends a self-only member Home', async () => {
    signIn('member', 'self');
    await expect(open()).rejects.toThrow(`REDIRECT ${PLACES.home.href}`);
  });
});

describe('Personal budgets', () => {
  const theSwitch = () => group('Household').getByRole<HTMLInputElement>('switch', { name: 'Personal budgets' });

  it('is one switch, off until somebody asks for it, that saves at once', async () => {
    signIn('admin');
    await open();
    expect(theSwitch().checked).toBe(false);
    fireEvent.click(theSwitch());
    await waitFor(() => expect(personalBudgetsOn()).toBe(true));
    expect(revalidatePath).toHaveBeenCalledWith(PLACES.budget.href);
    cleanup();

    await open();
    expect(theSwitch().checked).toBe(true);
    fireEvent.click(theSwitch());
    await waitFor(() => expect(personalBudgetsOn()).toBe(false));
  });

  it('goes back when the save is refused', async () => {
    signIn('admin');
    origin.value = 'http://elsewhere.example';
    await open();
    fireEvent.click(theSwitch());
    expect((await screen.findByRole('alert')).textContent).toBe('Cross-origin request rejected');
    expect(theSwitch().checked).toBe(false);
    expect(personalBudgetsOn()).toBe(false);
  });

  it('is an admin’s to turn, whatever a member sends', async () => {
    signIn('member');
    setPersonalBudgets(true);
    const { setPersonalBudgetsAction } = await import('@/app/(app)/settings/household-actions');
    await expect(setPersonalBudgetsAction(new FormData())).rejects.toThrow('REDIRECT /dashboard');
    expect(personalBudgetsOn()).toBe(true);
  });
});

describe('Advanced', () => {
  it('leads to bank sync, local AI, formats, sharing, updates, the audit log and about', async () => {
    signIn('admin');
    const { default: AdvancedPage } = await import('@/app/(app)/settings/advanced/page');
    render(await AdvancedPage());
    const links = within(screen.getByRole('list', { name: 'Advanced' })).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/settings/connections',
      '/settings/local-ai',
      '/settings/formats',
      '/settings/sharing',
      '/settings/updates',
      '/settings/audit',
      '/settings/about',
    ]);
    expect(screen.getByRole('link', { name: 'Back to Settings' }).getAttribute('href')).toBe('/settings');
  });

  it('is not a member’s to open', async () => {
    signIn('member');
    const { default: AdvancedPage } = await import('@/app/(app)/settings/advanced/page');
    await expect(AdvancedPage()).rejects.toThrow('REDIRECT /dashboard');
  });
});

describe('About', () => {
  it('opens for a member, with the version and the release notes', async () => {
    signIn('member');
    const { default: AboutPage } = await import('@/app/(app)/settings/about/page');
    render(await AboutPage());
    expect(screen.getByTestId('app-version').textContent).toMatch(/^v\d/);
    expect(screen.getByRole('link', { name: 'Back to Settings' })).toBeTruthy();
  });

  it('sends a self-only member Home', async () => {
    signIn('member', 'self');
    const { default: AboutPage } = await import('@/app/(app)/settings/about/page');
    await expect(AboutPage()).rejects.toThrow(`REDIRECT ${PLACES.home.href}`);
  });
});
