// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import DashboardPage from '@/app/(app)/dashboard/page';
import type { SessionUser } from '@/lib/auth/session';
import { upsertBudget } from '@/lib/budgets';
import { addContribution, createGoal } from '@/lib/goals';
import { loanBalanceChecks } from '@/lib/loan-balance-checks';
import { recordBalanceSnapshot } from '@/lib/networth';
import { setPersonalBudgets } from '@/lib/personal-budgets';
import { PLACES } from '@/lib/places';
import { saveSavingsTarget } from '@/lib/savings-target';
import { listInstallments } from '@/lib/warranty/installments';
import { insertTestAccount } from '../helpers/db';
import { moneyFixture, type MoneyFixture } from '../helpers/money-fixture';

/** Home: one answer, what needs a person, and how the month is going. Now is noon on 2026-12-28. */
const NOW = new Date('2026-12-28T17:00:00.000Z');
const TODAY = '2026-12-28';

let user: SessionUser;
const push = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => user }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh: vi.fn() }), usePathname: () => '/dashboard' }));

let s: MoneyFixture;
let dataDir: string;
let realDataDir: string | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  // Its own folder: whether there is a backup is read from disk.
  realDataDir = process.env.DATA_DIR;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
  process.env.DATA_DIR = dataDir;
  fs.mkdirSync(path.join(dataDir, 'backups'));
  fs.writeFileSync(path.join(dataDir, 'backups', 'budget-2026-12-28.tar.gz'), 'x');
  fs.utimesSync(path.join(dataDir, 'backups', 'budget-2026-12-28.tar.gz'), NOW, NOW);
  push.mockClear();
  s = moneyFixture();
  user = { id: s.alex, name: 'Alex', username: 'alex', role: 'admin', visibility: 'household' };
  s.db.run(sql`
    insert into imports (account_id, profile_id, filename, imported_by, rows_added, rows_duplicate, rows_error, created_at)
    values (${s.chequing}, null, 'statement.csv', ${s.alex}, 1, 0, 0, '2026-12-27T12:00:00.000Z')`);
});
afterEach(() => {
  cleanup();
  s.cleanup();
  if (realDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = realDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
  vi.useRealTimers();
});

const page = async (params: Record<string, string> = {}) => render(await DashboardPage({ searchParams: Promise.resolve(params) }));
const budget = (category: string, dollars: number, over: { person?: number } = {}) =>
  upsertBudget({
    scope: over.person === undefined ? 'household' : 'personal',
    userId: over.person ?? null,
    categoryId: s.cat(category),
    month: '2026-12',
    amountCents: dollars * 100,
  });
const block = (id: string) => document.querySelector<HTMLElement>(`[data-home="${id}"]`);
const inBlock = (id: string) => within(block(id) as HTMLElement);
/** Three months of pay at $5,000 with some spending in each, and a budget, so nothing is left to set up. */
function household(): void {
  for (const [month, cents] of [['2026-09', -4000], ['2026-10', -21000], ['2026-11', -10000]] as const) {
    s.row({ merchant: 'PAYROLL', date: `${month}-15`, cents: 500000, category: 'Salary' });
    s.row({ date: `${month}-04`, cents, category: 'Groceries' });
  }
  budget('Groceries', 900);
}

describe('Home', () => {
  it('is an answer and five blocks, in this order, with no chart', async () => {
    household();
    s.row({ date: '2026-12-03', cents: -12345, category: 'Groceries' });
    s.item({ name: 'Internet plan', cycle: 'monthly', cents: 9200, since: '2025-01-30' });
    recordBalanceSnapshot({ accountId: s.chequing, date: '2026-12-20', balanceCents: 412345, source: 'manual' });
    createGoal({ name: 'Camping trip', ownerUserId: null, targetCents: 100000, targetDate: null });
    s.item({ name: 'Car loan', kind: 'loan', balanceCents: 900000, balanceAt: '2026-12-01T12:00:00.000Z' });
    const { container } = await page();

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('December');
    expect([...container.querySelectorAll('[data-home]')].map((node) => node.getAttribute('data-home'))).toEqual([
      'answer',
      'todo',
      'budget',
      'coming-up',
      'accounts',
      'goals',
      'loans',
    ]);
    expect(screen.getAllByRole('heading', { level: 2 }).map((node) => node.textContent)).toEqual(['To do', 'Budget', 'Coming up', 'Accounts', 'Goals', 'Loans']);
    expect(container.querySelector('.recharts-responsive-container, canvas')).toBeNull();
    expect(screen.queryByRole('button', { name: /close|summary/i })).toBeNull();
  });

  it('says what is left, and the four parts add up to it', async () => {
    household();
    s.row({ merchant: 'PAYROLL', date: '2026-12-15', cents: 310000, category: 'Salary' });
    s.row({ date: '2026-12-03', cents: -12345, category: 'Groceries' });
    const water = s.item({ name: 'Water bill', kind: 'bill' });
    s.installment(water, '2026-12-30', 9250);
    saveSavingsTarget({ month: '2026-12', mode: 'amount', value: 50000 });
    await page();

    const answer = block('answer') as HTMLElement;
    expect(answer.querySelector('p')?.textContent).toBe('$4,284 left to spend');
    expect(answer.textContent).toContain('Out of $5,000 coming in, $3,100 so far. 3 days to go.');
    expect(within(answer).getByRole('img').getAttribute('aria-label')).toBe('Of $5,000 income, $123 is spent, $93 is still due, $500 is for savings and $4,284 is left');
    expect(within(answer).getByRole('link', { name: /Spent/ }).getAttribute('href')).toBe('/transactions?range=custom&from=2026-12-01&to=2026-12-31&spending=1');
    expect(within(answer).getByRole('link', { name: /Bills still due/ }).getAttribute('href')).toBe(PLACES.bills.href);
    expect(within(answer).getByRole('link', { name: /Savings/ }).getAttribute('href')).toBe(PLACES.goals.href);
    expect(5000 - 123 - 93 - 500).toBe(4284);
  });

  it('says how far under or over the budget the month is, with the figure of the Budget page', async () => {
    household();
    s.row({ merchant: 'PAYROLL', date: '2026-12-15', cents: 500000, category: 'Salary' });
    budget('Coffee', 40);
    s.row({ date: '2026-12-03', cents: -12345, category: 'Groceries' });
    s.row({ date: '2026-12-04', cents: -9500, category: 'Coffee' });
    // No budget of its own, so it counts as spent and not against the budget.
    s.row({ date: '2026-12-05', cents: -30000, category: 'Gas' });
    await page();
    const line = () => inBlock('answer').getByRole('link', { name: /budget/ });
    expect(line().textContent).toBe('Under budget $722');
    expect(line().getAttribute('href')).toBe(PLACES.budget.href);

    s.row({ date: '2026-12-06', cents: -80000, category: 'Groceries' });
    cleanup();
    await page();
    expect(line().textContent).toBe('Over budget $78');
    expect(line().querySelector('b')?.className).toContain('text-negative');
    // A person without a budget of their own has nothing to be under or over.
    cleanup();
    await page({ person: String(s.sam) });
    expect(inBlock('answer').queryByRole('link', { name: /budget/ })).toBeNull();
  });

  it('says so in red, without a minus sign, when the month is over what is coming in', async () => {
    household();
    s.row({ date: '2026-12-03', cents: -481000, category: 'Groceries' });
    saveSavingsTarget({ month: '2026-12', mode: 'amount', value: 50000 });
    await page();
    const answer = block('answer') as HTMLElement;
    expect(answer.querySelector('p')?.textContent).toBe('$310 over this month');
    expect(answer.querySelector('p')?.className).toContain('text-negative');
    expect(answer.textContent).toContain('Covering it takes $310 from this month’s savings.');
    expect(answer.textContent).toContain('Over $310');
    expect(answer.textContent).not.toContain('Left ');

    s.row({ date: '2026-12-04', cents: -100000, category: 'Groceries' });
    cleanup();
    await page();
    expect(block('answer')?.textContent).toContain('Spending and bills are more than what is coming in.');
  });

  it('shows what is spent while there is no income to take it from', async () => {
    s.row({ date: '2026-12-03', cents: -124000, category: 'Groceries' });
    await page();
    const answer = block('answer') as HTMLElement;
    expect(answer.querySelector('p')?.textContent).toBe('$1,240 spent so far');
    expect(answer.textContent).toContain('Left to spend shows once income arrives.');
    expect(within(answer).queryByRole('img')).toBeNull();
  });

  it('shows a finished month as it ended: the answer and the budget, nothing about today', async () => {
    household();
    s.installment(s.item({ name: 'Water bill', kind: 'bill' }), '2026-12-30', 9250);
    await page({ month: '2026-11' });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('November');
    expect(block('answer')?.textContent).toContain('$4,900 left over');
    expect(block('answer')?.textContent).toContain('Out of $5,000 that came in.');
    expect(block('answer')?.textContent).not.toContain('Bills still due');
    expect([...document.querySelectorAll('[data-home]')].map((node) => node.getAttribute('data-home'))).toEqual(['answer', 'budget']);
    const months = within(screen.getByRole('navigation', { name: 'Change month' })).getAllByRole('link');
    expect(months.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Oct', '/dashboard?month=2026-10'],
      ['Dec', '/dashboard'],
    ]);
  });

  it('reads a month still ahead, or an address that makes no sense, as this month', async () => {
    household();
    for (const month of ['2027-02', 'soon']) {
      await page({ month, person: '999' });
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('December');
      cleanup();
    }
  });
});

describe('To do on Home', () => {
  it('says nothing needs you when nothing does', async () => {
    household();
    await page();
    expect(inBlock('todo').getByText('Nothing needs you')).toBeTruthy();
    expect(inBlock('todo').queryByRole('button')).toBeNull();
  });

  it('marks a bill paid without moving the figure, and takes it back', async () => {
    household();
    const water = s.item({ name: 'Water bill', kind: 'bill' });
    s.installment(water, '2026-12-30', 9250);
    const { rerender } = await page();
    const figure = () => block('answer')?.querySelector('b')?.textContent;
    const before = figure();
    const again = async () => rerender(await DashboardPage({ searchParams: Promise.resolve({}) }));

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Mark paid: Water bill, $92.50' })));
    expect(await screen.findByText('Nothing needs you')).toBeTruthy();
    expect(listInstallments(water, TODAY, 30)[0].paidAt).not.toBeNull();
    await again();
    expect(figure()).toBe(before);

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Undo' })));
    expect(listInstallments(water, TODAY, 30)[0].paidAt).toBeNull();
    await again();
    expect(screen.getByRole('button', { name: 'Mark paid: Water bill, $92.50' })).toBeTruthy();
    expect(figure()).toBe(before);
  });

  it('clears a finding for everybody, and Undo brings it back', async () => {
    household();
    s.row({ merchant: 'TECHMART', date: '2026-12-26', cents: -8450, category: 'Groceries' });
    s.row({ merchant: 'TECHMART', date: '2026-12-26', cents: -8450, category: 'Groceries' });
    await page();
    const name = 'OK: TECHMART, charged twice?';
    await act(async () => fireEvent.click(screen.getByRole('button', { name })));
    await waitFor(() => expect(screen.queryByRole('button', { name })).toBeNull());
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Undo' })));
    expect(await screen.findByRole('button', { name })).toBeTruthy();
  });

  it('takes "Still right" for a loan balance, moves no money, and Undo asks again', async () => {
    household();
    const loans = ['Car loan', 'Trip money'].map((name) => s.item({ name, kind: 'loan', balanceCents: 900_000, balanceAt: '2026-08-09T12:00:00.000Z' }));
    const stored = () => s.db.all(sql`select * from warranty_items`);
    const before = stored();
    await page();
    const name = 'Still right: Check the balance of Car loan';
    expect(inBlock('todo').getByRole('link', { name: 'Update: Check the balance of Car loan' }).getAttribute('href')).toBe(`${PLACES.bills.href}/${loans[0]}`);
    await act(async () => fireEvent.click(screen.getByRole('button', { name })));
    await waitFor(() => expect(screen.queryByRole('button', { name })).toBeNull());
    expect(screen.getByText('Checked. Home asks again in 3 months.')).toBeTruthy();
    // The keyboard goes to the line that took its place, on its first button.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Still right: Check the balance of Trip money' }));
    expect([...loanBalanceChecks()]).toEqual([[loans[0], TODAY]]);
    expect(stored()).toEqual(before);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Undo' })));
    expect(await screen.findByRole('button', { name })).toBeTruthy();
    expect(loanBalanceChecks().size).toBe(0);
  });

  it('keeps one filled button, on Review', async () => {
    household();
    s.row({ merchant: 'BLUE KITE', date: '2026-12-26', cents: -8450, category: null });
    s.db.run(sql`update transactions set categorization_source = 'none' where normalized_merchant = 'BLUE KITE'`);
    s.installment(s.item({ name: 'Water bill', kind: 'bill' }), '2026-12-30', 9250);
    const { container } = await page();
    expect(inBlock('todo').getByRole('link', { name: 'Review: 1 transaction to review' }).getAttribute('href')).toBe(PLACES.review.href);
    expect(container.querySelectorAll('.btn--primary')).toHaveLength(1);
  });

  it('shows the next steps of a new household until they are done', async () => {
    fs.rmSync(path.join(dataDir, 'backups'), { recursive: true });
    await page();
    expect(inBlock('todo').getAllByRole('listitem').map((row) => row.querySelector('b')?.textContent)).toEqual(['Set a budget', 'Turn on backups']);
    cleanup();
    budget('Groceries', 900);
    await page();
    expect(inBlock('todo').getAllByRole('listitem').map((row) => row.querySelector('b')?.textContent)).toEqual(['Turn on backups']);
  });
});

describe('the blocks under the answer', () => {
  it('puts the budget lines that need looking at first, five at most', async () => {
    household();
    const spent: [string, number, number][] = [
      ['Coffee', 40, 95],
      ['Restaurants', 200, 337],
      ['Clothing', 100, 100],
      ['Electronics', 100, 90],
      ['Gas', 100, 20],
    ];
    for (const [category, limit, dollars] of spent) {
      budget(category, limit);
      s.row({ date: '2026-12-05', cents: -dollars * 100, category });
    }
    await page();
    const rows = inBlock('budget').getAllByRole('listitem').map((row) => row.textContent);
    expect(rows).toEqual(['Restaurants$137 over', 'Coffee$55 over', 'Electronics$10 left', 'Gas$80 left', 'Groceries$900 left']);
    expect(inBlock('budget').getByRole('link', { name: 'All categories' }).getAttribute('href')).toBe(PLACES.budget.href);
    expect(inBlock('budget').getByRole('link', { name: /Coffee/ }).getAttribute('href')).toContain('from=2026-12-01&to=2026-12-31');
  });

  it('lists what is coming up, five at most, a late one first', async () => {
    household();
    const water = s.item({ name: 'Water bill', kind: 'bill' });
    s.installment(water, '2026-12-22', 6400);
    for (const day of ['02', '05', '08', '11', '14']) s.installment(water, `2027-01-${day}`, 6500);
    await page();
    const rows = inBlock('coming-up').getAllByRole('listitem');
    expect(rows).toHaveLength(5);
    expect(rows[0].textContent).toBe('Dec 22, lateWater bill$64.00');
    expect(rows[1].textContent).toBe('Jan 2Water bill$65.00');
    expect(inBlock('coming-up').getByRole('link', { name: 'All bills' }).getAttribute('href')).toBe(PLACES.bills.href);
  });

  it('gives accounts one date, and only an older balance its own', async () => {
    household();
    const visa = insertTestAccount(s.db, { name: 'Visa', type: 'credit' });
    const house = insertTestAccount(s.db, { name: 'House', type: 'asset' });
    recordBalanceSnapshot({ accountId: s.chequing, date: '2026-12-20', balanceCents: 412345, source: 'manual' });
    recordBalanceSnapshot({ accountId: visa, date: '2026-12-02', balanceCents: -84100, source: 'manual' });
    recordBalanceSnapshot({ accountId: house, date: '2026-12-02', balanceCents: 50_000_000, source: 'manual' });
    s.row({ date: '2026-12-27', cents: -2345, category: 'Groceries' });
    await page();
    expect(inBlock('accounts').getAllByRole('term').map((node) => node.textContent)).toEqual(expect.arrayContaining(['Joint Chequing', 'VisaDec 2']));
    expect(inBlock('accounts').getAllByRole('definition').map((node) => node.textContent)).toEqual(expect.arrayContaining(['$4,100', '−$841']));
    expect(inBlock('accounts').getByText('As of Dec 27')).toBeTruthy();
    expect(block('accounts')?.textContent).not.toContain('House');
  });

  it('shows goals as a percentage and what is owed as one figure', async () => {
    household();
    const goal = createGoal({ name: 'Camping trip', ownerUserId: null, targetCents: 100000, targetDate: null });
    addContribution({ goalId: goal, userId: s.alex, amountCents: 64900, date: '2026-12-01' });
    s.item({ name: 'Car loan', kind: 'loan', balanceCents: 900000, balanceAt: '2026-12-28T12:00:00.000Z' });
    s.item({ name: 'Lent to Riley', kind: 'loan', direction: 'lent', balanceCents: 30000, balanceAt: '2026-12-28T12:00:00.000Z' });
    await page();
    expect(inBlock('goals').getByRole('listitem').textContent).toBe('Camping trip64%');
    expect(block('loans')?.textContent).toContain('We owe$9,000');
  });

  it('leaves out what a household does not have', async () => {
    budget('Groceries', 900);
    await page();
    for (const id of ['accounts', 'goals', 'loans']) expect(block(id)).toBeNull();
    expect(inBlock('coming-up').getByText('Nothing in the next 30 days')).toBeTruthy();
  });
});

describe('one person on Home', () => {
  it('shows their figure, without the household’s savings, and their own budget only where there is one', async () => {
    household();
    saveSavingsTarget({ month: '2026-12', mode: 'amount', value: 50000 });
    s.row({ merchant: 'PAYROLL', date: '2026-12-15', cents: 200000, category: 'Salary', person: s.sam });
    s.row({ date: '2026-12-16', cents: -50000, category: 'Groceries', person: s.sam });
    budget('Coffee', 40, { person: s.sam });
    await page({ person: String(s.sam) });
    expect(block('answer')?.textContent).toContain('$1,500 left to spend');
    expect(block('answer')?.textContent).not.toContain('Savings');
    expect(inBlock('answer').getByRole('link', { name: /Spent/ }).getAttribute('href')).toContain(`person=${s.sam}`);
    expect(block('budget')).toBeNull();

    cleanup();
    setPersonalBudgets(true);
    await page({ person: String(s.sam) });
    expect(inBlock('budget').getByRole('listitem').textContent).toBe('Coffee$40 left');
  });

  it('is chosen from the list, and the month stays', async () => {
    household();
    await page({ month: '2026-11' });
    const choice = screen.getByRole('combobox', { name: 'Whose money' });
    expect([...choice.querySelectorAll('option')].map((node) => node.textContent)).toEqual(['Everyone', 'Alex', 'Sam']);
    fireEvent.change(choice, { target: { value: String(s.sam) } });
    expect(push).toHaveBeenCalledWith(`/dashboard?month=2026-11&person=${s.sam}`, { scroll: false });
  });
});

describe('Home for somebody who sees only their own money', () => {
  beforeEach(() => {
    household();
    user = { id: s.sam, name: 'Sam', username: 'sam', role: 'member', visibility: 'self' };
  });

  it('is what they spent, where it went and the goals they share', async () => {
    s.row({ date: '2026-12-03', cents: -4210, category: 'Restaurants', person: s.sam });
    s.row({ date: '2026-12-04', cents: -1500, category: null, person: s.sam });
    s.row({ date: '2026-11-10', cents: -3761, category: 'Restaurants', person: s.sam });
    s.row({ date: '2026-11-29', cents: -9999, category: 'Restaurants', person: s.sam });
    const goal = createGoal({ name: 'Camping trip', ownerUserId: null, targetCents: 100000, targetDate: null });
    addContribution({ goalId: goal, userId: s.alex, amountCents: 64900, date: '2026-12-01' });
    createGoal({ name: 'Alex’s bike', ownerUserId: s.alex, targetCents: 100000, targetDate: null });
    const { container } = await page();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Hi Sam');
    expect(container.textContent).toContain('You spent $57.10 in December');
    expect(container.textContent).toContain('$37.61 by this day last month');
    expect(inBlock('where').getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Restaurants$42.10', 'No category$15.00']);
    expect(inBlock('goals').getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Camping trip64%']);
    // The goal's own amounts are the household's.
    expect(container.textContent).not.toMatch(/649|1,000/);
  });

  it('sends no income, balance, bill, loan or household figure, in the markup or in any prop', async () => {
    s.row({ merchant: 'PAYROLL', date: '2026-12-15', cents: 310077, category: 'Salary' });
    s.row({ merchant: 'PAYROLL', date: '2026-12-15', cents: 12077, category: 'Salary', person: s.sam });
    s.row({ date: '2026-12-03', cents: -45678, category: 'Groceries' });
    s.row({ date: '2026-12-03', cents: -4210, category: 'Groceries', person: s.sam });
    s.installment(s.item({ name: 'Water bill', kind: 'bill' }), '2026-12-30', 9250);
    s.item({ name: 'Car loan', kind: 'loan', balanceCents: 900000, balanceAt: '2026-08-01T12:00:00.000Z' });
    recordBalanceSnapshot({ accountId: s.chequing, date: '2026-12-20', balanceCents: 412345, source: 'manual' });
    const { container } = await page();
    expect(container.textContent).toContain('You spent $42.10');
    for (const id of ['answer', 'todo', 'budget', 'coming-up', 'accounts', 'loans']) expect(block(id)).toBeNull();
    expect(container.textContent).not.toMatch(/income|left to spend|balance|owe|savings/i);
    expect(screen.queryByRole('combobox')).toBeNull();
    // No client part at all, so there is no prop to carry one.
    expect(container.querySelector('button, select, input')).toBeNull();
    expect(container.innerHTML).not.toMatch(/3,?100|120\.77|456\.78|498\.88|92\.50|9,?000|4,?123/);
  });

  it('is empty in words before the first purchase of the month', async () => {
    const { container } = await page({ person: String(s.alex), month: '2026-11' });
    expect(container.textContent).toContain('You spent $0.00 in December');
    expect(inBlock('where').getByText('Nothing yet this month')).toBeTruthy();
    expect(block('goals')).toBeNull();
  });
});
