// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { categoryIdByName, createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import type { FilledField, SuggestedFieldsDto, SuggestionSource } from '@/components/warranty/ReceiptUploader';
import type { SessionUser } from '@/lib/auth/session';
import { listLoanAnchors } from '@/lib/loans';
import { setTransactionSplits } from '@/lib/splits';
import { listInstallments } from '@/lib/warranty/installments';
import { getWarrantyItem } from '@/lib/warranty/items';
import { SaidHere } from '@/components/ui/Said';
import AddPage from '@/app/(app)/bills/new/page';

/** Hands the uploader's own props to the test, so a finished read can be delivered directly. */
const uploader = vi.hoisted(() => ({
  props: null as null | {
    label?: string;
    onSuggestions?: (fields: SuggestedFieldsDto, source?: SuggestionSource) => ReadonlyArray<FilledField> | void;
    onPickAmount?: (cents: number) => void;
    onPickDate?: (iso: string) => void;
    dateField?: string;
    inUse?: { amountCents?: number; date?: string };
  },
}));
vi.mock('@/components/warranty/ReceiptUploader', () => ({
  ReceiptUploader: (props: NonNullable<typeof uploader.props>) => {
    uploader.props = props;
    return <div data-testid="uploader" />;
  },
}));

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
let sam: number;
let account: number;

const page = (query: Record<string, string>) => AddPage({ searchParams: Promise.resolve(query) });
const open = async (query: Record<string, string>) => render(<SaidHere>{await page(query)}</SaidHere>);
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const headings = () => screen.getAllByRole('heading', { level: 1 }).map((heading) => heading.textContent);
const read = (found: SuggestedFieldsDto, source?: SuggestionSource) => {
  let filled: ReadonlyArray<FilledField> | void;
  act(() => {
    filled = uploader.props!.onSuggestions!(found, source);
  });
  return filled!;
};
/** Presses the form's button and answers with the item it made. */
async function save(name: string) {
  went.to = null;
  const onError = (event: ErrorEvent) => event.preventDefault();
  window.addEventListener('error', onError);
  fireEvent.click(screen.getByRole('button', { name }));
  await waitFor(() => expect(went.to).toMatch(/^\/bills\/\d+$/));
  window.removeEventListener('error', onError);
  return getWarrantyItem(Number((went.to as unknown as string).split('/')[2]), user)!;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T17:00:00.000Z') });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  t = createSeededTestDb();
  alex = insertTestUser(t.db, { name: 'Alex', username: 'alex', role: 'admin' });
  sam = insertTestUser(t.db, { name: 'Sam', username: 'sam', role: 'member' });
  account = insertTestAccount(t.db, { type: 'chequing', ownerUserId: null });
  user = { id: alex, name: 'Alex', username: 'alex', role: 'admin', visibility: 'household' };
  uploader.props = null;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  t.cleanup();
  vi.useRealTimers();
});

describe('three forms', () => {
  it.each([
    [{ kind: 'bill' }, 'Add a bill or subscription'],
    [{ kind: 'loan' }, 'Add a loan'],
    [{ kind: 'warranty' }, 'Add a warranty'],
    [{}, 'Add a bill or subscription'],
    [{ kind: 'toString' }, 'Add a bill or subscription'],
  ])('%o opens %s, and none of them asks for a type', async (query, title) => {
    const { container } = await open(query as Record<string, string>);
    expect(headings()).toEqual([title]);
    expect(container.querySelector('[name="typeId"]')).toBeNull();
    expect(screen.queryByLabelText(/type/i)).toBeNull();
    expect(container.querySelectorAll('button[type="submit"]')).toHaveLength(1);
  });

  it('keeps a loan’s questions out of a bill, and a bill’s out of a warranty', async () => {
    await open({ kind: 'bill' });
    expect(screen.queryByLabelText('Interest, % a year')).toBeNull();
    expect(screen.queryByLabelText('Serial number')).toBeNull();
    cleanup();
    await open({ kind: 'warranty' });
    expect(screen.queryByLabelText('How often')).toBeNull();
    expect(screen.queryByLabelText('Category')).toBeNull();
    cleanup();
    await open({ kind: 'loan' });
    expect(screen.queryByLabelText('Model')).toBeNull();
    expect(screen.queryByLabelText('Category')).toBeNull();
  });

  it('sends a member who sees only their own to Home', async () => {
    user = { ...user, id: sam, role: 'member', visibility: 'self' };
    await expect(page({ kind: 'warranty' })).rejects.toThrow('redirect /dashboard');
  });
});

describe('adding a bill', () => {
  it('takes a name, an amount and how often', async () => {
    await open({ kind: 'bill' });
    type('Name', 'Phone plan');
    type('Amount', '45');
    expect(await save('Add bill')).toMatchObject({
      kind: 'subscription',
      name: 'Phone plan',
      billingCycle: 'monthly',
      billingAmountCents: 45_00,
      purchaseDate: TODAY,
      ownerUserId: alex,
    });
  });

  it('files one with its own dates under its own category', async () => {
    const groceries = categoryIdByName(t.db, 'Groceries');
    await open({ kind: 'bill' });
    type('Name', 'Water');
    type('Amount', '312.44');
    type('How often', 'dates');
    // What was typed before the choice is still there.
    expect(field('Amount').value).toBe('312.44');
    type('First due date', '2027-01-12');
    type('Category', String(groceries));
    const item = await save('Add bill');
    expect(item).toMatchObject({ kind: 'bill', budgetCategoryId: groceries, billingCycle: null });
    expect(listInstallments(item.id, TODAY, 30)).toMatchObject([{ dueDate: '2027-01-12', amountCents: 312_44 }]);
  });

  it('keeps everything typed when it is refused', async () => {
    await open({ kind: 'bill' });
    type('Name', 'Water');
    type('How often', 'dates');
    type('Amount', '312.44');
    fireEvent.click(screen.getByRole('button', { name: 'Add bill' }));
    await screen.findByRole('alert');
    expect(field('Name').value).toBe('Water');
    expect(field('Amount').value).toBe('312.44');
  });

  it('fills what nobody typed from a photo of the bill, and says so', async () => {
    await open({ kind: 'bill' });
    type('How often', 'dates');
    type('Paid to', 'Riverside Water');
    expect(read({ priceCents: 312_44, dueDate: '2027-01-12', vendor: 'RIVERSIDE WTR' })).toEqual(['date', 'amount']);
    expect(field('Paid to').value).toBe('Riverside Water');
    expect(field('First due date').value).toBe('2027-01-12');
    expect(uploader.props!.dateField).toBe('dueDate');
    expect(uploader.props!.inUse).toEqual({ amountCents: 312_44, date: '2027-01-12' });
    expect(screen.getAllByText('From the receipt.')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Clear amount' }));
    expect(field('Amount').value).toBe('');
    type('First due date', '2027-01-15');
    expect(screen.queryByText('From the receipt.')).toBeNull();
  });

  it('finds the right date filled when "How often" is changed after the read', async () => {
    await open({ kind: 'bill' });
    expect(read({ purchaseDate: '2026-12-09', dueDate: '2027-01-12' })).toEqual(['date']);
    expect(field('Last charged on').value).toBe('2026-12-09');
    type('How often', 'dates');
    expect(field('First due date').value).toBe('2027-01-12');
  });
});

describe('adding a loan', () => {
  const tap = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const isOn = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed') === 'true';
  const posted = () => new FormData(document.querySelector('form')!);
  const KINDS = ['Between people', 'Line of credit', 'Mortgage', 'Car or bank loan'];

  it('takes a name and what is owed, and needs neither a kind, a payment nor a rate', async () => {
    await open({ kind: 'loan' });
    type('Name', 'From Riley');
    type('Owed now', '400');
    expect(field('On').value).toBe(TODAY);
    // No rate, so nothing is said about how one is charged.
    expect(posted().has('interestRateBasis')).toBe(false);
    const item = await save('Add loan');
    expect(item).toMatchObject({ kind: 'loan', loanDirection: 'owed', currentBalanceCents: 400_00, billingCycle: null, interestRateBps: null, interestRateBasis: null, postingDay: null });
    expect(listLoanAnchors(item.id)).toMatchObject([{ asOfDate: TODAY, balanceCents: 400_00 }]);
  });

  it('asks who owes before anything else, in plain sight', async () => {
    const { container } = await open({ kind: 'loan' });
    const who = screen.getByRole('group', { name: 'Who owes' });
    expect(within(who).getAllByRole('button').map((option) => option.textContent)).toEqual(['They owe us', 'We owe']);
    expect(who.closest('details')).toBeNull();
    const first = container.querySelector('form input:not([type="hidden"])')!;
    expect(who.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(isOn('We owe')).toBe(true);
    expect(field('Name').placeholder).toBe('Line of credit');
    tap('They owe us');
    expect(field('Name').placeholder).toBe('Loan to Riley');
    expect(field('Borrower')).toBeTruthy();
  });

  it('starts money lent as a loan between people, worked out daily and added on the 1st', async () => {
    await open({ kind: 'loan' });
    expect(KINDS.filter(isOn)).toEqual([]);
    tap('They owe us');
    expect(KINDS.filter(isOn)).toEqual(['Between people']);
    type('Name', 'Loan to Riley');
    type('Owed now', '1500');
    type('On', '2026-12-10');
    type('Interest, % a year', '6');
    const item = await save('Add loan');
    expect(item).toMatchObject({ loanDirection: 'lent', interestRateBps: 600, interestRateBasis: 'apr_daily', postingDay: 1, purchaseDate: '2026-12-10' });
    expect(listLoanAnchors(item.id)).toMatchObject([{ asOfDate: '2026-12-10', balanceCents: 1_500_00 }]);
  });

  it('keeps a kind somebody picked when who owes changes', async () => {
    await open({ kind: 'loan' });
    tap('Mortgage');
    tap('They owe us');
    expect(KINDS.filter(isOn)).toEqual(['Mortgage']);
    expect(field('Owed after their last payment')).toBeTruthy();
  });

  it.each([
    ['Between people', 'apr_daily', 1],
    ['Line of credit', 'apr_daily', 1],
    ['Mortgage', 'apr_semiannual', 15],
    ['Car or bank loan', 'apr_monthly', 15],
  ])('%s sets how the rate is charged and when interest is added', async (kind, basis, day) => {
    await open({ kind: 'loan' });
    tap(kind);
    type('Name', 'A loan');
    const paid = day === 15;
    type(paid ? 'Owed after your last payment' : 'Owed now', '9000');
    type(paid ? 'Date of that payment' : 'On', '2026-12-15');
    type('Interest, % a year', '6.5');
    expect(field('How the rate is charged').value).toBe(basis);
    expect(screen.getByText(`Next added on Jan ${day}, 2027.`)).toBeTruthy();
    expect(await save('Add loan')).toMatchObject({ currentBalanceCents: 9_000_00, interestRateBps: 650, interestRateBasis: basis, postingDay: day });
  });

  it('asks for the day of the last payment, and offers none', async () => {
    await open({ kind: 'loan' });
    type('Owed now', '9000');
    tap('Mortgage');
    // What was typed before the choice is still there.
    expect(field('Owed after your last payment').value).toBe('9000');
    expect(field('Date of that payment')).toMatchObject({ value: '', required: true, max: TODAY });
    type('Name', 'House');
    type('Interest, % a year', '4.65');
    expect(field('When interest is added').value).toBe('paid');
    went.to = null;
    tap('Add loan');
    expect(field('Date of that payment').checkValidity()).toBe(false);
    expect(went.to).toBeNull();
    type('Date of that payment', '2026-12-04');
    expect([...(field('When interest is added') as unknown as HTMLSelectElement).options].map((option) => option.text)).toEqual([
      '1st of each month',
      '4th of each month, the day of that payment',
      'Last day of each month',
      'Another day…',
    ]);
    // The day stays the payment's own, however long ago the loan started.
    type('Started', '2019-06-20');
    expect(await save('Add loan')).toMatchObject({ postingDay: 4, purchaseDate: '2019-06-20' });
  });

  it('keeps a day somebody typed when the kind changes', async () => {
    await open({ kind: 'loan' });
    type('On', '2026-12-10');
    tap('Mortgage');
    expect(field('Date of that payment').value).toBe('2026-12-10');
    tap('Line of credit');
    expect(field('On').value).toBe('2026-12-10');
  });

  it('is never charged a way nobody chose: a rate waits for the kind', async () => {
    await open({ kind: 'loan' });
    type('Name', 'Bank');
    type('Owed now', '3000');
    type('Interest, % a year', '7.5');
    expect(field('How the rate is charged').value).toBe('');
    expect(screen.queryByLabelText('When interest is added')).toBeNull();
    expect(screen.getByText('Pick one, so the interest is worked out right.')).toBeTruthy();
    expect(field('Interest, % a year').validationMessage).toBe('Pick what kind of loan it is first.');
    tap('Line of credit');
    expect(field('Interest, % a year').validationMessage).toBe('');
    expect(screen.queryByText('Pick one, so the interest is worked out right.')).toBeNull();
    expect(await save('Add loan')).toMatchObject({ interestRateBasis: 'apr_daily', postingDay: 1 });
  });

  it('keeps how the rate is charged once somebody set it, and says so', async () => {
    await open({ kind: 'loan' });
    tap('Line of credit');
    type('Interest, % a year', '2');
    type('How the rate is charged', 'per_month');
    expect(field('Interest, % a month').value).toBe('2');
    tap('Car or bank loan');
    expect(field('How the rate is charged').value).toBe('per_month');
    expect(screen.getByText('The rate is still charged the way you set under More.')).toBeTruthy();
    // Put back to the kind's own way, it follows the kind again.
    type('How the rate is charged', 'apr_monthly');
    expect(screen.queryByText('The rate is still charged the way you set under More.')).toBeNull();
    tap('Mortgage');
    expect(field('How the rate is charged').value).toBe('apr_semiannual');
  });

  it('can be said to have no interest', async () => {
    await open({ kind: 'loan' });
    type('Name', 'From Riley');
    type('Owed now', '400');
    type('How the rate is charged', 'none');
    expect(await save('Add loan')).toMatchObject({ interestRateBps: null, interestRateBasis: 'none' });
  });

  it('follows the kind for when interest is added until somebody picks a day', async () => {
    await open({ kind: 'loan' });
    expect(screen.queryByLabelText('When interest is added')).toBeNull();
    type('On', '2026-12-10');
    type('Interest, % a year', '7.5%');
    tap('Line of credit');
    expect(field('When interest is added').value).toBe('first');
    tap('Mortgage');
    expect(field('When interest is added').value).toBe('paid');
    type('When interest is added', 'last');
    tap('Line of credit');
    expect(field('When interest is added').value).toBe('last');
  });

  it('starts on the day of the balance until somebody says otherwise', async () => {
    await open({ kind: 'loan' });
    type('Name', 'Bank');
    type('Owed now', '3000');
    expect(field('Started').value).toBe(TODAY);
    type('On', '2026-11-10');
    expect(field('Started')).toMatchObject({ value: '2026-11-10', max: '2026-11-10' });
    type('Started', '2026-03-01');
    type('On', '2026-11-20');
    expect(field('Started').value).toBe('2026-03-01');
    const item = await save('Add loan');
    expect(item.purchaseDate).toBe('2026-03-01');
    expect(listLoanAnchors(item.id)).toMatchObject([{ asOfDate: '2026-11-20' }]);
  });

  /** Reports show a loan from the day it started, so a mortgage is not new debt in the month it is typed in. */
  it('asks when it started in plain sight', async () => {
    await open({ kind: 'loan' });
    type('Name', 'Bank');
    type('Owed now', '3000');
    expect(field('Started').closest('details')).toBeNull();
    expect(screen.getByText('A rough day is fine. Reports show the loan from then on.')).toBeTruthy();
    type('Started', '2026-12-20');
    type('On', '2026-12-10');
    went.to = null;
    tap('Add loan');
    expect(field('Started').checkValidity()).toBe(false);
    expect(went.to).toBeNull();
  });

  it('keeps the rest under More', async () => {
    await open({ kind: 'loan' });
    type('Name', 'Car');
    type('Owed now', '9000');
    for (const label of ['Original amount', 'Payment each month', 'Lender', 'How the rate is charged', 'Person', 'Term, in months', 'Notes']) {
      expect(field(label).closest('details'), label).not.toBeNull();
    }
    type('Payment each month', '250');
    type('Original amount', '12000');
    expect(await save('Add loan')).toMatchObject({ billingCycle: 'monthly', billingAmountCents: 250_00, principalCents: 12_000_00 });
  });
});

describe('adding a warranty', () => {
  it('starts with the photo, before any field', async () => {
    const { container } = await open({ kind: 'warranty' });
    expect(uploader.props!.label).toBe('Take or choose a photo');
    const photo = screen.getByTestId('uploader');
    const first = container.querySelector('form input:not([type="hidden"])')!;
    expect(photo.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('takes the store, price and day from the receipt, and says when it ends', async () => {
    await open({ kind: 'warranty' });
    expect(read({ vendor: 'Harbour Home', purchaseDate: '2026-12-20', priceCents: 89_00 })).toEqual(['vendor', 'date', 'amount']);
    type('Item', 'Kettle');
    type('Lasts, in months', '24');
    expect(screen.getByText('Ends Dec 20, 2028.')).toBeTruthy();
    expect(await save('Add warranty')).toMatchObject({
      kind: 'warranty',
      name: 'Kettle',
      vendor: 'Harbour Home',
      priceCents: 89_00,
      purchaseDate: '2026-12-20',
      expiryDate: '2028-12-20',
    });
  });

  it('never writes over what was typed or tapped, however late the read is', async () => {
    await open({ kind: 'warranty' });
    type('Store', 'Harbour Home');
    act(() => uploader.props!.onPickAmount!(89_00));
    act(() => uploader.props!.onPickDate!('2026-12-20'));
    expect(read({ vendor: 'HRBR', purchaseDate: '2026-12-01', priceCents: 9_00 }, 'ai')).toEqual([]);
    expect([field('Store').value, field('Price').value, field('Bought').value]).toEqual(['Harbour Home', '89.00', '2026-12-20']);
  });

  it('lets the AI fill a blank or replace a guess, and says who filled it', async () => {
    await open({ kind: 'warranty' });
    read({ vendor: 'HRBR' });
    expect(read({ vendor: 'Harbour Home' }, 'ai')).toEqual(['vendor']);
    expect(field('Store').value).toBe('Harbour Home');
    expect(screen.getByText('Suggested by the AI.')).toBeTruthy();
  });

  it('stops asking for months once it never ends', async () => {
    await open({ kind: 'warranty' });
    type('Lasts, in months', '24');
    fireEvent.click(screen.getByLabelText('Lifetime'));
    expect(field('Lasts, in months').disabled).toBe(true);
    expect(field('Lasts, in months').value).toBe('');
  });
});

describe('starting from a transaction', () => {
  const bought = (by: number) =>
    Number(
      t.sqlite
        .prepare(
          `insert into transactions (account_id, attributed_user_id, date, raw_description, normalized_merchant, amount_cents, created_by, created_at, updated_at)
           values (?, ?, '2026-12-20', 'HARBOUR HOME', 'HARBOUR HOME', -8900, ?, '2026-12-20T12:00:00.000Z', '2026-12-20T12:00:00.000Z')`,
        )
        .run(account, by, by).lastInsertRowid,
    );

  it('fills in the store, day and whole amount, even of a split one', async () => {
    const id = bought(sam);
    const groceries = categoryIdByName(t.db, 'Groceries');
    setTransactionSplits({
      txnId: id,
      parts: [
        { categoryId: groceries, amountCents: -60_00, person: 'follow' },
        { categoryId: groceries, amountCents: -29_00, person: alex },
      ],
      userId: sam,
    });
    await open({ kind: 'warranty', transactionId: String(id) });
    expect([field('Store').value, field('Price').value, field('Bought').value]).toEqual(['HARBOUR HOME', '89.00', '2026-12-20']);
    type('Item', 'Kettle');
    expect(await save('Add warranty')).toMatchObject({ transactionId: id });
  });

  it('offers the other two forms, with the same transaction', async () => {
    const id = bought(alex);
    await open({ kind: 'warranty', transactionId: String(id) });
    const links = within(screen.getByText(/^Something else\?/)).getAllByRole('link');
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['a bill', `/bills/new?kind=bill&transactionId=${id}`],
      ['a loan', `/bills/new?kind=loan&transactionId=${id}`],
    ]);
  });

  it('counts a loan from the day of the transaction', async () => {
    const id = bought(alex);
    await open({ kind: 'loan', transactionId: String(id) });
    expect([field('On').value, field('Started').value, field('Lender').value]).toEqual(['2026-12-20', '2026-12-20', 'HARBOUR HOME']);
  });

  it.each(['999999', 'abc', ''])('opens empty for "%s"', async (transactionId) => {
    await open({ kind: 'warranty', transactionId });
    expect(field('Price').value).toBe('');
    expect(screen.queryByText(/^Something else\?/)).toBeNull();
  });
});
