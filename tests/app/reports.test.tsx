// @vitest-environment jsdom
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createAccount } from '@/lib/accounts';
import { createUser } from '@/lib/auth/users';
import type { Viewer } from '@/lib/auth/viewer';
import { resolveRange } from '@/lib/date-range';
import { cashflowTrend } from '@/lib/reports';
import { saveSavingsTarget, savingsProgress } from '@/lib/savings-target';
import { setTransactionSplits } from '@/lib/splits';
import { createManualTransaction } from '@/lib/transactions';
import { cashflowMonths } from '@/app/(app)/reports/in-and-out';
import { createSeededTestDb, categoryIdByName, type TestDb } from '../helpers/db';

vi.useFakeTimers({ now: new Date('2026-03-18T16:00:00.000Z'), toFake: ['Date'] });
afterAll(() => vi.useRealTimers());

// recharts' ResponsiveContainer needs ResizeObserver, which jsdom does not provide.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub;

const currentUser = vi.hoisted(() => ({
  value: {
    id: 0,
    name: '',
    username: '',
    role: 'admin' as 'admin' | 'member',
    visibility: 'household' as 'household' | 'self',
  },
}));
const router = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ requireUser: async () => currentUser.value }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  useRouter: () => router,
}));

let t: TestDb | null = null;
afterEach(() => {
  cleanup();
  router.push.mockClear();
  t?.cleanup();
  t = null;
});

async function seed() {
  t = createSeededTestDb();
  const alex = await createUser({ name: 'Alex', username: 'alex', password: 'correct horse battery', role: 'admin' });
  const sam = await createUser({ name: 'Sam', username: 'sam', password: 'correct horse battery', role: 'member' });
  const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: alex.id });
  const groceries = categoryIdByName(t.db, 'Groceries');
  const add = (date: string, amountCents: number, categoryId: number | null, person: number, description: string) =>
    createManualTransaction({ accountId, date, description, amountCents, categoryId, attributedUserId: person, userId: alex.id, actorRole: 'admin' });
  add('2026-03-02', -5000, groceries, alex.id, 'MAPLE GROCER');
  add('2026-03-03', -1200, null, sam.id, 'CORNER SHOP');
  add('2026-03-04', 250000, categoryIdByName(t.db, 'Salary'), alex.id, 'PAYROLL');
  add('2025-03-04', -4000, groceries, alex.id, 'MAPLE GROCER');
  return { alex, sam, accountId, groceries, add };
}

async function renderPage(
  user: { id: number; name: string },
  params: Record<string, string> = {},
  role: 'admin' | 'member' = 'admin',
  visibility: 'household' | 'self' = 'household',
) {
  currentUser.value = { id: user.id, name: user.name, username: user.name.toLowerCase(), role, visibility };
  const { default: ReportsPage } = await import('@/app/(app)/reports/page');
  return render(await ReportsPage({ searchParams: Promise.resolve(params) }));
}

const card = (name: string) => screen.getByRole('region', { name });
const hrefs = (root: ParentNode) => [...root.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '');

describe('ReportsPage', () => {
  it('has exactly five cards, in order, with range, person and export at the top', async () => {
    const { alex } = await seed();
    const { container } = await renderPage(alex);
    expect([...container.querySelectorAll('h2')].map((h) => h.textContent)).toEqual([
      'Where the money went',
      'Month by month',
      'In and out',
      'Net worth and debt',
      'The year',
    ]);
    expect((screen.getByLabelText('Period') as HTMLSelectElement).value).toBe('last_6_months');
    expect([...(screen.getByLabelText('Person') as HTMLSelectElement).options].map((o) => o.text)).toEqual([
      'Everyone',
      'Shared',
      'Alex',
      'Sam',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem');
    expect(items.map((i) => i.getAttribute('href'))).toEqual([
      '/api/reports/export?range=last_6_months',
      '/api/reports/year-end?year=2026',
    ]);
    expect(container.textContent).not.toMatch(/Uncategorized|Household\//);
  });

  it('sends a self-only member to Home', async () => {
    const { sam } = await seed();
    await expect(renderPage(sam, {}, 'member', 'self')).rejects.toThrow('redirect:/dashboard');
  });

  it('applies a period or person as soon as it is chosen, and waits for both custom dates', async () => {
    const { alex, sam } = await seed();
    await renderPage(alex, { by: 'merchant' });
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: 'this_month' } });
    expect(router.push).toHaveBeenLastCalledWith('/reports?range=this_month&by=merchant', { scroll: false });
    fireEvent.change(screen.getByLabelText('Person'), { target: { value: String(sam.id) } });
    expect(router.push).toHaveBeenLastCalledWith(`/reports?range=last_6_months&by=merchant&person=${sam.id}`, { scroll: false });
    router.push.mockClear();
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: 'custom' } });
    expect(router.push).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-01-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(router.push).toHaveBeenLastCalledWith(
      '/reports?range=custom&by=merchant&from=2026-01-01&to=2026-03-31',
      { scroll: false },
    );
  });

  it('switches one card between category, merchant and person, each with last year beside it', async () => {
    const { alex, sam, add } = await seed();
    add('2024-09-15', -900, null, alex.id, 'CORNER SHOP');
    const food = categoryIdByName(t!.db, 'Food');

    await renderPage(alex);
    let where = card('Where the money went');
    expect(within(where).getByRole('link', { name: 'By category' }).getAttribute('aria-current')).toBe('page');
    expect(hrefs(where)).toContain(`/transactions?range=last_6_months&category=${food}`);
    expect(hrefs(where)).toContain('/transactions?range=last_6_months&category=uncategorized');
    expect(within(where).getByRole('row', { name: /Food/ }).textContent).toContain('$50.00');
    expect(within(where).getByRole('row', { name: /Food/ }).textContent).toContain('$40.00');
    expect(within(where).getByRole('row', { name: /Food/ }).textContent).toContain('+25%');
    expect(where.textContent).toContain('Last year is Oct 1, 2024 to Mar 31, 2025.');
    cleanup();

    await renderPage(alex, { by: 'merchant' });
    where = card('Where the money went');
    expect(within(where).getByRole('link', { name: 'By store' }).getAttribute('aria-current')).toBe('page');
    expect(within(where).getByRole('columnheader', { name: 'Store' })).toBeTruthy();
    expect(hrefs(where)).toContain('/transactions?range=last_6_months&q=MAPLE+GROCER&by=store');
    expect(within(where).getByRole('row', { name: /MAPLE GROCER/ }).textContent).toContain('1 charge');
    cleanup();

    await renderPage(alex, { by: 'person' });
    where = card('Where the money went');
    expect(hrefs(where)).toContain(`/transactions?range=last_6_months&person=${sam.id}`);
    expect(within(where).getByRole('row', { name: /^Sam/ }).textContent).toContain('$12.00');
  });

  it('keeps the person filter on every link it applies to', async () => {
    const { alex, sam } = await seed();
    await renderPage(alex, { person: String(sam.id) });
    const links = hrefs(card('Where the money went')).filter((href) => href.startsWith('/transactions'));
    expect(links).toEqual([`/transactions?range=last_6_months&person=${sam.id}&category=uncategorized`]);
  });

  it('hides last year where there was none', async () => {
    const { alex } = await seed();
    await renderPage(alex, { range: 'custom', from: '2025-03-01', to: '2025-03-31' });
    expect(within(card('Where the money went')).queryByText('Same period last year')).toBeNull();
  });

  it('compares with last year only when the first transaction is from before that window', async () => {
    const { alex, add } = await seed();
    for (const by of ['category', 'merchant', 'person']) {
      await renderPage(alex, { by });
      const where = card('Where the money went');
      expect(where.textContent).toContain('$50.00');
      expect(where.textContent).not.toMatch(/last year|Change|%|New/i);
      cleanup();
    }
    add('2024-10-01', -900, null, alex.id, 'CORNER SHOP');
    await renderPage(alex);
    expect(within(card('Where the money went')).getByText('Same period last year')).toBeTruthy();
  });

  it('writes the period in words, whether picked or typed', async () => {
    const { alex } = await seed();
    const { container } = await renderPage(alex);
    expect(container.textContent).toContain('Last 6 months, Oct 1, 2025 to Mar 31, 2026');
    cleanup();
    const typed = await renderPage(alex, { range: 'custom', from: '2025-07-01', to: '2025-07-31' });
    expect(typed.container.querySelector('p[role="status"]')!.textContent).toBe('Jul 1 to Jul 31, 2025');
    expect(typed.container.textContent).toContain('Nothing spent from Jul 1 to Jul 31, 2025.');
  });

  it('gives the month table a link per figure, for that category alone in that month', async () => {
    const { alex, groceries } = await seed();
    await renderPage(alex);
    const months = card('Month by month');
    expect(hrefs(months)).toContain(`/transactions?range=last_6_months&category=${groceries}&exact=1`);
    expect(hrefs(months)).toContain(`/transactions?range=custom&from=2026-03-01&to=2026-03-31&category=${groceries}&exact=1`);
    expect(within(months).getByRole('region', { name: /scrolls sideways/ }).getAttribute('tabindex')).toBe('0');
  });

  it('shows five rows of a long table on a phone, with Show all', async () => {
    const { alex, add } = await seed();
    for (const name of ['A', 'B', 'C', 'D', 'E', 'F']) add('2026-03-05', -100, null, alex.id, `SHOP ${name}`);
    await renderPage(alex, { by: 'merchant' });
    const where = card('Where the money went');
    const body = where.querySelector('tbody')!;
    expect(body.className).toContain('max-sm:[&>tr:nth-child(n+6)]:hidden');
    const button = within(where).getByRole('button', { name: /^Show all \d+$/ });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(button);
    expect(body.className).toBe('');
    expect(button.textContent).toBe('Show fewer');
  });

  it('gives In and out in words and figures, with the sources of income', async () => {
    const { alex } = await seed();
    saveSavingsTarget({ month: '2026-03', mode: 'amount', value: 100000 });
    await renderPage(alex);
    const section = card('In and out');
    expect(section.querySelector('[data-chart="in-and-out"]')?.getAttribute('aria-hidden')).toBe('true');
    expect(within(section).getByRole('table', { name: 'In and out, month by month' })).toBeTruthy();
    expect(section.textContent).toContain('Savings target met in 1 of 1 month.');
    expect(hrefs(section)).toContain('/transactions?range=custom&from=2026-03-01&to=2026-03-31');
    const sources = within(section).getByRole('table', { name: 'Income by source' });
    expect(sources.textContent).toContain('$2,500.00');
    expect(hrefs(sources)[0]).toContain('range=last_6_months&category=');
  });

  it('offers no Settings link to a member, and says who can act', async () => {
    const { sam } = await seed();
    const { container } = await renderPage(sam, { range: 'last_month' }, 'member');
    expect(hrefs(container).filter((href) => href.startsWith('/settings'))).toEqual([]);
    expect(container.textContent).toContain('An admin records them in Settings.');
    expect(container.textContent).toContain('An admin marks which categories are income.');
  });
});

/**
 * Each month's savings target and whether it was met come from one household read and one target
 * read. The figures must equal savingsProgress month by month, on transfers, a split, refunds and
 * uncategorized rows both ways, with and without a person picked.
 */
describe('cashflowMonths', () => {
  const range = resolveRange({ preset: 'custom', from: '2026-01-01', to: '2026-03-31', today: '2026-03-18', fallback: null })!;
  const MONTHS = ['2026-01', '2026-02', '2026-03'];

  async function months() {
    t = createSeededTestDb();
    const alex = await createUser({ name: 'Alex', username: 'alex', password: 'correct horse battery', role: 'admin' });
    const sam = await createUser({ name: 'Sam', username: 'sam', password: 'correct horse battery', role: 'member' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: alex.id });
    const salary = categoryIdByName(t.db, 'Salary');
    const groceries = categoryIdByName(t.db, 'Groceries');
    const gas = categoryIdByName(t.db, 'Gas');
    const add = (date: string, amountCents: number, categoryId: number | null, person: number, description = 'MAPLE GROCER') =>
      createManualTransaction({ accountId, date, description, amountCents, categoryId, attributedUserId: person, userId: alex.id, actorRole: 'admin' });
    for (const [month, pay] of [['2026-01', 400_000], ['2026-02', 380_000], ['2026-03', 410_000]] as const) {
      add(`${month}-01`, pay, salary, alex.id, 'PAYROLL');
      add(`${month}-02`, 120_000, salary, sam.id, 'PAYROLL');
      add(`${month}-04`, -95_000, groceries, sam.id);
      add(`${month}-06`, 4_000, groceries, sam.id);
      add(`${month}-09`, -21_000, null, alex.id, 'FUEL STOP 12');
      add(`${month}-11`, 6_500, null, sam.id, 'E-TRANSFER');
      const transfer = add(`${month}-13`, -150_000, null, alex.id, 'TO SAVINGS');
      t.db.run(sql`update transactions set is_transfer = 1 where id = ${transfer}`);
      const split = add(`${month}-15`, -30_000, groceries, sam.id);
      setTransactionSplits({
        txnId: split,
        parts: [
          { categoryId: groceries, amountCents: -18_000 },
          { categoryId: gas, amountCents: -12_000 },
        ],
        userId: alex.id,
      });
    }
    saveSavingsTarget({ month: '2026-01', mode: 'percent', value: 20 });
    saveSavingsTarget({ month: '2026-02', mode: 'amount', value: 200_000 });
    saveSavingsTarget({ month: '2026-03', mode: 'amount', value: 900_000 });
    const viewer: Viewer = { id: alex.id, role: 'admin', visibility: 'household' };
    return { sam, viewer };
  }

  const oracle = (person: number | null, viewer: Viewer) =>
    MONTHS.map((month) => {
      const row = cashflowTrend(1, { endMonth: month, attributedUserId: person }, viewer)[0]!;
      const progress = savingsProgress(month, viewer);
      return { ...row, targetCents: progress.targetCents, met: progress.met };
    });

  it('matches savingsProgress month by month', async () => {
    const { sam, viewer } = await months();
    expect(cashflowMonths(range, '', viewer)).toEqual(oracle(null, viewer));
    const filtered = cashflowMonths(range, String(sam.id), viewer);
    expect(filtered).toEqual(oracle(sam.id, viewer));
    // The targets are the household's, met against the household's net, never the picked person's.
    expect(filtered.map((row) => row.met)).toEqual([true, true, false]);
  });
});
