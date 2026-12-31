// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { addItem } from '../helpers/items';
import type { SessionUser } from '@/lib/auth/session';
import { SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { billsOverview } from '@/lib/bills-list';
import { listRecurringMarkRules, recurringMarkFor, setRecurringMarks } from '@/lib/categorize/rules';
import { createManualTransaction } from '@/lib/transactions';
import { addInstallment, listInstallments } from '@/lib/warranty/installments';
import { SaidHere } from '@/components/ui/Said';
import { setBillMarkAction, undoBillMarkAction } from '@/app/(app)/bills/mark-actions';
import BillsPage from '@/app/(app)/bills/page';

let user: SessionUser;
let origin = 'http://nas.local:3000';
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => user }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin, host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: (href: string) => {
    throw new Error(`redirect ${href}`);
  },
}));

const TODAY = '2026-12-28';
let t: TestDb;
let alex: number;
let sam: number;
let chequing: number;

const as = (id: number, over: Partial<SessionUser> = {}) => {
  user = { id, name: 'Alex', username: 'alex', role: 'member', visibility: 'household', ...over };
};
const open = async (params: Record<string, string> = {}) =>
  render(<SaidHere>{await BillsPage({ searchParams: Promise.resolve(params) })}</SaidHere>);
const spend = (merchant: string, dates: readonly string[], cents: number | readonly number[]) => {
  dates.forEach((date, index) =>
    createManualTransaction({
      accountId: chequing,
      date,
      description: merchant,
      amountCents: -(typeof cents === 'number' ? cents : cents[index]!),
      categoryId: null,
      attributedUserId: alex,
      userId: alex,
      actorRole: 'admin',
    }),
  );
};
const textOf = (element: Element | null | undefined) => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
/** The row of a list or block that holds this name. */
const rowOf = (within_: HTMLElement, name: string) => {
  let at: HTMLElement | null = within(within_).getAllByText(name)[0]!;
  while (at !== null && !/\bgrid\b|\bflex min-h-12\b/.test(at.className)) at = at.parentElement;
  return at as HTMLElement;
};
const markOf = (merchant: string) => recurringMarkFor(merchant, listRecurringMarkRules());
const months = (day: string, list: readonly string[]) => list.map((month) => `${month}-${day}`);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T17:00:00.000Z') });
  origin = 'http://nas.local:3000';
  t = createSeededTestDb();
  alex = insertTestUser(t.db, { name: 'Alex', username: 'alex', role: 'admin' });
  sam = insertTestUser(t.db, { name: 'Sam', username: 'sam', role: 'member' });
  chequing = insertTestAccount(t.db, { type: 'chequing', ownerUserId: null });
  as(alex, { role: 'admin' });
});
afterEach(() => {
  cleanup();
  t.cleanup();
  vi.useRealTimers();
});

describe('the bills tab', () => {
  /** A power bill that varies, a streaming plan whose price rose, a phone plan somebody typed, a water bill with dates. */
  function seed() {
    spend('HARBOUR POWER', months('14', ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12']), [90_12, 131_40, 77_05, 160_33, 124_91]);
    spend('LANTERN STREAMING', months('03', ['2026-08', '2026-09', '2026-10', '2026-11']), 18_99);
    spend('LANTERN STREAMING', ['2026-12-03'], 20_99);
    setRecurringMarks({ merchants: ['LANTERN STREAMING'], mark: 'recurring', userId: alex, actorRole: 'admin' });
    addItem('subscription', { name: 'Phone plan', vendor: 'Birch Mobile', ownerUserId: alex, billingCycle: 'monthly', billingAmountCents: 45_00, purchaseDate: '2026-12-09' });
    const water = addItem('bill', { name: 'Water', vendor: 'Riverside Water', ownerUserId: alex });
    return { water, due: addInstallment({ itemId: water, dueDate: '2026-12-30', amountCents: 84_10 }) };
  }

  it('asks first, then what is due by month, then every month', async () => {
    seed();
    const { container } = await open();
    const order = ['Is HARBOUR POWER a bill?', 'Next 30 days', 'December', 'January', 'Every month'].map((words) =>
      textOf(container).indexOf(words),
    );
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(screen.getByText(/It comes back every month, but the amount changes\. Last time \$124\.91\./)).toBeTruthy();
  });

  it('gives each month its total, and Mark paid only to a bill paid by hand', async () => {
    seed();
    await open();
    const december = screen.getByRole('group', { name: 'December' });
    expect(textOf(december)).toContain('$84.10');
    expect(within(december).getByRole('button', { name: 'Mark paid: Water' })).toBeTruthy();
    const january = screen.getByRole('group', { name: 'January' });
    expect(within(january).queryByRole('button', { name: /Mark paid/ })).toBeNull();
    expect(textOf(rowOf(january, 'Phone plan'))).toContain('Jan 9');
  });

  it('says what a price went up from', async () => {
    seed();
    await open();
    expect(textOf(rowOf(screen.getByRole('group', { name: 'January' }), 'LANTERN STREAMING'))).toContain('monthly, up from $18.99');
  });

  it('lists every month largest first, and only a found charge can be told it is not a bill', async () => {
    seed();
    addItem('loan', { name: 'Car loan', vendor: 'Maple Auto', ownerUserId: alex, billingCycle: 'monthly', billingAmountCents: 412_00, currentBalanceCents: 900_000 });
    await open();
    const every = screen.getByRole('group', { name: 'Every month' });
    expect(textOf(every)).toMatch(/about \$\d/);
    const amounts = [...textOf(every).matchAll(/\$(\d+\.\d\d)/g)].map((match) => Number(match[1]));
    expect(amounts).toEqual([...amounts].sort((a, b) => b - a));
    expect(within(every).getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Not a bill: LANTERN STREAMING']);
    expect(within(every).getByRole('link', { name: 'Loan: Car loan' })).toBeTruthy();
    expect(textOf(rowOf(every, 'Phone plan'))).toContain('Birch Mobile, on the 9th');
  });

  it('puts every amount in the last column, at one width, with or without a button beside it', async () => {
    seed();
    addInstallment({ itemId: addItem('bill', { name: 'Property tax', ownerUserId: alex }), dueDate: '2027-01-17', amountCents: 980_00 });
    await open();
    /** The columns of a row from `sm` up. */
    const tracks = (row: Element) => /sm:grid-cols-\[(\S+)\]/.exec(row.className)![1]!.split('_');
    for (const name of ['December', 'January', 'Every month']) {
      const rows = [...screen.getByRole('group', { name }).querySelectorAll('.grid')];
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        const amount = [...row.children].find((cell) => /^\$[\d,.]+$/.test(textOf(cell)))!;
        const starts = [...amount.className.matchAll(/(?:^| )(?:sm:)?col-start-(\d)/g)].map((match) => Number(match[1]));
        expect(tracks(row).at(-1)).toBe('6rem');
        expect(starts.at(-1)).toBe(tracks(row).length);
      }
    }
    const january = screen.getByRole('group', { name: 'January' });
    // No room is held for a button where there is none.
    expect(tracks(rowOf(january, 'Phone plan'))).toHaveLength(3);
    expect(tracks(rowOf(january, 'Property tax'))).toHaveLength(4);
  });

  it('leaves the figure off a month that is the whole of the next 30 days', async () => {
    addItem('subscription', { name: 'Phone plan', ownerUserId: alex, billingCycle: 'monthly', billingAmountCents: 45_00, purchaseDate: '2027-01-09' });
    await open();
    const next = screen.getByRole('region', { name: 'Next 30 days' });
    expect(textOf(next).match(/\$45\.00/g)).toHaveLength(2);
    expect(textOf(within(next).getByRole('heading', { name: 'January' }).parentElement!.parentElement)).toBe('January');
  });

  it('has one filled button: the first Keep while there are questions, Add when there are none', async () => {
    const filled = () => screen.getAllByRole('button').filter((button) => button.className.includes('btn--primary')).map((button) => button.getAttribute('aria-label') ?? textOf(button));
    const dates = months('14', ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
    spend('HARBOUR POWER', dates, [90_12, 131_40, 77_05, 160_33, 124_91]);
    spend('RIVERSIDE WATER', dates, [40_12, 71_40, 27_05, 90_33, 54_91]);
    await open();
    expect(screen.getAllByRole('button', { name: /^Keep/ })).toHaveLength(2);
    expect(filled()).toEqual([screen.getAllByRole('button', { name: /^Keep/ })[0]!.getAttribute('aria-label')]);
    for (const merchant of ['HARBOUR POWER', 'RIVERSIDE WATER']) setRecurringMarks({ merchants: [merchant], mark: 'not_recurring', userId: alex, actorRole: 'admin' });
    cleanup();
    await open();
    expect(filled()).toEqual(['Add']);
  });

  it('marks a bill paid from its row, and takes it back', async () => {
    const { water } = seed();
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Mark paid: Water' }));
    const dialog = screen.getByRole('dialog', { name: /Mark Water paid/ });
    expect(within(dialog).queryByLabelText('From')).toBeNull();
    expect((within(dialog).getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mark paid' }));
    await screen.findByText('Water marked paid.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(listInstallments(water, TODAY, 30)[0]!.paidAt).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await screen.findByText('Water is not marked paid any more.');
    expect(listInstallments(water, TODAY, 30)[0]!.paidAt).toBeNull();
  });

  it('keeps a refused dialog open, with what was typed still in it', async () => {
    seed();
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Mark paid: Water' }));
    const paidOn = screen.getByLabelText('Paid on') as HTMLInputElement;
    paidOn.removeAttribute('max');
    fireEvent.change(paidOn, { target: { value: '2026-12-30' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Mark paid' }));
    await screen.findByText('The day it was paid cannot be after today.');
    expect((screen.getByLabelText('Paid on') as HTMLInputElement).value).toBe('2026-12-30');
  });

  it('names a bill that is in neither list, so it can still be opened', async () => {
    const old = addItem('subscription', { name: 'Old magazine', ownerUserId: alex, purchaseDate: '2024-01-05', warrantyMonths: 12 });
    const blank = addItem('subscription', { name: 'Gym', ownerUserId: alex });
    await open();
    expect(screen.getByText('Not counted (2)')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Old magazine' }).getAttribute('href')).toBe(`/bills/${old}`);
    expect(textOf(screen.getByRole('link', { name: 'Gym' }).closest('li'))).toContain('No amount yet');
    expect(blank).toBeGreaterThan(old);
  });

  it('has something to say, and to do, with nothing in it', async () => {
    await open();
    expect(screen.getByText('No bills yet')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Add a bill' }).getAttribute('href')).toBe('/bills/new?kind=bill');
  });
});

describe('Keep and Not a bill', () => {
  const varied = () => spend('HARBOUR POWER', months('14', ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12']), [90_12, 131_40, 77_05, 160_33, 124_91]);
  const mark = (fields: Record<string, string>) => {
    const data = new FormData();
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    return setBillMarkAction({}, data);
  };

  it('keeps it, says so, and takes it back', async () => {
    varied();
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Keep: HARBOUR POWER' }));
    await screen.findByText('HARBOUR POWER is kept as a bill.');
    expect(markOf('HARBOUR POWER')).toBe('recurring');
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await screen.findByText('Undone.');
    expect(markOf('HARBOUR POWER')).toBeNull();
  });

  it('stops counting it', async () => {
    varied();
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Not a bill: HARBOUR POWER' }));
    await screen.findByText('HARBOUR POWER is no longer counted as a bill.');
    expect(markOf('HARBOUR POWER')).toBe('not_recurring');
  });

  it('answers for every spelling of a store, and for one alone when the store is listed as two bills', async () => {
    const days = (day: string) => months(day, ['2026-09', '2026-10', '2026-11', '2026-12']);
    spend('STREAMBOX', days('03'), [18_99, 18_99, 18_99, 18_99]);
    spend('STREAMBOX *AB1CD2EF3', days('19'), [6_49, 6_49, 6_49, 6_49]);
    spend('PIXEL GYM', days('08'), [31_00, 31_00, 31_00, 31_00]);
    expect(await mark({ merchant: 'STREAMBOX *AB1CD2EF3', mark: 'not_recurring' })).toMatchObject({ changeId: expect.any(Number) });
    expect([markOf('STREAMBOX *AB1CD2EF3'), markOf('STREAMBOX')]).toEqual(['not_recurring', null]);
    // Keeping the other one leaves that answer as it is.
    await mark({ merchant: 'STREAMBOX', mark: 'recurring' });
    expect([markOf('STREAMBOX *AB1CD2EF3'), markOf('STREAMBOX')]).toEqual(['not_recurring', 'recurring']);
    await mark({ merchant: 'PIXEL GYM', mark: 'not_recurring' });
    spend('PIXEL GYM *CD2EF3GH4', days('08'), [31_00, 31_00, 31_00, 31_00]);
    const { ask, everyMonth } = billsOverview({ today: TODAY, viewer: user });
    expect([...ask, ...everyMonth].map((bill) => bill.merchant)).toEqual(['STREAMBOX']);
  });

  it('an answer about the bill under the bare name of the store leaves its other bill alone, both ways', async () => {
    const days = (day: string) => months(day, ['2026-09', '2026-10', '2026-11', '2026-12']);
    spend('STREAMBOX', days('03'), [18_99, 18_99, 18_99, 18_99]);
    spend('STREAMBOX *AB1CD2EF3', days('19'), [6_49, 6_49, 6_49, 6_49]);
    const listed = () => {
      const { ask, everyMonth } = billsOverview({ today: TODAY, viewer: user });
      return [...ask, ...everyMonth].map((bill) => bill.merchant).sort();
    };
    expect(await mark({ merchant: 'STREAMBOX', mark: 'not_recurring' })).toMatchObject({ changeId: expect.any(Number) });
    expect(listed()).toEqual(['STREAMBOX *AB1CD2EF3']);
    // The bare name is not listed any more, and its answer still stands.
    await mark({ merchant: 'STREAMBOX *AB1CD2EF3', mark: 'recurring' });
    expect([markOf('STREAMBOX'), listed()]).toEqual(['not_recurring', ['STREAMBOX *AB1CD2EF3']]);
  });

  it('marks only a store the list is showing', async () => {
    varied();
    expect(await mark({ merchant: 'SOMEWHERE ELSE', mark: 'recurring' })).toEqual({ error: 'That is not on the list any more.' });
    expect(await mark({ merchant: 'HARBOUR POWER', mark: 'maybe' })).toEqual({ error: 'Invalid request.' });
    expect(markOf('HARBOUR POWER')).toBeNull();
  });

  it('refuses a member who sees only their own, and another site', async () => {
    varied();
    as(sam, { visibility: 'self' });
    expect(await mark({ merchant: 'HARBOUR POWER', mark: 'recurring' })).toEqual({ error: SELF_ONLY_ERROR });
    expect(await undoBillMarkAction({}, new FormData())).toEqual({ error: SELF_ONLY_ERROR });
    as(alex);
    origin = 'http://elsewhere.example';
    expect((await mark({ merchant: 'HARBOUR POWER', mark: 'recurring' })).error).toBeTruthy();
    expect(markOf('HARBOUR POWER')).toBeNull();
  });
});

describe('the loans tab', () => {
  it('shows what is owing, largest first, with one short line under the bar', async () => {
    addItem('loan', { name: 'Car loan', vendor: 'Maple Auto', ownerUserId: alex, principalCents: 20_000_00, currentBalanceCents: 9_000_00 });
    const house = addItem('loan', { name: 'Mortgage', vendor: 'Birch Trust', ownerUserId: alex, principalCents: 400_000_00, currentBalanceCents: 299_120_00 });
    addItem('loan', { name: 'New one', ownerUserId: alex });
    await open({ tab: 'loans' });
    const cards = screen.getAllByRole('heading', { level: 2 }).map((heading) => textOf(heading.closest('li')));
    expect(cards[0]).toBe('MortgageBirch Trust$299,120.0025% paid off');
    expect(cards[1]).toContain('$9,000.00');
    expect(cards[2]).toContain('No balance yet');
    expect(screen.getByRole('link', { name: /Mortgage/ }).getAttribute('href')).toBe(`/bills/${house}`);
  });

  it('says to the cent what is owed to us, and that a loan at nothing is paid off, whatever else is known of it', async () => {
    addItem('loan', { name: 'Loan to Riley', ownerUserId: alex, loanDirection: 'lent', currentBalanceCents: 2_14 });
    addItem('loan', { name: 'Loan to Sam', ownerUserId: alex, loanDirection: 'lent', currentBalanceCents: 0 });
    await open({ tab: 'loans' });
    const cards = screen.getAllByRole('heading', { level: 2 }).map((heading) => textOf(heading.closest('li')));
    expect(cards[0]).toContain('$2.14owed to you');
    expect(cards[0]).not.toContain('Paid off');
    expect(cards[1]).toMatch(/\$0\.00Paid off$/);
  });

  it('is empty with a way forward', async () => {
    await open({ tab: 'loans' });
    expect(screen.getByRole('link', { name: 'Add a loan' }).getAttribute('href')).toBe('/bills/new?kind=loan');
  });
});

describe('the warranties tab', () => {
  it('lists cover that runs, folds what has ended, and offers a receipt to one without', async () => {
    const kettle = addItem('warranty', { name: 'Kettle', vendor: 'Harbour Home', priceCents: 89_00, ownerUserId: alex, purchaseDate: '2026-06-01', warrantyMonths: 24 });
    addItem('warranty', { name: 'Toaster', ownerUserId: alex, purchaseDate: '2020-06-01', warrantyMonths: 12 });
    await open({ tab: 'warranties' });
    const row = rowOf(document.body, 'Kettle');
    expect(textOf(row)).toContain('Harbour Home, $89');
    expect(textOf(row)).toContain('Ends Jun 1, 2028');
    expect(within(row).getByRole('link', { name: 'Add a receipt for Kettle' }).getAttribute('href')).toBe(`/bills/${kettle}#documents`);
    expect(screen.getByText('Ended (1)').closest('details')!.open).toBe(false);
  });

  it('searches names and stores, and says how many it found', async () => {
    addItem('warranty', { name: 'Kettle', vendor: 'Harbour Home', ownerUserId: alex });
    addItem('warranty', { name: 'Lamp', vendor: 'Birch Living', ownerUserId: alex });
    await open({ tab: 'warranties', q: 'kettle' });
    expect(screen.getByText('1 found for “kettle”.')).toBeTruthy();
    expect(screen.queryByText('Lamp')).toBeNull();
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('kettle');
  });
});

describe('who sees it, and by which address', () => {
  it('sends a member who sees only their own to Home, whatever the tab', async () => {
    as(sam, { visibility: 'self' });
    for (const tab of ['', 'loans', 'warranties']) await expect(BillsPage({ searchParams: Promise.resolve({ tab }) })).rejects.toThrow('redirect /dashboard');
  });

  it('opens the tab an old filtered link meant, and the bills for anything else', async () => {
    await open({ kind: 'loan' });
    expect(screen.getByRole('link', { name: 'Loans' }).getAttribute('aria-current')).toBe('page');
    cleanup();
    await open({ tab: 'nonsense', kind: 'subscription' });
    expect(screen.getByRole('link', { name: 'Bills' }).getAttribute('aria-current')).toBe('page');
  });

  it('offers the three things that can be added', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() =>
      expect(screen.getAllByRole('menuitem').map((item) => [textOf(item), item.getAttribute('href')])).toEqual([
        ['Bill or subscription', '/bills/new?kind=bill'],
        ['Loan', '/bills/new?kind=loan'],
        ['Warranty', '/bills/new?kind=warranty'],
      ]),
    );
  });
});
