// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { SESSION_COOKIE_NAME, createSession } from '@/lib/auth/session';
import { createUser, findUserById, setUserVisibility } from '@/lib/auth/users';
import { deviceName } from '@/app/(app)/settings/sign-in/device-name';
import { TwoStep } from '@/app/(app)/settings/sign-in/two-step';
import { createTestDb, type TestDb } from '../helpers/db';

// The real session code against a real database: the one thing that must never reach this page is
// the token behind the cookie, and a stubbed session list could not show it leaking.
const cookieJar = new Map<string, string>();
const origin = vi.hoisted(() => ({ value: 'http://localhost:3000' }));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (cookieJar.has(name) ? { value: cookieJar.get(name)! } : undefined) }),
  headers: async () => new Headers({ origin: origin.value, host: 'localhost:3000' }),
}));
vi.mock('next/cache', () => ({ revalidatePath }));

const PASSWORD = 'correct horse battery';
const CHROME_ON_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
let db: TestDb;

beforeEach(() => {
  db = createTestDb();
  origin.value = 'http://localhost:3000';
});
afterEach(() => {
  cleanup();
  db.cleanup();
  cookieJar.clear();
  delete process.env.TRUST_PROXY;
});

async function signIn(name = 'Alex', userAgent = CHROME_ON_WINDOWS) {
  const user = await createUser({ name, username: name.toLowerCase(), password: PASSWORD, role: 'member' });
  const mine = createSession(user.id, { userAgent, ip: '203.0.113.9' });
  cookieJar.set(SESSION_COOKIE_NAME, mine.token);
  return { id: user.id, token: mine.token };
}

async function open() {
  const { default: SignInPage } = await import('@/app/(app)/settings/sign-in/page');
  return render(await SignInPage());
}

describe('Name and password', () => {
  it('holds the name, the password, two-step sign-in, light or dark and the devices', async () => {
    await signIn();
    await open();
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('Alex');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Password',
      'Two-step sign-in',
      'Light or dark',
      'Signed-in devices',
    ]);
  });

  it('light or dark is three choices in words', async () => {
    await signIn();
    await open();
    const choices = within(screen.getByRole('group', { name: 'Light or dark' }));
    expect(choices.getAllByRole('button').map((button) => button.textContent)).toEqual(['Light', 'Dark', 'Device']);
    fireEvent.click(choices.getByRole('button', { name: 'Dark' }));
    expect(choices.getByRole('button', { name: 'Dark' }).getAttribute('aria-pressed')).toBe('true');
    expect(choices.getByRole('button', { name: 'Device' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('opens for a self-only member, who may read their name but not change it', async () => {
    const { id } = await signIn('Riley');
    setUserVisibility(id, 'self');
    await open();
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
    expect(screen.getByText('Riley')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Back to Settings' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Change password' })).toBeTruthy();
  });

  it('has one filled button', async () => {
    await signIn();
    const { container } = await open();
    expect([...container.querySelectorAll('.btn--primary')].map((button) => button.textContent)).toEqual(['Change password']);
  });
});

describe('changing a name', () => {
  const form = (name: string) => {
    const data = new FormData();
    data.set('name', name);
    return data;
  };

  it('saves the trimmed name and redraws every page, since the menu shows it', async () => {
    const { id } = await signIn();
    const { changeNameAction } = await import('@/app/(app)/settings/actions');
    expect(await changeNameAction({}, form('  Sam  '))).toEqual({ message: 'Saved.' });
    expect(findUserById(id)?.name).toBe('Sam');
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout');
  });

  it('refuses an empty name, another site, and a self-only member', async () => {
    const { id } = await signIn();
    const { changeNameAction } = await import('@/app/(app)/settings/actions');
    expect((await changeNameAction({}, form('  '))).error).toBe('Name is required');
    origin.value = 'http://elsewhere.example';
    expect((await changeNameAction({}, form('Sam'))).error).toBe('Cross-origin request rejected');
    origin.value = 'http://localhost:3000';
    setUserVisibility(id, 'self');
    expect((await changeNameAction({}, form('Sam'))).error).toBe(SELF_ONLY_ERROR);
    expect(findUserById(id)?.name).toBe('Alex');
  });
});

describe('Two-step sign-in', () => {
  it('turning it off asks for the password and a current code, and says who can help without one', () => {
    const { container } = render(<TwoStep enabled codesLeft={6} />);
    const password = container.querySelector<HTMLInputElement>('input[name="currentPassword"]');
    const code = container.querySelector<HTMLInputElement>('input[name="currentCode"]');
    expect(password?.required).toBe(true);
    expect(code?.required).toBe(true);
    expect(code?.getAttribute('autocomplete')).toBe('one-time-code');
    expect(container.textContent).toContain('6 recovery codes left');
    expect(container.textContent).toMatch(/Ask an admin to reset it under People/);
  });
});

describe('Signed-in devices', () => {
  it('lists the person’s own devices, marks this one, and never shows the token', async () => {
    const { id, token } = await signIn();
    createSession(id, { userAgent: 'An old laptop', ip: '198.51.100.4' });
    const other = await createUser({ name: 'Sam', username: 'sam', password: PASSWORD, role: 'member' });
    createSession(other.id, { userAgent: 'Someone else’s tablet' });

    const { container } = await open();
    const devices = within(screen.getByRole('region', { name: 'Signed-in devices' }));
    expect(devices.getAllByRole('listitem')).toHaveLength(2);
    expect(devices.getByText('Chrome on Windows', { exact: false }).textContent).toContain('This device');
    expect(devices.getByRole('button', { name: 'Sign out An old laptop' })).toBeTruthy();
    expect(devices.getByRole('button', { name: 'Sign out this device' })).toBeTruthy();
    expect(devices.getByRole('button', { name: 'Sign out everywhere' })).toBeTruthy();
    expect(container.innerHTML).not.toContain('tablet');
    expect(container.innerHTML).not.toContain(token);
  });

  it('shows an address only when the proxy in front of the app can be trusted', async () => {
    await signIn();
    expect((await open()).container.innerHTML).not.toContain('203.0.113.9');
    cleanup();
    process.env.TRUST_PROXY = 'true';
    expect((await open()).container.innerHTML).toContain('203.0.113.9');
  });

  it.each([
    [CHROME_ON_WINDOWS, 'Chrome on Windows'],
    [`${CHROME_ON_WINDOWS} Edg/140.0.0.0`, 'Edge on Windows'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile/15E148 Safari/604.1', 'Safari on iPhone'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', 'Firefox on Linux'],
    ['curl/8.0', 'curl/8.0'],
    [null, 'Unknown device'],
  ])('names a device in plain words: %s', (userAgent, name) => {
    expect(deviceName(userAgent)).toBe(name);
  });
});
