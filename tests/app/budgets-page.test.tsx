// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { budgetHousehold, NOW, textOf } from '../helpers/budget-page';
import type { SessionUser } from '@/lib/auth/session';
import { setRollover } from '@/lib/budgets';
import { assignTransactionToLoan } from '@/lib/loans';
import { setPersonalBudgets } from '@/lib/personal-budgets';
import { PLACES } from '@/lib/places';
import { setLoanPart, setTransactionSplits } from '@/lib/splits';
import { addInstallment } from '@/lib/warranty/installments';
import { setBudgetCategory } from '@/lib/warranty/items';
import { addItem } from '../helpers/items';

let user: SessionUser;
let origin = 'http://nas.local:3000';
const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => user }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin, host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: (href: string) => {
    throw new Error(`redirect ${href}`);
  },
  useRouter: () => router,
}));

let h: ReturnType<typeof budgetHousehold>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  origin = 'http://nas.local:3000';
  router.push.mockClear();
  h = budgetHousehold((next) => {
    user = next;
  });
});
afterEach(() => {
  cleanup();
  h.t.cleanup();
  vi.useRealTimers();
});

const group = (name: string) => screen.getByRole('group', { name });
const unfold = (name: string) => fireEvent.click(within(group(name)).getByRole('button', { name }));
/** The line of a block that holds this category. */
const lineOf = (name: string) => screen.getByRole('button', { name }).closest('.min-h-12') as HTMLElement;
const overPart = (element: HTMLElement) => element.querySelector('[data-part="over"]');

describe('who may open it', () => {
  it.each<Record<string, string>>([{}, { tab: 'goals' }])('sends a self-only member to Home: %j', async (params) => {
    h.as('riley');
    await expect(h.open(params)).rejects.toThrow('redirect /dashboard');
  });
});

describe('the rows', () => {
  it('draws one block per group, its categories inside, and says what is left', async () => {
    h.spend('Groceries', 420_00);
    h.spend('Coffee', 12_40);
    h.spend('Utilities', 90_00);
    h.budget('Groceries', 600_00);
    h.budget('Utilities', 150_00);
    await h.open();

    expect(screen.getAllByRole('group').map((block) => textOf(within(block).getByRole('heading', { level: 2 })))).toEqual(['Housing', 'Food']);
    expect(textOf(group('Food'))).toContain('$432 spent');
    unfold('Food');
    expect(textOf(lineOf('Groceries'))).toBe('Groceries$420 spentof $600$180 left');
    // No budget: what was spent, and nothing to measure it against.
    expect(textOf(lineOf('Coffee'))).toBe('Coffee$12 spent');
    expect(lineOf('Coffee').querySelector('[data-part]')).toBeNull();
    expect(screen.queryByText('Restaurants')).toBeNull();
  });

  it('shows how far over a row went, and starts with its group open', async () => {
    h.spend('Restaurants', 387_00);
    h.spend('Groceries', 100_00);
    h.spend('Utilities', 90_00);
    h.budget('Restaurants', 250_00);
    h.budget('Groceries', 600_00);
    h.budget('Utilities', 150_00);
    await h.open();

    const over = within(lineOf('Restaurants')).getByText('$137 over');
    expect(over.className).toContain('text-negative');
    expect(overPart(lineOf('Restaurants'))).not.toBeNull();
    expect(overPart(lineOf('Groceries'))).toBeNull();
    expect(within(group('Food')).getByRole('button', { name: 'Food' }).getAttribute('aria-expanded')).toBe('true');
    expect(within(group('Housing')).getByRole('button', { name: 'Housing' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps an archived category that was spent in, and says so', async () => {
    h.spend('Gas', 40_00);
    h.t.sqlite.prepare('update categories set is_archived = 1 where id = ?').run(h.category('Gas'));
    await h.open();
    unfold('Transport');
    expect(textOf(lineOf('Gas'))).toBe('GasArchived$40 spent');
  });

  it('says what rolled over and what it is for', async () => {
    const tax = h.category('Property Tax');
    h.budget('Property Tax', 450_00, { month: '2026-02' });
    setRollover({ scope: 'household', userId: null, categoryId: tax, enabled: true, startMonth: '2026-02' });
    const bill = addItem('bill', { name: 'City tax', vendor: 'City', ownerUserId: h.alex.id });
    setBudgetCategory(bill, tax);
    addInstallment({ itemId: bill, dueDate: '2026-06-30', amountCents: 1800_00 });
    await h.open();
    unfold('Housing');
    expect(textOf(lineOf('Property Tax'))).toBe('Property TaxIncludes $450 rolled over$0 spentof $900$900 left');
    fireEvent.click(screen.getByRole('button', { name: 'Property Tax' }));
    expect(screen.getByText('Saving up for City tax: $450 of $1,800 by Jun 30.')).toBeTruthy();
  });
});

describe('the line on top', () => {
  it('compares budgeted spending with the plan, and names the rest apart', async () => {
    h.spend('Groceries', 420_00);
    h.spend('Coffee', 12_00);
    h.spend(null, 57_50);
    h.budget('Groceries', 600_00);
    const { container } = await h.open();
    expect(textOf(container)).toContain('$420 spent of $600 planned, $180 left.');
    expect(textOf(container)).toContain('$12 more went to categories without a budget.');
    expect(textOf(container)).toContain('$58 more has no category yet. Review');
    expect(screen.getByRole('link', { name: 'Review' }).getAttribute('href')).toBe(PLACES.review.href);
  });

  it('points at the list when Review would not show all of it', async () => {
    // A loan payment is spending, and Review leaves loan payments out.
    const txnId = h.spend(null, 180_00);
    const itemId = addItem('loan', { name: 'Car loan', ownerUserId: h.alex.id, loanDirection: 'owed' });
    assignTransactionToLoan({ viewer: h.alex, txnId, itemId });
    await h.open();
    expect(screen.queryByRole('link', { name: 'Review' })).toBeNull();
    const link = screen.getByRole('link', { name: 'See them' });
    expect(link.getAttribute('href')).toMatch(/^\/transactions\?.*from=2026-03-01&to=2026-03-31/);
  });

  it('says how far over the whole month is', async () => {
    h.spend('Groceries', 700_00);
    h.budget('Groceries', 600_00);
    const { container } = await h.open();
    expect(textOf(container)).toContain('$700 spent of $600 planned, $100 over.');
  });

  it('before the first budget it offers to set one, as the one filled button', async () => {
    h.spend('Groceries', 420_00);
    const { container } = await h.open();
    expect(textOf(container)).toContain('$420 spent. No budget yet.');
    expect(screen.getByRole('button', { name: 'Set a budget' }).className).toContain('btn--primary');
  });

  it('a month with nothing in it says so', async () => {
    await h.open({ month: '2025-06' });
    expect(screen.getByText('Nothing spent in June 2025.')).toBeTruthy();
  });

  it('a month it cannot read is this month', async () => {
    h.spend('Groceries', 420_00);
    const { container } = await h.open({ month: '2026-13' });
    expect(textOf(container)).toContain('$420 spent');
  });
});

describe('whose budget', () => {
  it('has no person choice while personal budgets are off, whatever the address asks for', async () => {
    h.spend('Groceries', 420_00);
    h.budget('Groceries', 600_00);
    h.budget('Groceries', 50_00, { person: 'sam' });
    const { container } = await h.open({ person: String(h.sam.id) });
    expect(screen.queryByLabelText('Whose budget')).toBeNull();
    expect(textOf(container)).toContain('of $600 planned');
  });

  describe('with personal budgets on', () => {
    beforeEach(() => {
      setPersonalBudgets(true);
      h.spend('Groceries', 420_00, { person: 'alex' });
      h.spend('Groceries', 20_00, { person: 'sam' });
      h.budget('Groceries', 600_00);
      h.budget('Groceries', 50_00, { person: 'sam' });
    });

    it('shows one person, and a new choice keeps the month', async () => {
      const { container } = await h.open({ person: String(h.sam.id), month: '2026-03' });
      expect(textOf(container)).toContain('$20 spent of $50 planned');
      const pick = screen.getByLabelText('Whose budget') as HTMLSelectElement;
      expect(pick.value).toBe(String(h.sam.id));
      fireEvent.change(pick, { target: { value: '' } });
      expect(router.push).toHaveBeenCalledWith('/budgets?month=2026-03', { scroll: false });
      fireEvent.change(pick, { target: { value: String(h.alex.id) } });
      expect(router.push).toHaveBeenLastCalledWith(`/budgets?month=2026-03&person=${h.alex.id}`, { scroll: false });
    });

    it.each(['999', 'somebody', ''])('a person nobody is reads as the household: %j', async (person) => {
      const { container } = await h.open({ person });
      expect(textOf(container)).toContain('$440 spent of $600 planned');
    });

    it("a member edits the household's budget and their own, not somebody else's", async () => {
      h.as('sam');
      const mine = await h.open({ person: String(h.sam.id) });
      expect(screen.getByRole('button', { name: 'Edit budget' })).toBeTruthy();
      mine.unmount();
      const all = await h.open();
      expect(screen.getByRole('button', { name: 'Edit budget' })).toBeTruthy();
      all.unmount();
      await h.open({ person: String(h.alex.id) });
      expect(screen.queryByRole('button', { name: /budget$/ })).toBeNull();
    });
  });
});

describe('the purchases of a row', () => {
  const purchases = (name: string) => screen.findByRole('list', { name: `${name} this month` });

  it('lists them newest first, and opens one', async () => {
    h.spend('Groceries', 40_00, { merchant: 'MAPLE GROCER', date: '2026-03-02' });
    h.spend('Groceries', 12_50, { merchant: 'CORNER SHOP', date: '2026-03-11' });
    h.spend('Groceries', 99_00, { date: '2026-02-11' });
    await h.open();
    unfold('Food');
    const row = screen.getByRole('button', { name: 'Groceries' });
    fireEvent.click(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    const list = await purchases('Groceries');
    expect(within(list).getAllByRole('listitem').map(textOf)).toEqual(['Mar 11CORNER SHOP−$12.50', 'Mar 2MAPLE GROCER−$40.00']);

    fireEvent.click(within(list).getByRole('button', { name: /CORNER SHOP/ }));
    const panel = await screen.findByRole('dialog', { name: 'CORNER SHOP' });
    expect(await within(panel).findByText('−$12.50')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('says what one was part of: a purchase partly on a loan, or a split', async () => {
    const work = addItem('loan', { name: 'Work expenses', ownerUserId: h.alex.id, currentBalanceCents: 10_00, loanDirection: 'lent' });
    const [partly, split] = [h.spend('Groceries', 50_00, { merchant: 'MAPLE GROCER' }), h.spend('Groceries', 12_00, { merchant: 'CORNER SHOP' })];
    setLoanPart({ txnId: partly, itemId: work, amountCents: 40_00, viewer: h.alex });
    const parts = ['Groceries', 'Coffee'].map((name) => ({ categoryId: h.category(name), amountCents: -6_00 }));
    setTransactionSplits({ txnId: split, parts, userId: h.alex.id });
    await h.open();
    unfold('Food');
    fireEvent.click(screen.getByRole('button', { name: 'Groceries' }));
    const said = within(await purchases('Groceries')).getAllByRole('listitem').map(textOf);
    expect(said).toEqual(expect.arrayContaining([expect.stringContaining('MAPLE GROCER, part of $50.00−$10.00'), expect.stringContaining('CORNER SHOP, part of a split−$6.00')]));
  });

  it('drops one that was deleted in the panel, and says so', async () => {
    h.spend('Groceries', 40_00, { merchant: 'MAPLE GROCER' });
    h.spend('Groceries', 12_50, { merchant: 'CORNER SHOP' });
    await h.open();
    unfold('Food');
    fireEvent.click(screen.getByRole('button', { name: 'Groceries' }));
    const list = await purchases('Groceries');
    fireEvent.click(within(list).getByRole('button', { name: /CORNER SHOP/ }));
    const panel = await screen.findByRole('dialog', { name: 'CORNER SHOP' });
    fireEvent.click(await within(panel).findByRole('button', { name: 'More for CORNER SHOP' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete…' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete this transaction?' })).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(within(list).queryByText('CORNER SHOP')).toBeNull());
    expect(textOf(list)).toContain('MAPLE GROCER');
    expect(textOf(screen.getAllByRole('status').at(-1))).toBe('CORNER SHOP deleted.');
  });

  it('"Everything else" with a budget lists every category it answers for', async () => {
    h.budget('Food', 200_00);
    h.spend('Coffee', 5_00, { merchant: 'BEAN BAR' });
    h.spend('Food', 8_00, { merchant: 'MARKET STALL' });
    await h.open();
    unfold('Food');
    fireEvent.click(screen.getByRole('button', { name: 'Everything else in Food' }));
    const list = await purchases('Everything else in Food');
    expect(textOf(list)).toContain('BEAN BAR');
    expect(textOf(list)).toContain('MARKET STALL');
  });

  it('starts with ten of a long list', async () => {
    for (let day = 1; day <= 12; day += 1) h.spend('Coffee', 5_00, { date: `2026-03-${String(day).padStart(2, '0')}` });
    await h.open();
    unfold('Food');
    fireEvent.click(screen.getByRole('button', { name: 'Coffee' }));
    const list = await purchases('Coffee');
    expect(within(list).getAllByRole('listitem')).toHaveLength(10);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 12' }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(12);
  });

  it('says why it could not read them, and tries again', async () => {
    h.spend('Coffee', 5_00);
    await h.open();
    unfold('Food');
    origin = 'http://elsewhere.example';
    fireEvent.click(screen.getByRole('button', { name: 'Coffee' }));
    const alert = await screen.findByRole('alert');
    origin = 'http://nas.local:3000';
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(textOf(await purchases('Coffee'))).toContain('−$5.00');
  });
});
