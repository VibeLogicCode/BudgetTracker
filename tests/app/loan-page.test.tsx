// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { categoryIdByName, createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { addItem } from '../helpers/items';
import type { SessionUser } from '@/lib/auth/session';
import { itemLedger, listLoanAnchors, listLoanRules, listRateHistory, setLoanAnchor } from '@/lib/loans';
import { setTransactionSplits } from '@/lib/splits';
import { getWarrantyItem, type WarrantyInput } from '@/lib/warranty/items';
import { SaidHere } from '@/components/ui/Said';
import ItemPage from '@/app/(app)/bills/[id]/page';

let user: SessionUser;
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => user }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: (href: string) => {
    throw new Error(`redirect ${href}`);
  },
  notFound: () => {
    throw new Error('not found');
  },
}));

let t: TestDb;
let alex: number;
let sam: number;
let chequing: number;

const as = (id: number, over: Partial<SessionUser> = {}) => {
  user = { id, name: 'Alex', username: 'alex', role: 'member', visibility: 'household', ...over };
};
const open = async (id: number | string) => render(<SaidHere>{await ItemPage({ params: Promise.resolve({ id: String(id) }) })}</SaidHere>);
/** The page again, after a save: what a refresh would bring. */
const reopen = async (id: number) => {
  cleanup();
  return open(id);
};
const textOf = (element: Element | null | undefined) => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const dialog = () => screen.getByRole('dialog');
const fold = (name: string) => screen.getByRole('heading', { level: 2, name }).closest('details') as HTMLDetailsElement;

const mortgage = (over: Partial<WarrantyInput> = {}) =>
  addItem('loan', {
    name: 'Mortgage',
    vendor: 'Birch Trust',
    ownerUserId: alex,
    purchaseDate: '2026-09-01',
    principalCents: 400_000_00,
    currentBalanceCents: 300_000_00,
    balanceAsOfDate: '2026-10-01',
    interestRateBps: 500,
    interestRateBasis: 'apr_monthly',
    billingCycle: 'monthly',
    billingAmountCents: 2_145_00,
    ...over,
  });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T17:00:00.000Z') });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ owingCents: null }))));
  t = createSeededTestDb();
  alex = insertTestUser(t.db, { name: 'Alex', username: 'alex', role: 'admin' });
  sam = insertTestUser(t.db, { name: 'Sam', username: 'sam', role: 'member' });
  chequing = insertTestAccount(t.db, { name: 'Joint chequing', type: 'chequing', ownerUserId: null });
  as(alex, { role: 'admin' });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  t.cleanup();
  vi.useRealTimers();
});

async function record(id: number, amount: string, paidOn: string) {
  fireEvent.click(button('Record a payment'));
  fireEvent.change(within(dialog()).getByLabelText('Amount'), { target: { value: amount } });
  fireEvent.change(within(dialog()).getByLabelText('Paid on'), { target: { value: paidOn } });
  fireEvent.click(within(dialog()).getByRole('button', { name: 'Record' }));
  await screen.findByText(/^Payment of/);
  await reopen(id);
}

describe('a loan page', () => {
  it('says one figure big, with how far along it is under the bar', async () => {
    await open(mortgage());
    const big = document.querySelectorAll('[data-hero]');
    expect(big).toHaveLength(1);
    expect(textOf(big[0]!.parentElement)).toMatch(/^\$30\d,\d{3} ?owing today$/);
    expect(textOf(screen.getByRole('region', { name: 'Owing today' }))).toMatch(/\d+% paid off\. .*5%\./);
    expect(screen.getByRole('link', { name: 'Back to loans' }).getAttribute('href')).toBe('/bills?tab=loans');
  });

  it('has the three things to do, one of them filled', async () => {
    await open(mortgage());
    for (const name of ['Update balance', 'Record a payment', 'Edit']) expect(button(name)).toBeTruthy();
    expect([...document.querySelectorAll('.btn--primary')].map(textOf)).toEqual(['Record a payment']);
  });

  it('folds everything else, and keeps all of it', async () => {
    const id = mortgage({ warrantyMonths: 300, notes: 'Renews every five years' });
    setLoanAnchor({ itemId: id, asOfDate: '2026-12-01', balanceCents: 301_000_00, source: 'reconcile', actorUserId: alex, note: 'From the annual letter' });
    await open(id);
    const details = fold('Interest details');
    expect(details.open).toBe(false);
    const words = textOf(details);
    for (const part of ['Month by month', 'Balances from statements', 'Payments found by name', 'Original amount$400,000.00', 'From the annual letter', 'Renews every five years', 'Yearly rate, one twelfth charged each month']) {
      expect(words).toContain(part);
    }
    expect(within(details).getByRole('link', { name: 'Download as a spreadsheet', hidden: true }).getAttribute('href')).toBe(`/api/loans/${id}/ledger.csv`);
    expect(fold('Documents (0)').open).toBe(false);
    expect(textOf(fold('Documents (0)'))).toContain('No statements added yet.');
  });

  it('splits each payment into interest and what came off the loan', async () => {
    const id = mortgage();
    await open(id);
    await record(id, '2145.00', '2026-11-03');
    const payments = screen.getByRole('region', { name: 'Payments' });
    const [row] = within(payments).getAllByRole('listitem');
    const split = /\$([\d,]+) interest, \$([\d,]+) off the loan/.exec(textOf(row))!;
    const [interest, off] = [split[1]!, split[2]!].map((part) => Number(part.replace(',', '')));
    expect(interest).toBeGreaterThan(1_000);
    expect(interest + off).toBe(2_145);
    expect(textOf(row)).toContain('Nov 3');
    expect(textOf(row)).toContain('$2,145.00');
  });

  it('writes a payment as an ordinary transaction from the account chosen', async () => {
    const id = mortgage();
    await open(id);
    fireEvent.click(button('Record a payment'));
    expect((within(dialog()).getByLabelText('Amount') as HTMLInputElement).value).toBe('2145.00');
    expect(textOf(within(dialog()).getByLabelText('From'))).toBe('Joint chequing');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Record' }));
    await screen.findByText(/^Payment of \$2,145\.00/);
    expect(t.sqlite.prepare('select date, amount_cents, account_id from transactions').all()).toEqual([
      { date: '2026-12-28', amount_cents: -2_145_00, account_id: chequing },
    ]);
  });

  it('says how much of a transaction is on it when that is not all', async () => {
    const id = mortgage();
    await open(id);
    await record(id, '2145.00', '2026-11-03');
    await record(id, '500.00', '2026-12-03');
    const [first, second] = itemLedger(id, user).rows;
    const spent = categoryIdByName(t.db, 'Groceries');
    setTransactionSplits({
      txnId: second!.txnId,
      parts: [{ categoryId: spent, loanItemId: id, amountCents: -1_700_00 }, { categoryId: spent, amountCents: -445_00 }],
      userId: alex,
      viewer: user,
    });
    await reopen(id);
    const amounts = within(screen.getByRole('region', { name: 'Payments' })).getAllByRole('listitem').map((row) => textOf(row.querySelector('b.text-right')));
    expect(amounts).toEqual(['$500.00', '$1,700.00 of $2,145.00']);
    expect(first!.amountCents).toBe(-500_00);
  });

  it('unlinks a payment and leaves the transaction', async () => {
    const id = mortgage();
    await open(id);
    await record(id, '500', '2026-11-03');
    fireEvent.click(button(/^Unlink/));
    await screen.findByText('Unlinked. The transaction itself is untouched.');
    expect(itemLedger(id, user).rows).toEqual([]);
    expect(t.sqlite.prepare('select count(*) as n from transactions').get()).toEqual({ n: 1 });
  });

  it('takes a new balance from Update balance', async () => {
    const id = mortgage();
    await open(id);
    fireEvent.click(button('Update balance'));
    fireEvent.change(within(dialog()).getByLabelText('Balance on the statement'), { target: { value: '299,500.00' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Update' }));
    await screen.findByText('Balance updated from the statement of Dec 28.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(getWarrantyItem(id, user)!.currentBalanceCents).toBe(299_500_00);
  });

  it('withdraws a balance that was typed wrong', async () => {
    const id = mortgage();
    setLoanAnchor({ itemId: id, asOfDate: '2026-12-01', balanceCents: 30_00, source: 'reconcile', actorUserId: alex });
    await open(id);
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw the balance of Dec 1', hidden: true }));
    await screen.findByText(/^Statement withdrawn/);
    expect(listLoanAnchors(id).find((anchor) => anchor.asOfDate === '2026-12-01')!.retractedAt).not.toBeNull();
    await reopen(id);
    expect(textOf(fold('Interest details'))).toContain('Withdrawn');
  });

  it('opens every entry, with the working behind a charge', async () => {
    await open(mortgage());
    fireEvent.click(screen.getByRole('button', { name: 'Show every entry', hidden: true }));
    const table = within(dialog()).getByRole('table');
    expect(within(table).getAllByRole('columnheader').map(textOf)).toEqual(['Date', 'Amount', 'Balance']);
    fireEvent.click(within(table).getAllByRole('button', { name: 'Interest posted' })[0]!);
    expect(textOf(table)).toContain('5.00%. Yearly rate, one twelfth charged each month.');
  });

  it('adds and deletes a name that finds payments, with the last year only on request', async () => {
    const id = mortgage();
    await open(id);
    fireEvent.click(screen.getByRole('button', { name: 'Add a name', hidden: true }));
    expect((within(dialog()).getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    fireEvent.change(within(dialog()).getByLabelText('Name contains'), { target: { value: 'BIRCH TRUST' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Add name' }));
    await screen.findByText(/^Name added/);
    expect(listLoanRules(id).map((rule) => rule.merchantContains)).toEqual(['BIRCH TRUST']);
    await reopen(id);
    fireEvent.click(screen.getByRole('button', { name: 'Delete BIRCH TRUST', hidden: true }));
    await screen.findByText(/^Name deleted/);
    expect(listLoanRules(id)).toEqual([]);
  });

  it('says no payments are linked, with the one thing that finds them beside it', async () => {
    const id = mortgage();
    await open(id);
    const payments = screen.getByRole('region', { name: 'Payments' });
    expect(textOf(payments)).toBe('PaymentsNo payments linked yet.Find payments by name');
    fireEvent.click(within(payments).getByRole('button', { name: 'Find payments by name' }));
    fireEvent.change(within(dialog()).getByLabelText('Name contains'), { target: { value: 'BIRCH TRUST' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Add name' }));
    await vi.waitFor(() => expect(listLoanRules(id).map((rule) => rule.merchantContains)).toEqual(['BIRCH TRUST']));
  });

  it('works the balance out again, once there is a payment to go through', async () => {
    const id = mortgage();
    await open(id);
    expect(screen.queryByRole('button', { name: 'Work it out again', hidden: true })).toBeNull();
    await record(id, '500', '2026-11-03');
    fireEvent.click(screen.getByRole('button', { name: 'Work it out again', hidden: true }));
    await screen.findByText(/^Worked out again/);
  });
});

describe('a loan that is not set up yet', () => {
  it('asks for a balance instead of showing a dash', async () => {
    await open(addItem('loan', { name: 'Car loan', ownerUserId: alex }));
    expect(screen.getByText(/^No balance yet/)).toBeTruthy();
    expect(document.querySelectorAll('[data-hero]')).toHaveLength(0);
  });

  it('asks how a rate is charged rather than guessing, and opens Edit on that question', async () => {
    const id = addItem('loan', { name: 'Car loan', ownerUserId: alex, currentBalanceCents: 9_000_00, interestRateBps: 650, interestRateBasis: 'apr_monthly' });
    // As a loan from before the question was asked still is.
    t.sqlite.prepare('update warranty_items set interest_rate_basis = null where id = ?').run(id);
    await open(id);
    fireEvent.click(button('Choose how it is charged'));
    expect(document.activeElement).toBe(within(dialog()).getByLabelText('How the rate is charged'));
  });
});

describe('money lent out', () => {
  it('reads the other way round', async () => {
    const id = addItem('loan', { name: 'Loan to Riley', vendor: 'Riley', ownerUserId: alex, loanDirection: 'lent', principalCents: 1_000_00, currentBalanceCents: 600_00 });
    await open(id);
    expect(textOf(document.querySelector('[data-hero]')!.parentElement)).toBe('$600owed to you today');
    expect(textOf(fold('Interest details'))).toContain('BorrowerRiley');
    fireEvent.click(button('Record a payment'));
    expect(within(dialog()).getByLabelText('Amount they paid')).toBeTruthy();
    expect(within(dialog()).getByLabelText('Into')).toBeTruthy();
  });
});

describe('editing a loan', () => {
  it('saves a new name without putting back a balance that moved while the form was open', async () => {
    const id = mortgage();
    await open(id);
    fireEvent.click(button('Edit'));
    fireEvent.change(within(dialog()).getByLabelText('Name'), { target: { value: 'House' } });
    t.sqlite.prepare('update warranty_items set current_balance_cents = 1234500 where id = ?').run(id);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save' }));
    await screen.findByText('Loan updated.');
    expect(getWarrantyItem(id, user)).toMatchObject({ name: 'House', currentBalanceCents: 1_234_500, kind: 'loan', interestRateBasis: 'apr_monthly' });
  });

  it('asks from when only once the rate is changed', async () => {
    await open(mortgage());
    fireEvent.click(button('Edit'));
    expect(within(dialog()).queryByLabelText('New rate starts')).toBeNull();
    fireEvent.change(within(dialog()).getByLabelText('Rate, %'), { target: { value: '4.65' } });
    expect((within(dialog()).getByLabelText('New rate starts') as HTMLInputElement).value).toBe('2026-12-28');
  });

  /** The form used to pair today's figure with the last statement's date, so retyping it counted everything since then twice. */
  it('counts a new balance from today, and asks for a date only once the balance is changed', async () => {
    const id = mortgage();
    await open(id);
    await record(id, '2145.00', '2026-11-03');
    fireEvent.click(button('Edit'));
    const from = () => within(dialog()).queryByLabelText('The balance is from') as HTMLInputElement | null;
    const owing = within(dialog()).getByLabelText('Owing') as HTMLInputElement;
    expect(from()).toBeNull();
    fireEvent.change(owing, { target: { value: '299000.00' } });
    expect(from()!.value).toBe('2026-12-28');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save' }));
    await screen.findByText('Loan updated.');
    expect(getWarrantyItem(id, user)!.currentBalanceCents).toBe(299_000_00);
    expect(listLoanAnchors(id).at(-1)).toMatchObject({ asOfDate: '2026-12-28', balanceCents: 299_000_00 });
  });

  it('takes the statement’s own date for a balance copied from one', async () => {
    const id = mortgage();
    await open(id);
    fireEvent.click(button('Edit'));
    fireEvent.change(within(dialog()).getByLabelText('Owing'), { target: { value: '299500.00' } });
    fireEvent.change(within(dialog()).getByLabelText('The balance is from'), { target: { value: '2026-12-15' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save' }));
    await screen.findByText('Loan updated.');
    expect(listLoanAnchors(id).at(-1)).toMatchObject({ asOfDate: '2026-12-15', balanceCents: 299_500_00 });
  });

  it('keeps what was typed when the save is refused', async () => {
    await open(mortgage());
    fireEvent.click(button('Edit'));
    fireEvent.change(within(dialog()).getByLabelText('Name'), { target: { value: 'House' } });
    fireEvent.change(within(dialog()).getByLabelText('Original amount'), { target: { value: 'lots' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save' }));
    await screen.findByText('The original amount is not a number.');
    expect((within(dialog()).getByLabelText('Name') as HTMLInputElement).value).toBe('House');
  });

  it('asks before deleting, last in the menu, and goes back to the loans', async () => {
    const id = mortgage();
    await open(id);
    fireEvent.click(button('More for Mortgage'));
    const items = screen.getAllByRole('menuitem');
    expect(textOf(items.at(-1))).toBe('Delete loan');
    fireEvent.click(items.at(-1)!);
    expect(textOf(dialog())).toContain('Its payments stay in Transactions. This cannot be undone.');
    expect(getWarrantyItem(id, user)).not.toBeNull();
  });
});

describe('when interest is added', () => {
  const list = () => within(dialog()).queryByLabelText('When interest is added') as HTMLSelectElement | null;
  const options = () => [...list()!.options].map((option) => option.text);
  const pick = (label: string, value: string) => fireEvent.change(within(dialog()).getByLabelText(label), { target: { value } });
  const edit = async (over: Partial<WarrantyInput>) => {
    const id = mortgage({ purchaseDate: '2026-09-10', ...over });
    await reopen(id);
    fireEvent.click(button('Edit'));
    return id;
  };
  async function saved(id: number) {
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save' }));
    await screen.findByText('Loan updated.');
    await reopen(id);
    return getWarrantyItem(id, user)!.postingDay;
  }

  it('is a list that says the day it is now and the next date', async () => {
    const id = await edit({});
    expect(options()).toEqual(['1st of each month', '10th of each month, the day it started', 'Last day of each month', 'Another day…']);
    expect(list()!.value).toBe('start');
    expect(textOf(dialog())).toContain('Next added on Jan 10, 2027.');
    pick('When interest is added', 'first');
    expect(textOf(dialog())).toContain('Next added on Jan 1, 2027.');
    expect(await saved(id)).toBe(1);
    expect(textOf(fold('Interest details'))).toContain('Interest is added1st of each month');
  });

  it('takes the last day of the month, or any other', async () => {
    const id = await edit({});
    pick('When interest is added', 'last');
    expect(textOf(dialog())).toContain('Next added on Dec 31.');
    expect(await saved(id)).toBe(31);
    fireEvent.click(button('Edit'));
    expect(list()!.value).toBe('last');
    pick('When interest is added', 'other');
    pick('Day of the month', '17');
    expect(textOf(dialog())).toContain('Next added on Jan 17, 2027.');
    expect(await saved(id)).toBe(17);
    fireEvent.click(button('Edit'));
    expect(list()!.value).toBe('other');
    expect((within(dialog()).getByLabelText('Day of the month') as HTMLInputElement).value).toBe('17');
  });

  it('follows the day the loan started, and never offers one day twice', async () => {
    await edit({});
    pick('Started', '2026-09-01');
    expect(options()).toEqual(['1st of each month, the day it started', 'Last day of each month', 'Another day…']);
    expect(textOf(dialog())).toContain('Next added on Jan 1, 2027.');
  });

  it('leaves a loan that is there already on its day, whatever else is saved', async () => {
    const id = await edit({ interestRateBasis: 'apr_daily' });
    expect(list()!.value).toBe('start');
    expect(await saved(id)).toBeNull();
    const other = await edit({ postingDay: 20 });
    pick('Rate, %', '');
    expect(list()).toBeNull();
    expect(await saved(other)).toBe(20);
  });

  it('starts a line of credit on the 1st when it gets its first rate', async () => {
    const id = await edit({ interestRateBps: null, interestRateBasis: null });
    expect(list()).toBeNull();
    pick('Rate, %', '8');
    expect(list()!.value).toBe('start');
    pick('How the rate is charged', 'apr_daily');
    expect(list()!.value).toBe('first');
    expect(await saved(id)).toBe(1);
  });

  it('is not asked where no interest is charged', async () => {
    await edit({ interestRateBasis: 'none', interestRateBps: null });
    expect(list()).toBeNull();
    expect(textOf(fold('Interest details'))).not.toContain('Interest is added');
  });
});

describe('who can open it', () => {
  it('sends a member who sees only their own to Home, even for their own item', async () => {
    const id = mortgage({ ownerUserId: sam });
    as(sam, { visibility: 'self' });
    await expect(open(id)).rejects.toThrow('redirect /dashboard');
  });

  it('is not found for an address that names nothing', async () => {
    for (const id of ['999999', 'abc', '1.5']) await expect(open(id)).rejects.toThrow('not found');
  });
});

describe('interest that is not on the balance yet', () => {
  const field = () => screen.queryByText('Unposted interest this month')?.parentElement ?? null;
  /** $1,200 lent on the 10th with no rate, the way a loan made from a purchase starts. */
  const lentOut = (over: Partial<WarrantyInput> = {}) =>
    addItem('loan', {
      name: 'Loan to Riley',
      ownerUserId: alex,
      loanDirection: 'lent',
      purchaseDate: '2026-12-10',
      balanceAsOfDate: '2026-12-09',
      currentBalanceCents: 1_200_00,
      postingDay: 1,
      ...over,
    });
  const started = () => within(dialog()).queryByLabelText(/ate starts$/) as HTMLInputElement | null;
  const type = (label: string, value: string) => fireEvent.change(within(dialog()).getByLabelText(label), { target: { value } });
  async function save(id: number) {
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save' }));
    await screen.findByText('Loan updated.');
    await reopen(id);
  }

  it('is in plain sight, with the day it is added', async () => {
    await open(lentOut({ interestRateBps: 1200, interestRateBasis: 'apr_monthly' }));
    // The 9th to the 27th, nineteen days of thirty-one at 1% a month.
    expect(textOf(field())).toBe('Unposted interest this month$7.35It is in the figure above, and joins the balance on Jan 1, 2027.');
    expect(field()!.closest('details')).toBeNull();
  });

  it('is not mentioned where no interest is charged, or nothing is owed', async () => {
    const loans = [
      lentOut(),
      lentOut({ interestRateBasis: 'none' }),
      lentOut({ interestRateBps: 1200, interestRateBasis: 'apr_monthly', currentBalanceCents: 0 }),
    ];
    for (const id of loans) {
      await reopen(id);
      expect(field()).toBeNull();
    }
  });

  it('counts from the day the money went out when the rate is added later, with no day to fill in', async () => {
    const id = lentOut();
    await open(id);
    fireEvent.click(button('Edit'));
    type('Rate, %', '12');
    expect(started()).toBeNull();
    expect(within(dialog()).getByText('Interest counts from the day the money goes out.')).toBeTruthy();
    await save(id);
    expect(listRateHistory(id)).toEqual([{ effectiveFrom: '2026-12-10', rateBps: 1200, basis: 'apr_monthly' }]);
    expect(textOf(field())).toContain('$6.97');
  });

  it('asks for a day only when the rate changes', async () => {
    const id = lentOut({ interestRateBps: 1200, interestRateBasis: 'apr_monthly' });
    await open(id);
    fireEvent.click(button('Edit'));
    expect(started()).toBeNull();
    type('Rate, %', '15');
    expect(started()!.value).toBe('2026-12-28');
    type('Rate, %', '12.00');
    expect(started()).toBeNull();
  });

  /** Its free days were agreed, so a rate that comes later does not charge for them, and nothing offers to. */
  it('leaves the free days of a loan free, however they were written down', async () => {
    for (const over of [{ interestRateBasis: 'none' }, { interestRateBps: 0 }] as const) {
      const id = lentOut(over);
      await reopen(id);
      fireEvent.click(button('Edit'));
      type('Name', 'Riley, for the car');
      await save(id);
      fireEvent.click(button('Edit'));
      type('How the rate is charged', 'apr_monthly');
      type('Rate, %', '12');
      expect(started()!.value).toBe('2026-12-28');
      await save(id);
      expect(listRateHistory(id).map((rate) => [rate.effectiveFrom, rate.rateBps])).toEqual([['2026-12-10', 0], ['2026-12-28', 1200]]);
      expect(textOf(field())).toContain('$0.00');
      expect(screen.queryByText(/^Interest is only counted from/)).toBeNull();
    }
  });

  it('asks for a day when a rate was cleared and another is typed', async () => {
    const id = lentOut({ interestRateBps: 2100, interestRateBasis: 'apr_monthly' });
    await open(id);
    fireEvent.click(button('Edit'));
    type('Rate, %', '');
    await save(id);
    fireEvent.click(button('Edit'));
    type('Rate, %', '12');
    expect(within(dialog()).queryByText('Interest counts from the day the money goes out.')).toBeNull();
    expect(started()!.value).toBe('2026-12-28');
  });

  it('can stop on a day too', async () => {
    const id = lentOut({ interestRateBps: 1200, interestRateBasis: 'apr_monthly' });
    await open(id);
    fireEvent.click(button('Edit'));
    type('Rate, %', '');
    type('How the rate is charged', 'none');
    expect((within(dialog()).getByLabelText('Interest-free from') as HTMLInputElement).value).toBe('2026-12-28');
    await save(id);
    expect(listRateHistory(id).at(-1)).toEqual({ effectiveFrom: '2026-12-28', rateBps: 0, basis: 'none' });
    // What December cost up to then is still to be added.
    expect(textOf(field())).toContain('$7.35');
  });

  it('offers to count from the start when the rate was dated later, and takes it back', async () => {
    const id = lentOut({ interestRateBps: 1200, interestRateBasis: 'apr_monthly' });
    const late = () => t.sqlite.prepare("update loan_rate_history set effective_from = '2026-12-24' where item_id = ?").run(id);
    late();
    await open(id);
    expect(textOf(field())).toContain('$1.55');
    expect(screen.getByText('Interest is only counted from Dec 24.')).toBeTruthy();
    fireEvent.click(button('Count it from Dec 10'));
    await screen.findByText('Interest is counted from Dec 10 now.');
    expect(listRateHistory(id)[0].effectiveFrom).toBe('2026-12-10');
    fireEvent.click(button('Undo'));
    await screen.findByText('Interest is counted from Dec 24 now.');
    expect(listRateHistory(id)[0].effectiveFrom).toBe('2026-12-24');
    fireEvent.click(button('Count it from Dec 10'));
    await screen.findByText('Interest is counted from Dec 10 now.');
    await reopen(id);
    expect(textOf(field())).toContain('$6.97');
    expect(screen.queryByText(/^Interest is only counted from/)).toBeNull();
  });

  it('offers it over the days as well, where the free ones are seen', async () => {
    const id = lentOut({ interestRateBps: 1200, interestRateBasis: 'apr_monthly' });
    t.sqlite.prepare("update loan_rate_history set effective_from = '2026-12-24' where item_id = ?").run(id);
    await open(id);
    fireEvent.click(screen.getByRole('button', { name: 'Show every entry', hidden: true }));
    expect(within(dialog()).queryByRole('button', { name: /^Count it from/ })).toBeNull();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'By day' }));
    expect(textOf(dialog())).toContain('Interest is only counted from Dec 24.');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Count it from Dec 10' }));
    await screen.findByText('Interest is counted from Dec 10 now.');
    expect(listRateHistory(id)[0].effectiveFrom).toBe('2026-12-10');
  });

  it('shows each day in the entries', async () => {
    await open(lentOut({ interestRateBps: 1200, interestRateBasis: 'apr_monthly' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show every entry', hidden: true }));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'By day' }));
    const last = within(dialog()).getAllByRole('row').at(-1);
    expect(textOf(last)).toBe('Dec 287.351,200.00');
  });
});
