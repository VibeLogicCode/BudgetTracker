// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { budgetHousehold, NOW, textOf } from '../helpers/budget-page';
import type { SessionUser } from '@/lib/auth/session';
import { addContribution, archiveGoal, createGoal, getGoal, listContributions, listGoals } from '@/lib/goals';
import { getSavingsTarget, saveSavingsTarget } from '@/lib/savings-target';
import { goalLines } from '@/app/(app)/budgets/goals';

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

const goal = (name: string, targetCents: number, over: { owner?: number; targetDate?: string } = {}) =>
  createGoal({ name, ownerUserId: over.owner ?? null, targetCents, targetDate: over.targetDate ?? null });
const put = (goalId: number, amountCents: number, date = '2026-03-04', note: string | null = null) =>
  addContribution({ goalId, userId: h.sam.id, amountCents, date, note });
const open = (params: Record<string, string> = {}) => h.open({ tab: 'goals', ...params });
const card = (name: string) => screen.getByRole('region', { name });
const press = (name: string | RegExp, within_: HTMLElement = document.body) => fireEvent.click(within(within_).getByRole('button', { name }));
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const said = (line: string | RegExp) => waitFor(() => expect(textOf(screen.getAllByRole('status').at(-1))).toMatch(line));

describe('the cards', () => {
  it('say whose goal it is, how far it is, and keep the history folded', async () => {
    const trip = goal('Trip to the coast', 3000_00);
    goal('New bike', 800_00, { owner: h.sam.id });
    put(trip, 1200_00, '2026-03-04', 'Birthday money');
    await open();
    expect(textOf(card('Trip to the coast'))).toContain('Shared');
    expect(textOf(card('Trip to the coast'))).toContain('$1,200 of $3,000');
    expect(textOf(card('New bike'))).toContain('Sam');
    const history = card('Trip to the coast').querySelector('details')!;
    expect(history.open).toBe(false);
    expect(textOf(history)).toBe('History (1)Mar 4, SamBirthday money$1,200Delete');
    expect(card('New bike').querySelector('details')).toBeNull();
  });

  it('with none, the page asks for the first', async () => {
    await open();
    expect(screen.getByText('No goals yet')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /archived$/ })).toBeNull();
  });

  it("a member changes shared goals and their own, not somebody else's", async () => {
    const theirs = goal('Alex’s guitar', 900_00, { owner: h.alex.id });
    put(theirs, 100_00);
    goal('Trip', 3000_00);
    goal('New bike', 800_00, { owner: h.sam.id });
    h.as('sam');
    await open();
    expect(within(card('Alex’s guitar')).queryAllByRole('button')).toEqual([]);
    expect(within(card('Trip')).getByRole('button', { name: 'Add money to Trip' })).toBeTruthy();
    expect(within(card('New bike')).getByRole('button', { name: 'Archive New bike' })).toBeTruthy();
    press('Add goal');
    expect(within(screen.getByLabelText('Who for')).getAllByRole('option').map(textOf)).toEqual(['Shared', 'Sam']);
  });
});

describe('adding a goal', () => {
  it('saves it and says so', async () => {
    await open();
    press('Add goal');
    fill('What for', 'New bike');
    fill('How much', '800');
    fill('Goal date (optional)', '2026-08-01');
    fireEvent.change(screen.getByLabelText('Who for'), { target: { value: String(h.sam.id) } });
    press('Add goal', screen.getByRole('dialog'));
    await said('Goal added.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(listGoals({ today: '2026-03-18' }, h.alex)).toMatchObject([
      { name: 'New bike', targetCents: 800_00, targetDate: '2026-08-01', ownerUserId: h.sam.id },
    ]);
  });

  it('keeps what was typed when it is refused', async () => {
    await open();
    press('Add goal');
    fill('What for', 'New bike');
    fill('How much', '0');
    press('Add goal', screen.getByRole('dialog'));
    expect(await screen.findByText('Enter how much it takes, above zero.')).toBeTruthy();
    expect((screen.getByLabelText('What for') as HTMLInputElement).value).toBe('New bike');
  });
});

describe('money in and out of a goal', () => {
  it('adds money, dated today, and Undo takes it out again', async () => {
    const trip = goal('Trip', 3000_00);
    await open();
    press('Add money to Trip');
    expect((screen.getByLabelText('Date') as HTMLInputElement).value).toBe('2026-03-18');
    fill('Amount', '100');
    press('Add money', screen.getByRole('dialog'));
    await said(/^\$100 added to Trip\./);
    expect(getGoal(trip, h.alex)?.savedCents).toBe(100_00);
    press('Undo');
    await said('Entry deleted.');
    expect(listContributions(trip, h.alex)).toEqual([]);
  });

  it('asks before it deletes an entry, which nothing brings back', async () => {
    const trip = goal('Trip', 3000_00);
    put(trip, 250_00);
    await open();
    press('Delete $250 from Mar 4');
    const dialog = screen.getByRole('dialog', { name: 'Delete $250 from Trip?' });
    expect(listContributions(trip, h.alex)).toHaveLength(1);
    press('Delete', dialog);
    await said('Entry deleted.');
    expect(listContributions(trip, h.alex)).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });
});

describe('archiving', () => {
  it('needs no question, because Undo and Restore bring it back', async () => {
    const trip = goal('Trip', 3000_00);
    const { again } = await open();
    press('Archive Trip');
    await said(/^Trip archived\./);
    await again();
    expect(screen.queryByRole('region', { name: 'Trip' })).toBeNull();
    expect(screen.getByText('No goals under way')).toBeTruthy();
    press('Undo');
    await said('Trip restored.');
    expect(getGoal(trip, h.alex)?.archived).toBe(false);
  });

  it('keeps archived goals behind a link, where they can be restored', async () => {
    const trip = goal('Trip', 3000_00);
    archiveGoal(trip, true);
    const hidden = await open();
    expect(screen.getByRole('link', { name: 'Show archived' }).getAttribute('href')).toBe('/budgets?tab=goals&archived=1');
    hidden.unmount();
    await open({ archived: '1' });
    expect(screen.getByRole('link', { name: 'Hide archived' }).getAttribute('href')).toBe('/budgets?tab=goals');
    expect(within(card('Trip')).queryByRole('button', { name: 'Add money to Trip' })).toBeNull();
    press('Restore Trip');
    await said(/^Trip restored\./);
    expect(getGoal(trip, h.alex)?.archived).toBe(false);
  });
});

describe('the savings share', () => {
  /** The paragraph it is written in. */
  const share = () => textOf(screen.getByRole('button', { name: /savings target$/ }).closest('p'));

  it('reads as a share of income with the figure Home takes off', async () => {
    h.add('PAYROLL', 5000_00, { categoryId: h.category('Salary'), source: 'manual', date: '2026-03-02' });
    saveSavingsTarget({ month: '2026-01', mode: 'percent', value: 15 });
    await open();
    expect(share()).toBe('Saving 15% of income each month ($750) Change');
  });

  it('changes from this month on, and Undo puts the old one back', async () => {
    saveSavingsTarget({ month: '2026-01', mode: 'percent', value: 15 });
    await open();
    press('Change the savings target');
    expect((screen.getByLabelText('Percent of income') as HTMLInputElement).value).toBe('15');
    fireEvent.change(screen.getByLabelText('How'), { target: { value: 'amount' } });
    // 15 percent is not 15 dollars.
    expect((screen.getByLabelText('Amount') as HTMLInputElement).value).toBe('');
    fill('Amount', '400');
    press('Save');
    await said(/^Savings target saved\./);
    expect(getSavingsTarget('2026-03')).toMatchObject({ mode: 'amount', value: 400_00 });
    expect(getSavingsTarget('2026-02')).toMatchObject({ mode: 'percent', value: 15 });
    press('Undo');
    await said('Savings target saved.');
    await waitFor(() => expect(getSavingsTarget('2026-03')).toMatchObject({ mode: 'percent', value: 15 }));
  });

  it('can be none, and is set again from there', async () => {
    saveSavingsTarget({ month: '2026-01', mode: 'amount', value: 400_00 });
    const { again } = await open();
    expect(share()).toBe('Saving $400 each month Change');
    press('Change the savings target');
    fireEvent.change(screen.getByLabelText('How'), { target: { value: 'none' } });
    expect(screen.queryByLabelText('Amount')).toBeNull();
    press('Save');
    await said(/^No savings target from now on\./);
    expect(getSavingsTarget('2026-03')).toBeNull();
    expect(getSavingsTarget('2026-02')).toMatchObject({ value: 400_00 });
    await again();
    expect(share()).toBe('No savings target. Set');
  });

  it('explains a figure it cannot use, in the dialog', async () => {
    await open();
    press('Set a savings target');
    fill('Percent of income', '150');
    press('Save');
    expect(await screen.findByText('Enter a whole percent from 1 to 100.')).toBeTruthy();
    expect(getSavingsTarget('2026-03')).toBeNull();
  });
});

describe('goalLines', () => {
  const pace = { avgMonthlyCents: 0, avgMonths: 0, remainingCents: 1800_00, requiredMonthlyCents: null, projectedFinishMonth: null, met: false, overdue: false };
  const lines = (targetDate: string | null, over: Partial<typeof pace> | Record<string, unknown> = {}) =>
    goalLines({ targetDate, pace: { ...pace, ...over } } as Parameters<typeof goalLines>[0], '2026-03-18');

  it.each([
    ['reached', '2026-08-01', { met: true }, ['Reached']],
    ['no date and no pace', null, {}, []],
    ['no date, a pace', null, { avgMonthlyCents: 300_00, avgMonths: 3, projectedFinishMonth: '2026-09' }, ['At $300 a month, done by September 2026']],
    ['a date, nothing put in lately', '2026-08-01', { requiredMonthlyCents: 360_00 }, ['Goal date Aug 1', 'Needs $360 a month']],
    [
      'a date and a pace',
      '2026-08-01',
      { requiredMonthlyCents: 360_00, avgMonthlyCents: 300_00, avgMonths: 3 },
      ['Goal date Aug 1', 'Needs $360 a month, gets about $300'],
    ],
    ['a date gone by', '2026-02-01', { overdue: true }, ['Goal date Feb 1 has passed, $1,800 to go']],
  ])('%s', (_name, targetDate, over, expected) => {
    expect(lines(targetDate, over)).toEqual(expected);
  });
});
