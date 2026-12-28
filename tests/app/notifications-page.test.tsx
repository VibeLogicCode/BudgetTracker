// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { SESSION_COOKIE_NAME, createSession } from '@/lib/auth/session';
import { createUser, setUserVisibility } from '@/lib/auth/users';
import { saveEmailTarget } from '@/lib/notify/config';
import { createTestDb, type TestDb } from '../helpers/db';

const cookieJar = new Map<string, string>();
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (cookieJar.has(name) ? { value: cookieJar.get(name)! } : undefined) }),
  headers: async () => new Headers(),
}));
vi.mock('next/navigation', () => ({
  redirect: (href: string) => {
    throw new Error(`redirected to ${href}`);
  },
}));

let db: TestDb;
beforeEach(() => {
  db = createTestDb();
});
afterEach(() => {
  cleanup();
  db.cleanup();
  cookieJar.clear();
});

async function signIn(role: 'admin' | 'member') {
  const user = await createUser({ name: 'Alex', username: 'alex', password: 'correct horse battery', role });
  cookieJar.set(SESSION_COOKIE_NAME, createSession(user.id, { userAgent: 'test', ip: '203.0.113.9' }).token);
  return user.id;
}

async function open(tab?: string) {
  const { default: Page } = await import('@/app/(app)/settings/notifications/page');
  return render(await Page({ searchParams: Promise.resolve(tab ? { tab } : {}) }));
}

const views = () =>
  within(screen.getByRole('navigation', { name: 'What I am told about' }))
    .getAllByRole('link')
    .map((link) => link.textContent);

describe('What I am told about', () => {
  it('opens on what and when, with a way to send a summary now', async () => {
    const id = await signIn('admin');
    saveEmailTarget({ userId: id, destination: 'alex@example.com', enabled: true });
    await open();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('What I am told about');
    expect(screen.getByRole('heading', { name: 'Tell me when' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send me a summary now' })).toBeTruthy();
    expect(views()).toEqual(['What and when', 'Email', 'Telegram', 'Family channel', 'Sent']);
  });

  it('gives a member no family view, not even by address', async () => {
    await signIn('member');
    await open('family');
    expect(views()).toEqual(['What and when', 'Email', 'Telegram', 'Sent']);
    expect(screen.queryByRole('heading', { name: 'Family Telegram' })).toBeNull();
  });

  it('offers no summary while there is nowhere to send one', async () => {
    await signIn('admin');
    await open();
    expect(screen.queryByRole('button', { name: 'Send me a summary now' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Set up email' })).toBeTruthy();
  });

  it('sends a member who sees only their own things Home', async () => {
    const id = await signIn('member');
    setUserVisibility(id, 'self');
    await expect(open()).rejects.toThrow('redirected to /dashboard');
  });
});
