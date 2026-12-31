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
    expect(screen.queryByLabelText('Rate, %')).toBeNull();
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
  it('takes a name, what is owing, the payment and the rate', async () => {
    await open({ kind: 'loan' });
    expect(screen.queryByLabelText('How the rate is charged')).toBeNull();
    type('Name', 'Car loan');
    type('Owing today', '9000');
    type('Payment each month', '250');
    type('Rate, %', '6.5');
    const item = await save('Add loan');
    expect(listLoanAnchors(item.id)).toMatchObject([{ asOfDate: TODAY, balanceCents: 9_000_00 }]);
    expect(item).toMatchObject({
      kind: 'loan',
      currentBalanceCents: 9_000_00,
      billingCycle: 'monthly',
      billingAmountCents: 250_00,
      interestRateBps: 650,
      interestRateBasis: 'apr_monthly',
      loanDirection: 'owed',
    });
  });

  it('says when interest is added as soon as there is a rate, the 1st for a line of credit', async () => {
    await open({ kind: 'loan' });
    expect(screen.queryByLabelText('When interest is added')).toBeNull();
    type('Name', 'Line of credit');
    type('Owing today', '3000');
    type('Rate, %', '7.5');
    expect(field('When interest is added').value).toBe('start');
    type('How the rate is charged', 'apr_daily');
    expect(field('When interest is added').value).toBe('first');
    expect(screen.getByText('Next added on Jan 1, 2027.')).toBeTruthy();
    expect(await save('Add loan')).toMatchObject({ postingDay: 1, interestRateBasis: 'apr_daily' });
  });

  it('needs neither a payment nor a rate', async () => {
    await open({ kind: 'loan' });
    type('Name', 'From Riley');
    type('Owing today', '400');
    expect(await save('Add loan')).toMatchObject({ currentBalanceCents: 400_00, billingCycle: null, interestRateBps: null });
  });

  it('turns its words round for money lent out', async () => {
    await open({ kind: 'loan' });
    type('Who owes', 'lent');
    type('Name', 'Riley');
    type('Owed to you today', '400');
    expect(await save('Add loan')).toMatchObject({ loanDirection: 'lent', currentBalanceCents: 400_00 });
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

  it.each(['999999', 'abc', ''])('opens empty for "%s"', async (transactionId) => {
    await open({ kind: 'warranty', transactionId });
    expect(field('Price').value).toBe('');
    expect(screen.queryByText(/^Something else\?/)).toBeNull();
  });
});
