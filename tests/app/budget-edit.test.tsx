// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { budgetHousehold, MONTH, NOW, textOf } from '../helpers/budget-page';
import type { SessionUser } from '@/lib/auth/session';
import { resolveBudget, rolloverStartMonth, setRollover } from '@/lib/budgets';
import { setPersonalBudgets } from '@/lib/personal-budgets';

let user: SessionUser;
let origin = 'http://nas.local:3000';
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => user }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin, host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn(), useRouter: () => ({ push: vi.fn() }) }));

let h: ReturnType<typeof budgetHousehold>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  origin = 'http://nas.local:3000';
  h = budgetHousehold((next) => {
    user = next;
  });
});
afterEach(() => {
  cleanup();
  h.t.cleanup();
  vi.useRealTimers();
});

const saved = (name: string, userId: number | null = null) =>
  resolveBudget(userId === null ? 'household' : 'personal', userId, h.category(name), MONTH);
const edit = async (params: Record<string, string> = {}) => {
  const view = await h.open(params);
  fireEvent.click(screen.getByRole('button', { name: /^(Edit budget|Set a budget)$/ }));
  return view;
};
const field = (name: string) => screen.getByLabelText(`Budget for ${name}`) as HTMLInputElement;
const type = (name: string, text: string) => fireEvent.change(field(name), { target: { value: text } });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const said = (line: string | RegExp) => waitFor(() => expect(textOf(screen.getAllByRole('status').at(-1))).toMatch(line));

describe('a field', () => {
  it('saves when it is left, says so, and Undo puts the old figure back', async () => {
    h.budget('Groceries', 600_00);
    await edit();
    expect(field('Groceries').value).toBe('600');
    type('Groceries', '650.50');
    expect(saved('Groceries')).toBe(600_00);
    fireEvent.blur(field('Groceries'));
    await said(/^Groceries is now \$650\.50\./);
    expect(saved('Groceries')).toBe(650_50);
    press('Undo');
    await said('Groceries is now $600.');
    expect(saved('Groceries')).toBe(600_00);
  });

  it('saves on Enter once, and not again when it is left', async () => {
    await edit();
    type('Groceries', '40');
    fireEvent.keyDown(field('Groceries'), { key: 'Enter' });
    fireEvent.blur(field('Groceries'));
    await said(/^Groceries is now \$40\./);
    expect(h.t.sqlite.prepare('select count(*) as n from budgets').get()).toEqual({ n: 1 });
  });

  it('an empty field takes the budget away', async () => {
    h.budget('Groceries', 600_00);
    await edit();
    type('Groceries', ' ');
    fireEvent.blur(field('Groceries'));
    await said(/^Groceries has no budget now\./);
    expect(saved('Groceries')).toBeNull();
  });

  it.each(['lots', '-5'])('explains %j beside the field, keeps it as typed, and saves nothing', async (text) => {
    h.budget('Groceries', 600_00);
    await edit();
    type('Groceries', text);
    fireEvent.blur(field('Groceries'));
    const why = await screen.findByRole('alert');
    expect(textOf(why)).toBe('Type an amount like 850, or leave it empty for no budget.');
    expect(field('Groceries').value).toBe(text);
    expect(field('Groceries').getAttribute('aria-describedby')).toBe(why.id);
    expect(field('Groceries').closest('.min-h-12')!.contains(why)).toBe(true);
    expect(saved('Groceries')).toBe(600_00);

    fireEvent.keyDown(field('Groceries'), { key: 'Escape' });
    expect(field('Groceries').value).toBe('600');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a refusal from the app the same way', async () => {
    await edit();
    origin = 'http://elsewhere.example';
    type('Groceries', '40');
    fireEvent.blur(field('Groceries'));
    expect(textOf(await screen.findByRole('alert'))).toBe('Cross-origin request rejected');
    expect(field('Groceries').value).toBe('40');
  });

  it('follows a figure that changed under it, and leaves one being typed alone', async () => {
    h.budget('Groceries', 600_00);
    h.budget('Coffee', 20_00);
    const { again } = await edit();
    type('Coffee', '2');
    h.budget('Groceries', 700_00);
    h.budget('Coffee', 30_00);
    await again();
    expect(field('Groceries').value).toBe('700');
    expect(field('Coffee').value).toBe('2');
  });

  it('an archived category has none', async () => {
    h.budget('Gas', 80_00);
    h.t.sqlite.prepare('update categories set is_archived = 1 where id = ?').run(h.category('Gas'));
    await edit();
    expect(screen.getByText('Gas')).toBeTruthy();
    expect(screen.queryByLabelText('Budget for Gas')).toBeNull();
  });
});

describe('a group', () => {
  it('has no field: it is the sum of the rows below, and "Everything else" is one of them', async () => {
    h.budget('Groceries', 600_00);
    h.budget('Food', 100_00);
    await edit();
    const food = screen.getByRole('group', { name: 'Food' });
    expect(textOf(food)).toContain('Sum of the rows below');
    expect(textOf(food)).toContain('of $700');
    expect(screen.queryByLabelText('Budget for Food')).toBeNull();
    type('Everything else in Food', '150');
    fireEvent.blur(field('Everything else in Food'));
    await said(/^Everything else in Food is now \$150\./);
    // Stored as the group's total: its other rows and this one.
    expect(saved('Food')).toBe(750_00);
    expect(saved('Groceries')).toBe(600_00);
  });

  it('shows "Everything else" only with a budget or spending this month', async () => {
    h.spend('Food', 12_00);
    h.budget('Transport', 90_00);
    h.spend('Housing', 30_00, { date: '2026-02-09' });
    await edit();
    expect(screen.getByRole('group', { name: 'Housing' })).toBeTruthy();
    const rest = screen.getAllByLabelText(/^Budget for Everything else in /).map((one) => one.getAttribute('aria-label'));
    expect(rest).toEqual(['Budget for Everything else in Food', 'Budget for Everything else in Transport']);
  });

  it('with no categories under it has its own field', async () => {
    await edit();
    type('Kids', '75');
    fireEvent.blur(field('Kids'));
    await said(/^Kids is now \$75\./);
    expect(saved('Kids')).toBe(75_00);
  });
});

describe('Done', () => {
  it('goes back to the figures', async () => {
    h.budget('Groceries', 600_00);
    await edit();
    expect(screen.getByText('Changes start in March 2026.')).toBeTruthy();
    expect(screen.queryByLabelText('Change month')).toBeNull();
    press('Done');
    await screen.findByRole('button', { name: 'Edit budget' });
    expect(screen.getByLabelText('Change month')).toBeTruthy();
  });

  it('stays on a figure it could not read', async () => {
    await edit();
    type('Groceries', 'lots');
    fireEvent.blur(field('Groceries'));
    await screen.findByRole('alert');
    press('Done');
    await waitFor(() => expect(document.activeElement).toBe(field('Groceries')));
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
  });

  it('waits for a save on its way, and stays when it is refused', async () => {
    await edit();
    origin = 'http://elsewhere.example';
    type('Groceries', '40');
    fireEvent.blur(field('Groceries'));
    press('Done');
    await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(field('Groceries')));
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
  });
});

describe('suggestions', () => {
  it('take the place of Left, and one can be used', async () => {
    h.steady('Groceries', 400_00);
    const { again } = await edit();
    expect(screen.getByText('Suggested')).toBeTruthy();
    expect(screen.queryByText('Left')).toBeNull();
    press(/^Use \$[\d,]+ for Groceries$/);
    await said(/^Groceries is now \$/);
    expect(saved('Groceries')).toBeGreaterThanOrEqual(400_00);
    await again();
    expect(screen.queryByRole('button', { name: /for Groceries$/ })).toBeNull();
  });

  it('never offer the same spending twice: not on its own row and again on "Everything else"', async () => {
    h.steady('Groceries', 400_00);
    h.steady('Food', 25_00);
    h.spend('Food', 5_00);
    h.steady('Gas', 80_00);
    h.budget('Transport', 90_00);
    await edit();
    expect(screen.getByRole('button', { name: /for Groceries$/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use $25 for Everything else in Food' })).toBeTruthy();
    // That row's budget already covers gas.
    expect(screen.queryByRole('button', { name: /for Gas$/ })).toBeNull();
    expect(screen.getByRole('button', { name: /for Everything else in Transport$/ })).toBeTruthy();
  });

  it('"Use all suggested" uses every one, over a typed figure too, and Undo puts back what was there', async () => {
    h.steady('Groceries', 400_00);
    h.steady('Gas', 80_00);
    h.budget('Gas', 95_50);
    const { again } = await edit();
    expect(screen.getAllByRole('button', { name: /^Use \$/ })).toHaveLength(2);
    press('Use all suggested');
    await said(/^Used 2 suggestions/);
    expect(saved('Groceries')).toBe(400_00);
    expect(saved('Gas')).toBe(80_00);
    await again();
    expect(screen.queryByRole('button', { name: /^Use / })).toBeNull();

    press('Undo');
    await said('2 budgets are back as they were.');
    expect(saved('Groceries')).toBeNull();
    expect(saved('Gas')).toBe(95_50);
    await again();
    expect(field('Gas').value).toBe('95.50');
    expect(screen.getByRole('button', { name: 'Use all suggested' })).toBeTruthy();
  });

  it('are not offered with too little to go on, nor for another month', async () => {
    h.spend('Groceries', 400_00);
    const first = await edit();
    expect(screen.queryByText('Suggested')).toBeNull();
    expect(screen.getByText('Left')).toBeTruthy();
    first.unmount();

    h.steady('Groceries', 400_00);
    await edit({ month: '2026-02' });
    expect(screen.queryByText('Suggested')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use all suggested' })).toBeNull();
  });
});

describe('unspent money', () => {
  const box = () => screen.getByRole('checkbox', { name: 'Roll over unspent money' }) as HTMLInputElement;

  it('rolls over from a tick under the row, and Undo keeps the month it had started in', async () => {
    h.budget('Groceries', 600_00, { month: '2026-01' });
    const groceries = h.category('Groceries');
    setRollover({ scope: 'household', userId: null, categoryId: groceries, enabled: true, startMonth: '2026-01' });
    await edit();
    expect(screen.queryByRole('checkbox')).toBeNull();
    press('Groceries');
    expect(box().checked).toBe(true);
    expect(screen.getByText('Includes $1,200 rolled over')).toBeTruthy();
    fireEvent.click(box());
    await said(/^Groceries: unspent money no longer rolls over\./);
    expect(rolloverStartMonth('household', null, groceries)).toBeNull();
    press('Undo');
    await said('Groceries: unspent money rolls over from now on.');
    expect(rolloverStartMonth('household', null, groceries)).toBe('2026-01');
  });

  it('says beside the tick why it did not change', async () => {
    await edit();
    press('Groceries');
    origin = 'http://elsewhere.example';
    fireEvent.click(box());
    expect(textOf(await screen.findByRole('alert'))).toBe('Cross-origin request rejected');
    await waitFor(() => expect(box().checked).toBe(false));
  });

  it("is an admin's choice for the household: a member sees where it stands, and only there", async () => {
    setRollover({ scope: 'household', userId: null, categoryId: h.category('Groceries'), enabled: true, startMonth: MONTH });
    h.as('sam');
    await edit();
    expect(screen.queryByRole('button', { name: 'Coffee' })).toBeNull();
    press('Groceries');
    expect(box().checked).toBe(true);
    expect(box().disabled).toBe(true);
    expect(screen.getByText('Only an admin can change this.')).toBeTruthy();
  });

  it("is a member's own choice in their own budget", async () => {
    setPersonalBudgets(true);
    h.as('sam');
    await edit({ person: String(h.sam.id) });
    type('Groceries', '60');
    fireEvent.blur(field('Groceries'));
    await said(/^Groceries is now \$60\./);
    expect(saved('Groceries', h.sam.id)).toBe(60_00);
    expect(saved('Groceries')).toBeNull();
    press('Groceries');
    await act(async () => {
      fireEvent.click(box());
    });
    await said(/^Groceries: unspent money rolls over from now on\./);
    expect(rolloverStartMonth('personal', h.sam.id, h.category('Groceries'))).toBe(MONTH);
  });
});
