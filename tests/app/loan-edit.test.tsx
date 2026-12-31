// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { addItem } from '../helpers/items';
import type { SessionUser } from '@/lib/auth/session';
import { assignTransactionToLoan, listLoanAnchors, listRateHistory, setLoanAnchor } from '@/lib/loans';
import { createManualTransaction, getTransaction } from '@/lib/transactions';
import { getWarrantyItem, type WarrantyInput } from '@/lib/warranty/items';
import { SaidHere } from '@/components/ui/Said';
import { EditItemDialog } from '@/app/(app)/bills/[id]/edit-item';
import { ItemHead } from '@/app/(app)/bills/[id]/item-head';

/** The Edit dialog of a loan, and the question before one is deleted. */
let user: SessionUser;
const went = vi.hoisted(() => ({ to: null as string | null }));
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => user }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: (href: string) => {
    went.to = href;
    throw new Error(`redirect ${href}`);
  },
}));

const TODAY = '2026-12-28';
let t: TestDb;
let alex: number;
let account: number;

const loan = (over: Partial<WarrantyInput> = {}) =>
  addItem('loan', {
    name: 'Mortgage',
    vendor: 'Birch Trust',
    ownerUserId: alex,
    purchaseDate: '2026-09-10',
    principalCents: 400_000_00,
    currentBalanceCents: 300_000_00,
    balanceAsOfDate: '2026-10-01',
    interestRateBps: 500,
    interestRateBasis: 'apr_monthly',
    billingCycle: 'monthly',
    billingAmountCents: 2_145_00,
    ...over,
  });
/** $1,200 lent on the 10th with no rate. */
const lentOut = (over: Partial<WarrantyInput> = {}) =>
  addItem('loan', { name: 'Loan to Riley', ownerUserId: alex, loanDirection: 'lent', purchaseDate: '2026-12-10', currentBalanceCents: 1_200_00, ...over });

const edit = (id: number, over: Partial<Parameters<typeof EditItemDialog>[0]> = {}) => {
  cleanup();
  render(
    <SaidHere>
      <EditItemDialog item={getWarrantyItem(id, user)!} people={[{ id: alex, name: 'Alex' }]} today={TODAY} hadRate={listRateHistory(id).length > 0} onClose={() => undefined} {...over} />
    </SaidHere>,
  );
};
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const missing = (label: string) => screen.queryByLabelText(label) === null;
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const tap = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const textOf = (element: Element | null | undefined) => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
async function save(id: number, said = 'Loan updated.') {
  tap('Save');
  await screen.findByText(said);
  return getWarrantyItem(id, user)!;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T17:00:00.000Z') });
  t = createSeededTestDb();
  alex = insertTestUser(t.db, { name: 'Alex', username: 'alex', role: 'admin' });
  account = insertTestAccount(t.db, { type: 'chequing', ownerUserId: null });
  user = { id: alex, name: 'Alex', username: 'alex', role: 'admin', visibility: 'household' };
  went.to = null;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  t.cleanup();
  vi.useRealTimers();
});

describe('what is owed', () => {
  it('is not on the form, which says where to change it', async () => {
    const id = loan();
    edit(id);
    expect(missing('Owing')).toBe(true);
    expect(missing('The balance is from')).toBe(true);
    expect(document.querySelector('[name="currentBalance"], [name="currentBalanceSeed"], [name="balanceAsOfDate"]')).toBeNull();
    expect(screen.getByText('To change what is owed, use Check the balance on the loan’s page.')).toBeTruthy();
    // Checked by somebody else while the form is open.
    setLoanAnchor({ itemId: id, asOfDate: '2026-12-28', balanceCents: 298_000_00, source: 'reconcile', actorUserId: alex });
    const checks = listLoanAnchors(id);
    type('Name', 'House');
    expect(await save(id)).toMatchObject({ name: 'House', currentBalanceCents: 298_000_00, interestRateBasis: 'apr_monthly' });
    expect(listLoanAnchors(id)).toEqual(checks);
  });
});

describe('a save that is refused', () => {
  it('keeps what was typed', async () => {
    edit(loan());
    type('Name', 'House');
    type('Original amount', 'lots');
    tap('Save');
    await screen.findByText('The original amount is not a number.');
    expect(field('Name').value).toBe('House');
  });
});

describe('who owes', () => {
  it('is two answers, and can change while there are no payments', async () => {
    const id = loan();
    edit(id);
    expect(within(screen.getByRole('group', { name: 'Who owes' })).getAllByRole('button').map((option) => [option.textContent, option.getAttribute('aria-pressed')])).toEqual([
      ['They owe us', 'false'],
      ['We owe', 'true'],
    ]);
    tap('They owe us');
    expect(field('Borrower')).toBeTruthy();
    expect((await save(id)).loanDirection).toBe('lent');
  });

  it('stays as it is once there are payments, and is still sent', async () => {
    const id = lentOut();
    edit(id, { payments: 2 });
    const who = screen.getByRole('group', { name: 'Who owes' });
    expect(who.closest('fieldset')!.disabled).toBe(true);
    expect(screen.getByText('Cannot change once there are payments on it.')).toBeTruthy();
    tap('We owe');
    expect(new FormData(document.querySelector('form')!).get('loanDirection')).toBe('lent');
    expect((await save(id)).loanDirection).toBe('lent');
  });

  it('is not asked of a bill or a warranty', async () => {
    const bill = addItem('subscription', { name: 'Phone plan', ownerUserId: alex, billingCycle: 'monthly', billingAmountCents: 45_00 });
    edit(bill);
    expect(screen.queryByRole('group', { name: 'Who owes' })).toBeNull();
    expect(screen.queryByText(/Check the balance/)).toBeNull();
    type('Amount', '50');
    expect((await save(bill, 'Bill updated.')).billingAmountCents).toBe(50_00);
    const kettle = addItem('warranty', { name: 'Kettle', ownerUserId: alex, priceCents: 89_00, warrantyMonths: 24 });
    edit(kettle);
    type('Price', '99');
    expect((await save(kettle, 'Warranty updated.')).priceCents).toBe(99_00);
  });
});

describe('a first rate', () => {
  it('has no way of charging picked, and is not saved without one', async () => {
    const id = lentOut();
    edit(id);
    const how = () => field('How the rate is charged') as unknown as HTMLSelectElement;
    expect([how().value, how().selectedOptions[0]!.text, how().required]).toEqual(['', 'Not set', false]);
    expect(missing('When interest is added')).toBe(true);
    type('Interest, % a year', '12');
    expect([how().value, how().required, how().checkValidity()]).toEqual(['', true, false]);
    tap('Save');
    expect(getWarrantyItem(id, user)!.interestRateBps).toBeNull();
    type('How the rate is charged', 'apr_monthly');
    expect(await save(id)).toMatchObject({ interestRateBps: 1200, interestRateBasis: 'apr_monthly' });
  });

  it('counts from the day the loan started, and follows it until somebody picks a day', async () => {
    const id = lentOut();
    edit(id);
    expect(missing('Interest counts from')).toBe(true);
    type('Interest, % a year', '12');
    type('How the rate is charged', 'apr_daily');
    expect(missing('New rate starts')).toBe(true);
    expect(field('Interest counts from').value).toBe('2026-12-10');
    expect(screen.getByText('Pick a later day if it was free until then.')).toBeTruthy();
    // The usual day for a rate worked out daily.
    expect(field('When interest is added').value).toBe('first');
    type('Started', '2026-12-08');
    expect(field('Interest counts from').value).toBe('2026-12-08');
    type('Interest counts from', '2026-12-20');
    type('Started', '2026-12-09');
    expect(field('Interest counts from').value).toBe('2026-12-20');
    expect(await save(id)).toMatchObject({ purchaseDate: '2026-12-09', postingDay: 1 });
    expect(listRateHistory(id)).toEqual([{ effectiveFrom: '2026-12-20', rateBps: 1200, basis: 'apr_daily' }]);
  });

  it('is asked the same of an old loan whose rate never said how it is charged', async () => {
    const id = lentOut();
    t.sqlite.prepare('update warranty_items set interest_rate_bps = 600 where id = ?').run(id);
    edit(id, { focusRate: true });
    expect(document.activeElement).toBe(field('How the rate is charged'));
    expect(field('How the rate is charged').value).toBe('');
    type('How the rate is charged', 'per_month');
    // The rate is by the month now, and says so.
    expect(field('Interest, % a month').value).toBe('6.00');
    expect(field('Interest counts from').value).toBe('2026-12-10');
    await save(id);
    expect(listRateHistory(id)).toEqual([{ effectiveFrom: '2026-12-10', rateBps: 600, basis: 'per_month' }]);
  });
});

describe('another rate', () => {
  it('asks from when only once it is changed', async () => {
    edit(loan());
    expect(missing('New rate starts')).toBe(true);
    type('Interest, % a year', '4.65');
    expect(field('New rate starts').value).toBe(TODAY);
    expect(screen.getByText('Earlier days stay as they were.')).toBeTruthy();
    expect(missing('Interest counts from')).toBe(true);
    type('Interest, % a year', '5.00');
    expect(missing('New rate starts')).toBe(true);
  });

  /** Its free days were agreed, so a rate that comes later does not charge for them. */
  it.each([
    ['said to be free', { interestRateBasis: 'none' as const }],
    ['at 0%', { interestRateBps: 0 }],
  ])('leaves the free days of a loan free: %s', async (_, over) => {
    const id = lentOut(over);
    edit(id);
    type('How the rate is charged', 'apr_monthly');
    type('Interest, % a year', '12');
    expect(field('New rate starts').value).toBe(TODAY);
    await save(id);
    expect(listRateHistory(id).map((rate) => [rate.effectiveFrom, rate.rateBps])).toEqual([['2026-12-10', 0], [TODAY, 1200]]);
  });

  it('asks for a day when a rate was cleared and another is typed', async () => {
    const id = lentOut({ interestRateBps: 2100, interestRateBasis: 'apr_monthly' });
    edit(id);
    type('Interest, % a year', '');
    await save(id);
    edit(id);
    type('Interest, % a year', '12');
    expect(missing('Interest counts from')).toBe(true);
    expect(field('New rate starts').value).toBe(TODAY);
  });

  it.each([
    ['cleared', ''],
    ['typed as 0', '0'],
  ])('asks from when it stops: %s', async (_, typed) => {
    const id = lentOut({ interestRateBps: 1200, interestRateBasis: 'apr_monthly' });
    edit(id);
    type('Interest, % a year', typed);
    expect(field('Interest-free from')).toMatchObject({ value: TODAY, max: TODAY });
    expect(screen.getByText('Earlier days stay as they were.')).toBeTruthy();
    await save(id);
    expect(listRateHistory(id).at(-1)).toEqual({ effectiveFrom: TODAY, rateBps: 0, basis: 'none' });
  });

  it('can stop on a day too', async () => {
    const id = lentOut({ interestRateBps: 1200, interestRateBasis: 'apr_monthly' });
    edit(id);
    type('Interest, % a year', '');
    type('How the rate is charged', 'none');
    expect(field('Interest-free from').value).toBe(TODAY);
    await save(id);
    expect(listRateHistory(id).at(-1)).toEqual({ effectiveFrom: TODAY, rateBps: 0, basis: 'none' });
  });
});

describe('when interest is added', () => {
  const list = () => screen.queryByLabelText('When interest is added') as HTMLSelectElement | null;
  const options = () => [...list()!.options].map((option) => option.text);
  const next = () => screen.getByText(/^Next added on/).textContent;

  it('is a list that says the day it is now and the next date', async () => {
    const id = loan();
    edit(id);
    expect(options()).toEqual(['1st of each month', '10th of each month, the day it started', 'Last day of each month', 'Another day…']);
    expect(list()!.value).toBe('start');
    expect(next()).toBe('Next added on Jan 10, 2027.');
    type('When interest is added', 'first');
    expect(next()).toBe('Next added on Jan 1, 2027.');
    expect((await save(id)).postingDay).toBe(1);
  });

  it('takes the last day of the month, or any other', async () => {
    const id = loan();
    edit(id);
    type('When interest is added', 'last');
    expect(next()).toBe('Next added on Dec 31.');
    expect((await save(id)).postingDay).toBe(31);
    edit(id);
    expect(list()!.value).toBe('last');
    type('When interest is added', 'other');
    type('Day of the month', '17');
    expect(next()).toBe('Next added on Jan 17, 2027.');
    expect((await save(id)).postingDay).toBe(17);
    edit(id);
    expect([list()!.value, field('Day of the month').value]).toEqual(['other', '17']);
  });

  it('follows the day the loan started, and never offers one day twice', async () => {
    edit(loan());
    type('Started', '2026-09-01');
    expect(options()).toEqual(['1st of each month, the day it started', 'Last day of each month', 'Another day…']);
    expect(next()).toBe('Next added on Jan 1, 2027.');
  });

  it('keeps a day that is stored, though it is also the day it started', async () => {
    const id = loan({ postingDay: 10 });
    edit(id);
    expect(list()!.value).toBe('start');
    type('Started', '2026-09-08');
    expect([list()!.value, next()]).toEqual(['other', 'Next added on Jan 10, 2027.']);
    expect((await save(id)).postingDay).toBe(10);
  });

  it('leaves a loan that is there already on its day, whatever else is saved', async () => {
    const id = loan({ interestRateBasis: 'apr_daily' });
    edit(id);
    expect(list()!.value).toBe('start');
    expect((await save(id)).postingDay).toBeNull();
    const other = loan({ postingDay: 20 });
    edit(other);
    type('Interest, % a year', '');
    expect(list()).toBeNull();
    expect((await save(other)).postingDay).toBe(20);
  });

  it('is not asked where no interest is charged', () => {
    edit(loan({ interestRateBasis: 'none', interestRateBps: null }));
    expect(list()).toBeNull();
  });
});

describe('deleting a loan', () => {
  const ask = (id: number, over: Partial<Parameters<typeof ItemHead>[0]> = {}) => {
    cleanup();
    const item = getWarrantyItem(id, user)!;
    render(
      <SaidHere>
        <ItemHead item={item} people={[{ id: alex, name: 'Alex' }]} today={TODAY} documents={0} {...over} />
      </SaidHere>,
    );
    fireEvent.click(screen.getByRole('button', { name: `More for ${item.name}` }));
    const last = screen.getAllByRole('menuitem').at(-1)!;
    expect(last.textContent).toBe('Delete loan');
    fireEvent.click(last);
  };
  const dialog = () => screen.getByRole('dialog');
  const pay = (itemId: number) => {
    const txnId = createManualTransaction({ accountId: account, date: '2026-12-20', description: 'Cash', amountCents: -50_00, categoryId: null, attributedUserId: null, userId: alex, actorRole: 'admin' });
    assignTransactionToLoan({ txnId, itemId, viewer: user });
    return txnId;
  };
  /** Presses Delete and waits until the page has moved on. */
  async function confirm() {
    const onError = (event: ErrorEvent) => event.preventDefault();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    window.addEventListener('error', onError);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Delete loan' }));
    await waitFor(() => expect(went.to).toMatch(/^\/bills/));
    window.removeEventListener('error', onError);
  }

  it('asks nothing more where no payment was typed in', () => {
    ask(loan(), { payments: 4 });
    expect(textOf(dialog())).toContain('Its payments stay in Transactions. This cannot be undone.');
    expect(within(dialog()).queryByRole('checkbox')).toBeNull();
    expect(textOf(dialog())).not.toContain('from the bank');
  });

  it('offers to delete the payments typed in here, and leaves them unless told', async () => {
    const id = loan();
    const txnId = pay(id);
    ask(id, { payments: 5, typedPayments: 3, documents: 2 });
    const box = field('Also delete the 3 payments typed in here');
    expect(box).toMatchObject({ type: 'checkbox', name: 'payments', value: 'delete', checked: false });
    expect(textOf(dialog())).toContain('Its 2 documents go too. This cannot be undone.');
    expect(textOf(dialog())).toContain('Payments from the bank always stay in Transactions.');
    await confirm();
    expect(getWarrantyItem(id, user)).toBeNull();
    expect(getTransaction(txnId, user)).not.toBeNull();
  });

  it('deletes them when the box is ticked', async () => {
    const id = loan();
    const txnId = pay(id);
    ask(id, { payments: 1, typedPayments: 1 });
    fireEvent.click(field('Also delete the payment typed in here'));
    await confirm();
    expect(getWarrantyItem(id, user)).toBeNull();
    expect(getTransaction(txnId, user)).toBeNull();
  });

  it('hands the number of payments to the Edit dialog', () => {
    cleanup();
    render(
      <SaidHere>
        <ItemHead item={getWarrantyItem(loan(), user)!} people={[{ id: alex, name: 'Alex' }]} today={TODAY} documents={0} payments={1} />
      </SaidHere>,
    );
    tap('Edit');
    expect(screen.getByText('Cannot change once there are payments on it.')).toBeTruthy();
  });
});
