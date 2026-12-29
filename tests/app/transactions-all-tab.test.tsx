// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { insertTestAccount } from '../helpers/db';
import { household, type Household } from '../helpers/ledger';
import type { SessionUser } from '@/lib/auth/session';
import type { Viewer } from '@/lib/auth/viewer';
import { createWarrantyItem } from '@/lib/warranty/items';
import { createItemType } from '@/lib/warranty/types';

let currentUser: SessionUser;
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => currentUser }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => router,
}));

import TransactionsLayout from '@/app/(app)/transactions/layout';
import TransactionsPage from '@/app/(app)/transactions/page';

const AT = new Date('2026-03-10T14:00:00.000Z');
let h: Household;

const as = (viewer: Viewer, name: string) => {
  currentUser = { ...viewer, name, username: name.toLowerCase() };
};

beforeEach(() => {
  vi.useFakeTimers({ now: AT, toFake: ['Date'] });
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
  router.push.mockReset();
  router.replace.mockReset();
  h = household();
  as(h.alex, 'Alex');
});
afterEach(() => {
  cleanup();
  h.t.cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.location.hash = '';
});

const page = async (address: string) => (
  <TransactionsLayout>
    {await TransactionsPage({ searchParams: Promise.resolve(Object.fromEntries(new URLSearchParams(address))) })}
  </TransactionsLayout>
);

/** `again` is what the server sends after a save, or at another address. */
async function open(address = 'tab=all') {
  const view = render(await page(address));
  return { again: async (next = address) => view.rerender(await page(next)) };
}

const field = (name: string | RegExp) => screen.getByLabelText<HTMLSelectElement>(name);
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const pick = (name: string | RegExp, value: string | number) => fireEvent.change(field(name), { target: { value: String(value) } });
const row = (name: string | RegExp) => screen.getByRole('row', { name });
const tick = (...names: string[]) => names.forEach((name) => fireEvent.click(screen.getByRole('checkbox', { name: `Select ${name}` })));
const panel = () => screen.queryByRole('complementary', { name: /^(?!March|All dates)/ });
const note = () => document.querySelector('[role="status"].fixed, [role="status"].sr-only')?.textContent;

const filed = (merchant: string, cents: number, category: string, over: Parameters<Household['add']>[2] = {}) =>
  h.add(merchant, cents, { categoryId: h.category(category), source: 'manual', ...over });

describe('the list', () => {
  it('a press anywhere on a row opens it beside the list and moves the focus there; Close comes back to the row', async () => {
    filed('CORNER BISTRO', -5_250, 'Restaurants');
    filed('FUEL STOP 12', -6_130, 'Gas');
    await open();
    expect(screen.getByRole('complementary', { name: 'All dates' }).textContent).toContain('2 transactions listed');
    fireEvent.click(within(row(/CORNER BISTRO/)).getByText('−$52.50'));
    const opened = await screen.findByRole('complementary', { name: 'CORNER BISTRO' });
    expect(document.activeElement).toBe(opened);
    expect(button('CORNER BISTRO').getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByRole('complementary', { name: 'All dates' })).toBeNull();

    // Another row swaps what is open.
    press('FUEL STOP 12');
    expect(document.activeElement).toBe(await screen.findByRole('complementary', { name: 'FUEL STOP 12' }));
    press('Close');
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(button('FUEL STOP 12'));
  });

  it('picking a category or ticking a row does not open it', async () => {
    filed('CORNER BISTRO', -5_250, 'Restaurants');
    await open();
    fireEvent.click(field('Category for CORNER BISTRO'));
    tick('CORNER BISTRO');
    expect(panel()).toBeNull();
  });

  it('an address that names one transaction opens it', async () => {
    const id = filed('CORNER BISTRO', -5_250, 'Restaurants');
    await open(`id=${id}`);
    expect(await screen.findByLabelText('Note')).toBeTruthy();
    expect(screen.getByRole('complementary', { name: 'CORNER BISTRO' })).toBeTruthy();
  });

  it('is two lines a row on a phone: store and amount, then the category, account and day', async () => {
    filed('CORNER BISTRO', -5_250, 'Restaurants');
    h.add('MAPLE GROCER', -900);
    await open();
    const line = (name: RegExp) => {
      const cells = [...row(name).querySelectorAll('td')].map((cell) => ({
        text: cell.querySelector('span[class*="hidden"]')?.textContent ?? cell.textContent,
        at: /row-start-(\d)/.exec(cell.className)?.[1],
      }));
      return [1, 2].map((at) => cells.filter((cell) => cell.at === String(at)).map((cell) => cell.text));
    };
    expect(line(/CORNER BISTRO/)).toEqual([
      ['CORNER BISTRO', '−$52.50'],
      ['Mar 9', 'Restaurants, Chequing'],
    ]);
    expect(line(/MAPLE GROCER/)[1]).toEqual(['Mar 9', 'Needs a category, Chequing']);
  });

  it('sorts by its headings: pressing one again turns it round', async () => {
    filed('CORNER BISTRO', -5_250, 'Restaurants');
    const heading = (name: string) => screen.getByRole('columnheader', { name: new RegExp(`^${name}`) });
    const order = (name: string) => [heading(name).getAttribute('aria-sort'), within(heading(name)).getByRole('link').getAttribute('href')];
    const { again } = await open('q=bistro');
    expect(order('Date')).toEqual(['descending', '/transactions?q=bistro&sort=date&dir=asc']);
    expect(order('Store')).toEqual(['none', '/transactions?q=bistro&sort=store&dir=asc']);
    await again('q=bistro&sort=store&dir=asc&page=1');
    expect(order('Store')).toEqual(['ascending', '/transactions?q=bistro&sort=store&dir=desc']);
    expect(order('Date')).toEqual(['none', '/transactions?q=bistro']);
    for (const name of ['Account', 'Amount', 'Category']) expect(order(name)[0]).toBe('none');
  });

  it('a category saves in the list, says so, and Undo brings the old one back', async () => {
    const id = filed('CORNER BISTRO', -5_250, 'Restaurants');
    const { again } = await open();
    pick('Category for CORNER BISTRO', h.category('Gifts'));
    expect(field('Category for CORNER BISTRO').value).toBe(String(h.category('Gifts')));
    await screen.findByText('CORNER BISTRO is under Gifts now.');
    expect(h.row(id).categoryId).toBe(h.category('Gifts'));
    await again();
    press('Undo');
    await screen.findByText('Undone');
    await again();
    expect(field('Category for CORNER BISTRO').value).toBe(String(h.category('Restaurants')));
  });

  it('one waiting in Review asks for its category, guess or no guess, and answering it teaches the store', async () => {
    const id = h.add('CORNER BISTRO', -5_250, { categoryId: h.category('Gifts'), source: 'bayes' });
    await open();
    expect(field('Category for CORNER BISTRO').value).toBe('');
    expect(within(field('Category for CORNER BISTRO')).getAllByRole('option')[0]?.textContent).toBe('Needs a category');
    pick('Category for CORNER BISTRO', h.category('Restaurants'));
    await screen.findByText('CORNER BISTRO is under Restaurants now.');
    expect(h.row(id)).toMatchObject({ categoryId: h.category('Restaurants'), source: 'manual' });
    expect(h.memories()).toMatchObject([{ pattern: 'CORNER BISTRO', kind: 'category', categoryId: h.category('Restaurants') }]);
  });

  it('a refused category goes back to what it was, and says why', async () => {
    const id = filed('CORNER BISTRO', -5_250, 'Restaurants');
    await open();
    h.t.sqlite.prepare('delete from transactions where id = ?').run(id);
    pick('Category for CORNER BISTRO', h.category('Gifts'));
    await screen.findByText('That transaction no longer exists.');
    expect(field('Category for CORNER BISTRO').value).toBe(String(h.category('Restaurants')));
  });

  it('follows what the open panel changes, and says what was deleted', async () => {
    filed('CORNER BISTRO', -5_250, 'Restaurants');
    const { again } = await open();
    press('CORNER BISTRO');
    await screen.findByLabelText('Note');
    press('More for CORNER BISTRO');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete…' }));
    press('Delete');
    await screen.findByText('CORNER BISTRO deleted.');
    await again();
    expect(screen.getByText('No transactions yet')).toBeTruthy();
    expect(panel()).toBeNull();
  });
});

describe('filters and search', () => {
  const sheet = () => screen.getByRole('dialog', { name: 'Filter' });

  it('one Filter button holds every filter, and the order on a phone; each choice applies at once', async () => {
    filed('CORNER BISTRO', -5_250, 'Restaurants');
    const { again } = await open('q=bistro');
    button('Filter').focus();
    press('Filter');
    expect([...sheet().querySelectorAll('label')].map((one) => one.textContent)).toEqual(
      ['Account', 'Category', 'Person', 'Dates', 'Kind', 'Filed by', 'Sort'].map((name) => expect.stringContaining(name)),
    );
    const choices: [name: string, value: string | number, address: string][] = [
      ['Account', h.account, `q=bistro&account=${h.account}`],
      ['Category', 'waiting', 'q=bistro&category=waiting'],
      ['Person', h.sam.id, `q=bistro&person=${h.sam.id}`],
      ['Dates', 'last_month', 'q=bistro&range=last_month'],
      ['Kind', 'transfer', 'q=bistro&kind=transfer'],
      ['Filed by', 'manual', 'q=bistro&source=manual'],
      ['Sort', 'amount:asc', 'q=bistro&sort=amount&dir=asc'],
    ];
    for (const [name, value, address] of choices) {
      fireEvent.change(within(sheet()).getByLabelText(name), { target: { value: String(value) } });
      expect(router.push, name).toHaveBeenLastCalledWith(`/transactions?${address}`, { scroll: false });
    }
    expect(within(sheet()).getByRole('button', { name: 'Clear' })).toHaveProperty('disabled', true);
    await again('q=bistro&source=rule');
    expect(within(sheet()).getByLabelText<HTMLSelectElement>('Filed by').value).toBe('rule');
    expect(within(sheet()).getByRole('button', { name: 'Show 0' })).toBeTruthy();
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Clear' }));
    expect(router.push).toHaveBeenLastCalledWith('/transactions?q=bistro', { scroll: false });
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Show 0' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button('Filter (1)'));
  });

  it('dates of my own wait for both of them', async () => {
    await open();
    press('Filter');
    pick('Dates', 'custom');
    expect(router.push).not.toHaveBeenCalled();
    fireEvent.change(field('From'), { target: { value: '2026-02-01' } });
    fireEvent.change(field('To'), { target: { value: '2026-02-14' } });
    press('Use dates');
    expect(router.push).toHaveBeenLastCalledWith('/transactions?range=custom&from=2026-02-01&to=2026-02-14', { scroll: false });
  });

  it('every filter that is on has a chip that takes it off', async () => {
    filed('CORNER BISTRO', -5_250, 'Restaurants', { person: h.sam.id });
    const chips = () => within(screen.getByRole('list', { name: 'Filters' })).getAllByRole('link').map((one) => [one.textContent, one.getAttribute('href')]);
    const { again } = await open(`q=bistro&person=${h.sam.id}&range=custom&from=2026-03-01&to=2026-03-31&sort=amount&dir=asc`);
    expect(button('Filter (2)')).toBeTruthy();
    expect(chips()).toEqual([
      ['Person: Sam', '/transactions?q=bistro&range=custom&from=2026-03-01&to=2026-03-31&sort=amount&dir=asc'],
      ['Dates: March 2026', `/transactions?q=bistro&person=${h.sam.id}&sort=amount&dir=asc`],
      ['Clear all', '/transactions?q=bistro&sort=amount&dir=asc'],
    ]);
    expect(screen.getByRole('link', { name: 'Person: Sam, remove this filter' })).toBeTruthy();
    await again('q=bistro');
    expect(screen.queryByRole('list', { name: 'Filters' })).toBeNull();
  });

  it('searches as it is typed, at once on Enter, and keeps what is typed while the list catches up', async () => {
    vi.useFakeTimers({ now: AT });
    const { again } = await open('account=1');
    const box = field('Search store, category or amount');
    fireEvent.change(box, { target: { value: 'bis' } });
    expect(router.replace).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(300));
    expect(router.replace).toHaveBeenLastCalledWith('/transactions?q=bis&account=1', { scroll: false });
    fireEvent.change(box, { target: { value: 'bistro' } });
    await act(() => again('q=bis&account=1'));
    expect(box.value).toBe('bistro');
    fireEvent.submit(screen.getByRole('search'));
    expect(router.replace).toHaveBeenLastCalledWith('/transactions?q=bistro&account=1', { scroll: false });
    await act(() => again('q=bistro&account=1'));
    // Cleared by something else on the page.
    await act(() => again('tab=all'));
    expect(box.value).toBe('');
    // A link about a store only searched stores. What a person types is searched everywhere.
    await act(() => again('q=GAS&by=store'));
    expect(box.value).toBe('GAS');
    fireEvent.change(box, { target: { value: 'gas b' } });
    fireEvent.submit(screen.getByRole('search'));
    expect(router.replace).toHaveBeenLastCalledWith('/transactions?q=gas+b', { scroll: false });
  });
});

describe('many at once', () => {
  function three() {
    const ids = [filed('CORNER BISTRO', -5_250, 'Restaurants'), filed('FUEL STOP 12', -6_130, 'Gas'), h.add('MAPLE GROCER', -900)];
    return { ids, rows: () => ids.map((id) => h.row(id)) };
  }

  it('category, next time and person go on together with Apply, and one Undo takes all of it back', async () => {
    const { ids, rows } = three();
    const before = h.state();
    await open();
    expect(screen.queryByRole('group', { name: 'Ticked transactions' })).toBeNull();
    tick('CORNER BISTRO', 'FUEL STOP 12');
    expect(screen.getByText('2 selected')).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Select all on this page' }).indeterminate).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }));
    expect(screen.getByText('3 selected')).toBeTruthy();

    press('Apply');
    expect(h.state()).toEqual(before);
    // There is no category to file under yet, so only asking can be chosen.
    const next = 'Next time, for their stores';
    expect(within(field(next)).getAllByRole('option').map((one) => one.textContent)).toEqual(['Next time', 'Ask me']);
    pick('Category for the ticked ones', h.category('Gifts'));
    pick(next, 'file');
    pick('Person for the ticked ones', h.sam.id);
    expect(h.state()).toEqual(before);
    press('Apply');
    await waitFor(() => expect(note()).toContain('Undo'));
    expect(rows()).toMatchObject(ids.map(() => ({ categoryId: h.category('Gifts'), person: h.sam.id })));
    expect(h.memories().map((one) => [one.pattern, one.categoryId])).toEqual(
      ['CORNER BISTRO', 'FUEL STOP 12', 'MAPLE GROCER'].map((store) => [store, h.category('Gifts')]),
    );
    expect(screen.queryByRole('group', { name: 'Ticked transactions' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('group', { name: 'All transactions' }));
    press('Undo');
    await screen.findByText('Undone');
    expect(h.state()).toMatchObject({ rows: before.rows, rules: before.rules });
  });

  it('More marks them as a transfer, ties them to a loan or puts a note on them', async () => {
    const { rows } = three();
    createWarrantyItem({
      name: 'Car loan',
      vendor: null,
      model: null,
      serial: null,
      purchaseDate: '2026-01-05',
      warrantyMonths: null,
      isLifetime: false,
      priceCents: null,
      transactionId: null,
      typeId: createItemType('Loans', 'loan').id,
      notes: null,
      ownerUserId: h.alex.id,
      currentBalanceCents: 500_000,
    });
    const { again } = await open();
    const more = async (item: string) => {
      tick('CORNER BISTRO', 'FUEL STOP 12');
      press('More for the ticked ones');
      fireEvent.click(await screen.findByRole('menuitem', { name: item }));
    };
    const undoes = async () => {
      press('Undo');
      await screen.findByText('Undone');
      await again();
    };
    await more('Mark as transfer');
    await waitFor(() => expect(rows().map((one) => one.isTransfer)).toEqual([1, 1, 0]));
    await waitFor(() => expect(note()).toContain('Undo'));
    await undoes();
    await more('Tie to a loan…');
    press('Tie to it');
    await waitFor(() => expect(note()).toContain('Undo'));
    const balance = () => h.t.sqlite.prepare('select current_balance_cents as c from warranty_items').get();
    expect(balance()).toEqual({ c: 500_000 - 5_250 - 6_130 });
    await undoes();
    expect(balance()).toEqual({ c: 500_000 });
    await more('Add a note…');
    fireEvent.change(field('Note'), { target: { value: 'road trip' } });
    press('Save note');
    await waitFor(() => expect(rows().map((one) => one.notes)).toEqual(['road trip', 'road trip', null]));
  });

  it('says why nothing was changed and keeps the ticks; Cancel lets go of them', async () => {
    filed('CORNER BISTRO', -5_250, 'Restaurants', { person: h.sam.id });
    await open();
    tick('CORNER BISTRO');
    pick('Person for the ticked ones', h.sam.id);
    press('Apply');
    expect((await screen.findByRole('alert')).textContent).toBe('Nothing was changed.');
    expect(screen.getByText('1 selected')).toBeTruthy();
    press('Cancel');
    expect(screen.queryByText('1 selected')).toBeNull();
  });

  it('another list starts with nothing ticked and nothing open', async () => {
    three();
    const { again } = await open();
    press('CORNER BISTRO');
    await screen.findByLabelText('Note');
    tick('CORNER BISTRO');
    await again('kind=spending');
    expect(screen.queryByText('1 selected')).toBeNull();
    expect(panel()).toBeNull();
  });
});

describe('adding one', () => {
  it('Add goes to the import page or opens the form, and a typed one can be taken back', async () => {
    await open();
    press('Add');
    expect((await screen.findByRole('menuitem', { name: 'Import statements' })).getAttribute('href')).toBe('/import');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Type one in' }));
    fireEvent.change(field('Store or name'), { target: { value: 'Farm stand' } });
    fireEvent.change(field(/^Amount/), { target: { value: '12.50' } });
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Type one in' })).getByRole('button', { name: 'Add' }));
    await screen.findByText('Farm stand added.');
    const count = () => (h.t.sqlite.prepare('select count(*) as c from transactions').get() as { c: number }).c;
    expect(count()).toBe(1);
    press('Undo');
    await screen.findByText('Undone');
    expect(count()).toBe(0);
  });

  it('opens at once from the phone’s home-screen shortcut, once', async () => {
    window.location.hash = '#quick-add';
    await open();
    expect(screen.getByRole('dialog', { name: 'Type one in' })).toBeTruthy();
    expect(window.location.hash).toBe('');
  });

  it('has no property or investment account to choose', async () => {
    insertTestAccount(h.t.db, { name: 'The house', type: 'asset' });
    window.location.hash = '#quick-add';
    await open();
    expect(within(field('Account')).getAllByRole('option').map((one) => one.textContent)).toEqual(['My cash', 'Chequing']);
  });
});
