// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { insertTestAccount } from '../helpers/db';
import { household, type Household } from '../helpers/ledger';
import { buildSplitPersonFixture } from '../helpers/split-person-fixture';
import { recordLocalAiFailure, saveLocalAiConfig, turnOffLocalAi } from '@/lib/ai/config';
import type { SessionUser } from '@/lib/auth/session';
import type { Viewer } from '@/lib/auth/viewer';
import { commitImport } from '@/lib/import/commit';
import { computeRowHashes } from '@/lib/import/dedup';
import { recordSetAside } from '@/lib/import/set-aside';
import { createLoanFromTransaction } from '@/lib/loans';

let currentUser: SessionUser;
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => currentUser }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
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
  h = household();
  as(h.alex, 'Alex');
});
afterEach(() => {
  cleanup();
  h.t.cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const page = (address: string) =>
  TransactionsPage({ searchParams: Promise.resolve(Object.fromEntries(new URLSearchParams(address.split('?')[1] ?? ''))) });
const open = async (address = '/transactions') => render(<TransactionsLayout>{await page(address)}</TransactionsLayout>);

/** Everything the page hands the browser, whether or not it is drawn. */
const sent = (element: ReactElement) => JSON.stringify(element, (key, value) => (key.startsWith('_') || key === 'type' ? undefined : value));

/** The stores listed, from the top. */
const stores = () => [...document.querySelectorAll('tbody tr')].map((row) => row.querySelector('[data-store], .font-semibold')?.textContent);
const chips = () => within(screen.getByRole('list', { name: 'Filters' })).getAllByRole('link').map((chip) => chip.textContent);
const tabs = () =>
  within(screen.getByRole('navigation', { name: 'Transactions' }))
    .getAllByRole('link')
    .map((tab) => [tab.textContent, tab.getAttribute('href'), tab.getAttribute('aria-current')]);

const filed = (merchant: string, cents: number, category: string, over: Parameters<Household['add']>[2] = {}) =>
  h.add(merchant, cents, { categoryId: h.category(category), source: 'manual', ...over });

describe('which tab an address opens', () => {
  it('nothing asked for is Review while something waits, and All when nothing does', async () => {
    filed('CORNER BISTRO', -900, 'Restaurants');
    await open();
    expect(tabs()).toEqual([
      ['Review', '/transactions?review=1', null],
      ['All', '/transactions?tab=all', 'page'],
    ]);
    expect(stores()).toEqual(['CORNER BISTRO']);
    cleanup();

    h.add('MAPLE GROCER');
    await expect(page('/transactions')).rejects.toThrow('redirect /transactions?review=1');
    await open('/transactions?review=1');
    expect(tabs()).toMatchObject([['Review 1', '/transactions?review=1', 'page'], ['All', '/transactions?tab=all', null]]);
    expect(screen.queryByRole('table')).toBeNull();
    // Accept is the one filled button there, so Add is a plain one, and there is no list to search.
    expect(screen.queryByRole('button', { name: 'Filter' })).toBeNull();
    expect(screen.queryByLabelText('Search store, category or amount')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add' })).toBeTruthy();
  });

  it('any filter, search or sort means All, and so does its own address', async () => {
    h.add('MAPLE GROCER');
    for (const address of ['?tab=all', '?q=maple', '?person=unattributed', '?category=waiting', '?sort=amount', '?from=2026-03-01&to=2026-03-31', '?page=1']) {
      await open(`/transactions${address}`);
      expect(stores(), address).toEqual(['MAPLE GROCER']);
      cleanup();
    }
  });

  it('Review stays Review when the last one is filed, so its Undo is still there', async () => {
    await open('/transactions?review=1');
    expect(tabs()[0]?.[2]).toBe('page');
  });

  it('the count is every purchase waiting and every possible duplicate', async () => {
    h.add('MAPLE GROCER');
    h.add('CORNER BISTRO', -500, { categoryId: h.category('Restaurants'), source: 'bayes' });
    filed('FUEL STOP 12', -5_500, 'Gas');
    recordSetAside({
      accountId: h.account,
      importId: null,
      state: 'waiting',
      reason: 'possible_duplicate',
      origin: 'csv',
      date: '2026-03-09',
      amountCents: -1250,
      rawDescription: 'MAPLE GROCER 12',
      attributedUserId: null,
      dedupHash: 'one',
      externalId: null,
      hashVersion: 1,
      candidateTxnId: null,
      at: AT,
    });
    await open('/transactions?tab=all');
    expect(tabs()[0]?.[0]).toBe('Review 3');
  });

  it('a link from Budget has the way back, and still opens its list', async () => {
    filed('CORNER BISTRO', -900, 'Restaurants');
    await open(`/transactions?category=${h.category('Restaurants')}&via=budgets`);
    expect(screen.getByRole('link', { name: 'Back to Budget' }).getAttribute('href')).toBe('/budgets');
  });
});

describe('what a self-only member gets', () => {
  it('their own list at every address: no tabs, no Add, nothing to tick, nobody else', async () => {
    filed('MAPLE GROCER', -7_777, 'Groceries', { person: h.sam.id });
    filed('SNACK SHACK', -400, 'Restaurants', { person: h.riley.id });
    h.add('ARCADE', -300, { person: h.riley.id });
    as(h.riley, 'Riley');
    for (const address of ['', '?review=1', '?tab=all', `?person=${h.sam.id}`, '?via=budgets']) {
      const { container } = await open(`/transactions${address}`);
      expect(stores().sort(), address).toEqual(['ARCADE', 'SNACK SHACK']);
      expect(screen.queryByRole('navigation', { name: 'Transactions' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
      expect(screen.queryAllByRole('checkbox')).toEqual([]);
      expect(screen.queryByText(/Back to/)).toBeNull();
      cleanup();
      const everything = sent(await page(`/transactions${address}`)) + container.innerHTML;
      for (const other of ['Sam', 'Alex', 'MAPLE GROCER', '7777', '77.77']) expect(everything, `${address} ${other}`).not.toContain(other);
    }
  });

  it('a store in the address is read back as it came, and not looked up for them', async () => {
    h.rule('SQ BISTRO', 'exact', 'rename', { renameTo: 'Our Secret Place' });
    as(h.riley, 'Riley');
    expect(sent(await page('/transactions?store=SQ%20BISTRO'))).not.toContain('Our Secret Place');
  });

  it('only their share of a charge that is somebody else’s, with no way into it', async () => {
    const f = buildSplitPersonFixture();
    try {
      // The row keeps a name of its own, so only the link could give the loan away.
      f.t.sqlite.prepare("update transactions set display_description = 'Maple Grocer', display_source = 'manual' where id = ?").run(f.maple);
      createLoanFromTransaction({ txnId: f.maple, name: 'Boat loan', direction: 'owed' }, f.admin);
      as(f.self(f.sam), 'Sam');
      await open('/transactions?tab=all');
      expect(stores()).toEqual(['FUEL STOP 12', 'MAPLE GROCER']);
      expect(screen.queryByRole('button', { name: 'MAPLE GROCER' })).toBeNull();
      expect(screen.queryByRole('combobox', { name: 'Category for MAPLE GROCER' })).toBeNull();
      expect(screen.getByRole('row', { name: /MAPLE GROCER/ }).textContent).toContain('−$40.00');
      expect(screen.getByRole('row', { name: /MAPLE GROCER/ }).textContent).toContain('Dining');
      const everything = sent(await page(`/transactions?id=${f.maple}`));
      for (const hidden of ['Boat loan', '15000', '8000', 'Alex', 'Boat', '—']) expect(everything).not.toContain(hidden);
      expect(everything).toContain('"openId":null');
    } finally {
      f.t.cleanup();
    }
  });
});

describe('what the list shows', () => {
  it('a person’s share says what the whole charge was, and a split says so', async () => {
    const f = buildSplitPersonFixture();
    try {
      as(f.admin, 'Alex');
      await open(`/transactions?person=${f.sam}`);
      const row = screen.getByRole('row', { name: /MAPLE GROCER/ });
      expect(row.textContent).toContain('−$40.00of −$150.00');
      expect(row.textContent).toContain('Split');
      expect(chips()).toEqual(['Person: Sam']);
    } finally {
      f.t.cleanup();
    }
  });

  it('one import, one store, one kind, who filed it, or one transaction', async () => {
    const imported = commitImport({
      accountId: h.account,
      profileId: null,
      filename: 'march.csv',
      importedBy: h.alex.id,
      rows: computeRowHashes(h.account, [
        { rowIndex: 0, rawDate: '2026-03-08', date: '2026-03-08', rawDescription: 'FUEL STOP 12', amountCents: -6130, balanceCents: null, cells: [] },
      ]),
      errors: [],
      origin: 'csv',
      at: AT,
    });
    const bistro = filed('CORNER BISTRO', -900, 'Restaurants');
    filed('MAPLE GROCER', -4_217, 'Groceries', { source: 'rule' });
    h.add('TRANSFER 44', -20_000, { isTransfer: true });
    h.add('PAY', 200_000);
    const cases: [address: string, listed: string[], chip: string][] = [
      [`?import=${imported.importId}`, ['FUEL STOP 12'], 'Import: march.csv'],
      ['?store=CORNER%20BISTRO', ['CORNER BISTRO'], 'Store: CORNER BISTRO'],
      ['?kind=transfer', ['TRANSFER 44'], 'Kind: Transfers'],
      ['?kind=in', ['PAY'], 'Kind: Money in'],
      ['?spending=1&source=rule', ['MAPLE GROCER'], 'Kind: Spending'],
      ['?category=waiting&kind=spending', ['FUEL STOP 12'], 'Category: No category yet'],
      [`?id=${bistro}`, ['CORNER BISTRO'], 'Showing: One transaction'],
    ];
    for (const [address, listed, chip] of cases) {
      await open(`/transactions${address}`);
      expect(stores(), address).toEqual(listed);
      expect(chips(), address).toContain(chip);
      cleanup();
    }
  });

  it('a heading’s order, and a wrong word in the address is not asked for rather than an error', async () => {
    filed('B STORE', -900, 'Restaurants', { date: '2026-03-02' });
    filed('A STORE', -5_000, 'Gas', { date: '2026-03-05' });
    filed('C STORE', -100, 'Groceries', { date: '2026-03-08' });
    const cases: Record<string, string[]> = {
      '?tab=all': ['C STORE', 'A STORE', 'B STORE'],
      '?sort=store&dir=asc': ['A STORE', 'B STORE', 'C STORE'],
      '?sort=amount&dir=asc': ['A STORE', 'B STORE', 'C STORE'],
      '?sort=date&dir=asc': ['B STORE', 'A STORE', 'C STORE'],
      '?sort=nonsense&kind=x&source=x&category=x&account=-1&person=x&page=x&range=x': ['C STORE', 'A STORE', 'B STORE'],
    };
    for (const [address, listed] of Object.entries(cases)) {
      await open(`/transactions${address}`);
      expect(stores(), address).toEqual(listed);
      cleanup();
    }
  });

  it('an account that only holds a balance is no place to type one into, or to filter by', async () => {
    insertTestAccount(h.t.db, { name: 'The house', type: 'asset' });
    expect(sent(await page('/transactions?tab=all'))).not.toContain('The house');
  });

  it('says so when there is nothing, and what to do about it', async () => {
    await open();
    expect(screen.getByText('No transactions yet')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Import statements' }).getAttribute('href')).toBe('/import');
    cleanup();
    await open('/transactions?q=zebra');
    expect(screen.getByRole('link', { name: 'Clear filters' }).getAttribute('href')).toBe('/transactions?tab=all');
  });

  it('50 on a page, with the way on', async () => {
    for (let at = 0; at < 60; at += 1) filed(`STORE ${at}`, -100 - at, 'Groceries');
    await open('/transactions?sort=amount&dir=asc');
    expect(stores()).toHaveLength(50);
    expect(screen.getByText('Page 1 of 2')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Next' }).getAttribute('href')).toBe('/transactions?sort=amount&dir=asc&page=2&tab=all');
  });
});

describe('Ask in words', () => {
  const hands = async (address: string) => sent(await page(address)).includes('"ask":{');

  it('is in the filters of the All tab while the local AI can answer', async () => {
    filed('CORNER BISTRO', -900, 'Restaurants');
    expect(await hands('/transactions?tab=all')).toBe(false);
    saveLocalAiConfig({ baseUrl: 'http://192.168.1.50:11434/v1', model: 'test-model:1b', userId: h.alex.id, at: AT });
    expect(await hands('/transactions?tab=all')).toBe(true);
    as(h.riley, 'Riley');
    expect(await hands('/transactions')).toBe(true);
    recordLocalAiFailure(AT, 'Could not reach it.');
    expect(await hands('/transactions')).toBe(false);
    turnOffLocalAi({ userId: h.alex.id, at: AT });
    expect(await hands('/transactions')).toBe(false);
  });
});
