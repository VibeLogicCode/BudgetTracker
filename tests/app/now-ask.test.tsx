// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { revalidatePath } from 'next/cache';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DashboardPage from '@/app/(app)/dashboard/page';
import RememberedRulesPage from '@/app/(app)/settings/merchant-rules/page';
import { seenSwitchedAction } from '@/app/(app)/settings/merchant-rules/store-actions';
import type { SessionUser } from '@/lib/auth/session';
import { buildContext } from '@/lib/categorize/engine';
import { setNextTime, switchedStores, switchToAsk } from '@/lib/categorize/next-time';
import { PLACES } from '@/lib/places';
import { insertTestUser } from '../helpers/db';
import { moneyFixture, type MoneyFixture } from '../helpers/money-fixture';

/**
 * Home names the stores the app made ask, once: "See them" opens Remembered rules with those first,
 * and seeing the list clears the line. Now is noon on 2026-12-28.
 */
const NOW = new Date('2026-12-28T17:00:00.000Z');
const SWITCHED_AT = new Date('2026-12-28T16:00:00.000Z');

let user: SessionUser;
let origin: string;
vi.mock('@/lib/auth/session', () => ({
  requireUser: async () => user,
  requireAdmin: async () => {
    if (user.role !== 'admin') throw new Error('REDIRECT /dashboard');
    return user;
  },
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin, host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => '/dashboard' }));

let s: MoneyFixture;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  origin = 'http://nas.local:3000';
  s = moneyFixture();
  user = { id: s.alex, name: 'Alex', username: 'alex', role: 'admin', visibility: 'household' };
  for (const store of ['LAKE OUTFITTERS', 'NORTH MARKET']) s.row({ merchant: store, date: '2026-12-08', cents: -4200, category: 'Shopping' });
  asks('OLD CORNER');
});
afterEach(() => {
  cleanup();
  s.cleanup();
  vi.useRealTimers();
});

/** A person made this one ask, so it is never news. */
const asks = (merchant: string) => setNextTime({ viewer: s.household, normalizedMerchant: merchant, nextTime: { mode: 'ask' }, at: SWITCHED_AT });
const switched = (key: string, at = SWITCHED_AT) => switchToAsk({ key, fromCategoryId: s.cat('Shopping'), at }, buildContext());

/** What the server sends for the page, which is also all that a prefetch asks for. */
const rulesPage = (params: Record<string, string> = {}) => RememberedRulesPage({ searchParams: Promise.resolve(params) });
async function open(params: Record<string, string> = {}) {
  cleanup();
  const element = await rulesPage(params);
  await act(async () => {
    render(element);
  });
}
async function homeLine(): Promise<HTMLElement | null> {
  cleanup();
  render(await DashboardPage({ searchParams: Promise.resolve({}) }));
  return screen.queryByText(/now asks? each time/i);
}
const headings = () => screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
const group = (name: string) => within(screen.getByRole('region', { name }));
const stores = (name: string) => group(name).getAllByRole('combobox').map((select) => select.getAttribute('aria-label'));

describe('stores that now ask, from Home to the list', () => {
  it('clears the line once the list has been seen, and keeps the stores among those that ask', async () => {
    switched('LAKE OUTFITTERS');
    switched('NORTH MARKET');
    expect((await homeLine())?.textContent).toBe('2 stores now ask each time');
    expect(screen.getByRole('link', { name: /See them/ }).getAttribute('href')).toBe(PLACES.rules.href);

    await open();
    expect(headings().slice(0, 2)).toEqual(['Now ask each time', 'Stores that ask']);
    expect(stores('Now ask each time')).toEqual(['Next time for LAKE OUTFITTERS', 'Next time for NORTH MARKET']);
    expect(group('Now ask each time').getAllByText(/Filed as Shopping before/)).toHaveLength(2);
    expect(stores('Stores that ask')).toEqual(['Next time for OLD CORNER']);
    await waitFor(() => expect(switchedStores(s.household)).toEqual([]));
    expect(revalidatePath).toHaveBeenCalledWith(PLACES.home.href);

    expect(await homeLine()).toBeNull();
    await open();
    expect(headings()[0]).toBe('Stores that ask');
    expect(stores('Stores that ask')).toEqual(['Next time for LAKE OUTFITTERS', 'Next time for NORTH MARKET', 'Next time for OLD CORNER']);
  });

  it('is not cleared by a prefetch, which draws the page and shows it to nobody', async () => {
    switched('LAKE OUTFITTERS');
    await rulesPage();
    await act(async () => undefined);
    expect((await homeLine())?.textContent).toBe('LAKE OUTFITTERS now asks each time');
  });

  it('keeps the group while the page is open, though its own answer draws the page again', async () => {
    switched('LAKE OUTFITTERS');
    const view = render(await rulesPage());
    await waitFor(() => expect(switchedStores(s.household)).toEqual([]));
    view.rerender(await rulesPage());
    expect(headings()[0]).toBe('Now ask each time');

    // Answered, it is one of the stores filed for you like any other.
    fireEvent.change(screen.getByLabelText('Next time for LAKE OUTFITTERS'), { target: { value: String(s.cat('Shopping')) } });
    await screen.findByRole('button', { name: 'Undo' });
    view.rerender(await rulesPage());
    expect(headings().slice(0, 2)).toEqual(['Stores that ask', 'Stores filed for you']);
    expect(stores('Stores filed for you')).toEqual(['Next time for LAKE OUTFITTERS']);
  });

  it('is not cleared by a link to one other rule, until the whole list is shown', async () => {
    switched('LAKE OUTFITTERS');
    await open({ q: 'OLD CORNER' });
    expect(headings()).toEqual(['Stores that ask']);
    expect(switchedStores(s.household)).toHaveLength(1);

    fireEvent.change(screen.getByLabelText('Find a store or a rule'), { target: { value: '' } });
    expect(headings()[0]).toBe('Now ask each time');
    await waitFor(() => expect(switchedStores(s.household)).toEqual([]));
  });

  it('keeps the line for a store that started to ask after the list was drawn', async () => {
    switched('LAKE OUTFITTERS');
    const drawn = await rulesPage();
    switched('NORTH MARKET');
    await act(async () => {
      render(drawn);
    });
    expect(switchedStores(s.household)).toHaveLength(2);
    await open();
    await waitFor(() => expect(switchedStores(s.household)).toEqual([]));
  });
});

describe('who gets the line', () => {
  it('is an admin, each their own, because only an admin can open the list', async () => {
    switched('LAKE OUTFITTERS');
    const riley = insertTestUser(s.db, { name: 'Riley', username: 'riley', role: 'admin' });
    await open();
    await waitFor(() => expect(switchedStores(s.household)).toEqual([]));
    user = { ...user, id: riley, name: 'Riley', username: 'riley' };
    expect(await homeLine()).not.toBeNull();

    user = { id: s.sam, name: 'Sam', username: 'sam', role: 'member', visibility: 'household' };
    expect(await homeLine()).toBeNull();
    await expect(rulesPage()).rejects.toThrow('REDIRECT /dashboard');
  });

  it('clears nothing for a request from another site, from a member, or with a wrong list', async () => {
    switched('LAKE OUTFITTERS');
    origin = 'http://elsewhere.example';
    await seenSwitchedAction(['LAKE OUTFITTERS']);
    origin = 'http://nas.local:3000';
    await seenSwitchedAction([]);
    await seenSwitchedAction('LAKE OUTFITTERS' as unknown as string[]);
    expect(switchedStores(s.household)).toHaveLength(1);

    user = { id: s.sam, name: 'Sam', username: 'sam', role: 'member', visibility: 'household' };
    await expect(seenSwitchedAction(['LAKE OUTFITTERS'])).rejects.toThrow('REDIRECT /dashboard');
  });
});
