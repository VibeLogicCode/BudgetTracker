// @vitest-environment jsdom
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { createAccount } from '@/lib/accounts';
import { createUser } from '@/lib/auth/users';
import type { Viewer } from '@/lib/auth/viewer';
import { recordBalanceSnapshot } from '@/lib/networth';
import { accountsNote, Worth } from '@/app/(app)/reports/worth';
import { Year } from '@/app/(app)/reports/year';
import { createTestDb, type TestDb } from '../helpers/db';
import { buildYearEndFixture, type YearEndFixture } from '../helpers/year-end-fixture';

vi.useFakeTimers({ now: new Date('2027-02-01T16:00:00.000Z'), toFake: ['Date'] });
afterAll(() => vi.useRealTimers());

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
// The chart itself has no layout in jsdom; the table beside it is what is tested.
vi.mock('@/components/charts/lazy', () => ({ NetWorthChart: () => <div data-testid="chart" /> }));

const today = '2027-02-01';

describe('The year', () => {
  let fx: YearEndFixture | null = null;
  afterEach(() => {
    cleanup();
    fx?.cleanup();
    fx = null;
  });

  const draw = (year: number | null, viewer: Viewer) =>
    render(<Year years={year === null ? [] : [year, year - 1]} year={year} today={today} viewer={viewer} keep={{}} />);

  it('shows in, out, kept, the largest purchases, tax categories and the downloads', () => {
    fx = buildYearEndFixture();
    const { container } = draw(2026, { id: fx.admin, role: 'admin', visibility: 'household' });
    const text = container.textContent!;
    expect(text).toContain('Jan 1 to Dec 31, 2026, everyone');
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}|·/);
    for (const figure of ['$2,500.00', '$332.17', '$2,167.83']) expect(text).toContain(figure);

    const largest = screen.getByRole('table', { name: 'Largest purchases' });
    expect(within(largest).getAllByRole('link').map((a) => a.textContent)).toEqual([
      'CITY CLINIC',
      'COMMUNITY FUND',
      'MAPLE GROCER',
      'PHARMACY PLUS',
    ]);
    expect(within(largest).getAllByRole('link')[0]!.getAttribute('href')).toMatch(/^\/transactions\?id=\d+$/);

    // The whole year, that category, that row's own person.
    const tax = screen.getByRole('table', { name: 'Tax categories by person' });
    for (const link of within(tax).getAllByRole('link')) {
      expect(link.getAttribute('href')).toMatch(
        /^\/transactions\?range=custom&from=2026-01-01&to=2026-12-31&person=(\d+|unattributed)&category=\d+$/,
      );
    }
    expect(tax.querySelector('tfoot')!.textContent).toContain('$212.17');

    expect(screen.getByRole('link', { name: 'Download the year-end pack' }).getAttribute('href')).toBe(
      '/api/reports/year-end?year=2026',
    );
    expect(screen.getByRole('link', { name: 'Tax totals (CSV)' }).getAttribute('href')).toBe('/api/reports/tax-export?year=2026');
    expect(screen.getByRole('link', { name: 'Tax detail (CSV)' }).getAttribute('href')).toBe('/api/reports/tax-detail?year=2026');
    expect(text).toContain('Includes 2 receipts, 41 bytes.');
    expect((screen.getByLabelText('Year') as HTMLSelectElement).value).toBe('2026');
  });

  it('says there is no year yet', () => {
    fx = buildYearEndFixture();
    draw(null, { id: fx.admin, role: 'admin', visibility: 'household' });
    expect(screen.getByText(/No transactions yet/)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('Net worth and debt', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    cleanup();
    t?.cleanup();
    t = null;
  });

  async function seed() {
    t = createTestDb();
    const alex = await createUser({ name: 'Alex', username: 'alex', password: 'correct horse battery', role: 'admin' });
    const viewer: Viewer = { id: alex.id, role: 'admin', visibility: 'household' };
    return { alex, viewer };
  }

  it('asks for a balance when there is none, with a link for an admin only', async () => {
    const { viewer } = await seed();
    render(<Worth today={today} viewer={viewer} />);
    expect(screen.getByRole('link', { name: 'Record a balance' }).getAttribute('href')).toBe('/settings/accounts');
    cleanup();
    render(<Worth today={today} viewer={{ ...viewer, role: 'member' }} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('says where it stands and lists the months as a table', async () => {
    const { alex, viewer } = await seed();
    const accountId = createAccount({ name: 'Savings', type: 'savings', ownerUserId: alex.id });
    recordBalanceSnapshot({ accountId, date: '2026-12-15', balanceCents: 100_000, source: 'manual' });
    recordBalanceSnapshot({ accountId, date: '2027-01-15', balanceCents: 130_000, source: 'manual' });
    const { container } = render(<Worth today={today} viewer={viewer} />);
    expect(container.textContent).toContain('up $300.00 since December 2026.');
    expect(container.textContent).toContain('We own $1,300.00 and owe $0.00.');
    expect(screen.getByRole('table', { name: 'Net worth and debt, month by month' }).textContent).toContain('$1,000.00');
    expect(screen.queryByText('Owed on loans')).toBeNull();
  });

  it('shows owed and lent loans in the table even with no account balance', async () => {
    const { alex, viewer } = await seed();
    const type = t!.sqlite
      .prepare(`insert into warranty_item_types (name, is_subscription, kind, created_at) values ('Personal loan', 0, 'loan', ?) returning id`)
      .get(today) as { id: number };
    t!.sqlite
      .prepare(
        `insert into warranty_items
           (name, purchase_date, is_lifetime, owner_user_id, type_id, current_balance_cents, balance_updated_at, loan_direction, created_at, updated_at)
         values ('Loan to a friend', '2024-01-15', 0, ?, ?, 50000, ?, 'lent', ?, ?)`,
      )
      .run(alex.id, type.id, today, today, today);
    render(<Worth today={today} viewer={viewer} />);
    expect(screen.getByRole('columnheader', { name: 'Lent out' })).toBeTruthy();
  });

  it('does not call a loan that was typed in this month a fall in net worth', async () => {
    const { alex, viewer } = await seed();
    const accountId = createAccount({ name: 'Savings', type: 'savings', ownerUserId: alex.id });
    const thisMonth = today.slice(0, 7);
    recordBalanceSnapshot({ accountId, date: '2026-12-15', balanceCents: 100_000, source: 'manual' });
    recordBalanceSnapshot({ accountId, date: `${thisMonth}-01`, balanceCents: 130_000, source: 'manual' });
    const type = t!.sqlite
      .prepare(`insert into warranty_item_types (name, is_subscription, kind, created_at) values ('Mortgage', 0, 'loan', ?) returning id`)
      .get(today) as { id: number };
    t!.sqlite
      .prepare(
        `insert into warranty_items
           (name, purchase_date, is_lifetime, owner_user_id, type_id, current_balance_cents, balance_updated_at, loan_direction, created_at, updated_at)
         values ('House', '2024-01-15', 0, ?, ?, 30000000, ?, 'owed', ?, ?)`,
      )
      .run(alex.id, type.id, today, today, today);
    const { container } = render(<Worth today={today} viewer={viewer} />);
    expect(container.textContent).toContain('Net worth is −$298,700.00. We own $1,300.00 and owe $300,000.00.');
    expect(container.textContent).not.toContain('down');
    expect(container.textContent).toMatch(/Loans count in full from/);
    const december = screen.getByRole('rowheader', { name: 'Dec 2026' }).closest('tr')!;
    expect(december.querySelector('td:last-child')!.textContent).toBe('—');
  });

  it('notes missing and stale accounts, in the singular and plural', () => {
    expect(accountsNote(0, 0)).toBeNull();
    expect(accountsNote(1, 0)).toBe('1 account has no balance yet. Update it in Settings, under Accounts.');
    expect(accountsNote(0, 2)).toMatch(/^2 accounts have not reported a balance in over \d+ days\. Update them/);
    expect(accountsNote(1, 1)).toMatch(/^1 account has no balance yet, and 1 account has not reported .* Update them/);
  });
});
