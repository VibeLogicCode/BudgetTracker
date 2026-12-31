// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { categoryIdByName, createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { addItem } from '../helpers/items';
import { GET as figures } from '@/app/api/loans/[id]/estimate/route';
import { createSession, SESSION_COOKIE_NAME, type SessionUser } from '@/lib/auth/session';
import { assignTransactionToLoan, itemLedger, listLoanAnchors, listLoanRules, listRateHistory, setLoanAnchor } from '@/lib/loans';
import { setTransactionSplits } from '@/lib/splits';
import { createManualTransaction } from '@/lib/transactions';
import { getWarrantyItem, type WarrantyInput } from '@/lib/warranty/items';
import { SaidHere } from '@/components/ui/Said';
import ItemPage from '@/app/(app)/bills/[id]/page';

let user: SessionUser;
vi.mock('@/lib/auth/session', async (original) => ({ ...(await original<typeof import('@/lib/auth/session')>()), requireUser: async () => user }));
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
  t = createSeededTestDb();
  alex = insertTestUser(t.db, { name: 'Alex', username: 'alex', role: 'admin' });
  sam = insertTestUser(t.db, { name: 'Sam', username: 'sam', role: 'member' });
  chequing = insertTestAccount(t.db, { name: 'Joint chequing', type: 'chequing', ownerUserId: null });
  as(alex, { role: 'admin' });
  // The forms ask the real route, so what they say before a save is what the save then does.
  const cookie = `${SESSION_COOKIE_NAME}=${createSession(alex).token}`;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const id = /^\/api\/loans\/(\d+)\/estimate/.exec(url)![1]!;
      const request = new Request(`http://nas.local:3000${url}`, { headers: { host: 'nas.local:3000', origin: 'http://nas.local:3000', cookie } });
      return figures(request, { params: Promise.resolve({ id }) });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  t.cleanup();
  vi.useRealTimers();
});

const history = () => screen.getByRole('region', { name: 'History' });
const lines = () => within(history()).getAllByRole('listitem');
const said = () => lines().map((line) => textOf(line));
const line = (words: string | RegExp) => lines().find((one) => (typeof words === 'string' ? textOf(one).includes(words) : words.test(textOf(one))))!;
/** Opens a line of the history, and gives back what is in it. */
const press = (words: string | RegExp) => {
  const found = line(words);
  fireEvent.click(within(found).getAllByRole('button')[0]!);
  return found;
};
const set = (label: string | RegExp, value: string) => fireEvent.change(within(dialog()).getByLabelText(label), { target: { value } });
const effect = () => textOf(within(dialog()).getAllByRole('status')[0]);

/** A payment typed in on the page's own form. */
async function record(id: number, amount: string, paidOn: string) {
  fireEvent.click(button('Record a payment'));
  set('How much', amount);
  set('Date', paidOn);
  fireEvent.click(within(dialog()).getByRole('button', { name: 'Save payment' }));
  await screen.findByText(/^Saved\./);
  await reopen(id);
}
/** A payment the bank sent. */
function fromBank(id: number, date: string, cents: number, description = 'BIRCH TRUST PMT') {
  const txnId = unlinked(date, cents, description);
  assignTransactionToLoan({ txnId, itemId: id, viewer: user });
  return txnId;
}
/** One in the accounts that nobody has put on a loan. */
function unlinked(date: string, cents: number, description = 'BIRCH TRUST PMT') {
  const txnId = createManualTransaction({ accountId: chequing, date, description, amountCents: cents, categoryId: null, attributedUserId: null, notes: null, userId: alex, actorRole: 'admin' });
  t.sqlite.prepare("update transactions set origin = 'csv' where id = ?").run(txnId);
  return txnId;
}
/** $1,500 lent on Nov 10 at 6%, the way a loan between two people is typed in. */
const riley = (over: Partial<WarrantyInput> = {}) =>
  addItem('loan', {
    name: 'Loan to Riley',
    vendor: 'Riley',
    ownerUserId: alex,
    loanDirection: 'lent',
    purchaseDate: '2026-11-10',
    balanceAsOfDate: '2026-11-10',
    currentBalanceCents: 1_500_00,
    interestRateBps: 600,
    interestRateBasis: 'apr_daily',
    postingDay: 1,
    ...over,
  });

describe('a loan page', () => {
  it('says one figure big, to the cent, with what is in it under it', async () => {
    await open(riley());
    const big = document.querySelectorAll('[data-hero]');
    expect(big).toHaveLength(1);
    expect(textOf(big[0]!.parentElement)).toBe('$1,511.86owed to you today');
    expect(textOf(screen.getByRole('region', { name: 'Owed to you today' }))).toContain(
      '$1,505.18, plus $6.68 interest so far this month. It is added on Jan 1. The rate is 6% a year.',
    );
    expect(screen.getByRole('link', { name: 'Back to loans' }).getAttribute('href')).toBe('/bills?tab=loans');
  });

  it('says how far along a debt is, and when it ends', async () => {
    await open(mortgage());
    const top = textOf(screen.getByRole('region', { name: 'Owing today' }));
    expect(top).toMatch(/\d+% paid off, done by [A-Z][a-z]+ 20\d\d\./);
    expect(top).toContain('The rate is 5% a year.');
  });

  it('has one filled button, and one more beside it', async () => {
    await open(mortgage());
    for (const name of ['Record a payment', 'Check the balance', 'Edit']) expect(button(name)).toBeTruthy();
    expect([...document.querySelectorAll('.btn--primary')].map(textOf)).toEqual(['Record a payment']);
  });

  it('says it is paid off, and nothing about a bar', async () => {
    await open(riley({ currentBalanceCents: 0 }));
    const top = textOf(screen.getByRole('region', { name: 'Owed to you today' }));
    expect(top).toContain('$0.00');
    expect(top).toContain('Paid off.');
    expect(top).not.toContain('%');
  });

  it('folds the details, and keeps all of them', async () => {
    const id = mortgage({ warrantyMonths: 300, notes: 'Renews every five years' });
    await open(id);
    const details = fold('Details');
    expect(details.open).toBe(false);
    for (const part of ['Payments found by name', 'Original amount$400,000.00', 'Interest5% a year', 'Renews every five years', 'Yearly rate, one twelfth charged each month', 'Interest is added1st of each month']) {
      expect(textOf(details)).toContain(part);
    }
    expect(textOf(fold('Documents (0)'))).toContain('Nothing added yet.');
  });

  it('keeps the balance to those it belongs to, and lets anybody record a payment', async () => {
    const id = riley();
    as(sam);
    await open(id);
    expect(button('Record a payment')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Check the balance' })).toBeNull();
    // The start of the loan is a balance, so there is nothing to press on it.
    expect(within(line('Owed at the start')).queryByRole('button')).toBeNull();
  });
});

describe('its history', () => {
  it('is one list of all that happened, newest first, and each balance follows from the one before', async () => {
    const id = riley();
    await open(id);
    await record(id, '500', '2026-12-12');
    expect(said()).toEqual([
      'Dec 12They paid$5.18 interest, $494.82 off the loan−$500.00$1,005.18',
      'Dec 1Interest added21 days at 6%+$5.18$1,505.18',
      'Nov 10Owed at the start$1,500.00',
    ]);
  });

  it('shows the sum behind a charge', async () => {
    await open(riley());
    expect(textOf(press('Interest added'))).toContain('Worked out daily on $1,500.00. That is about 25 cents a day.');
  });

  it('shows the same months and the same days', async () => {
    const id = riley();
    await open(id);
    await record(id, '500', '2026-12-12');
    const views = within(history()).getByRole('group', { name: 'Show the history' });
    expect(within(views).getAllByRole('button').map(textOf)).toEqual(['Every entry', 'By month', 'By day']);
    const cells = () => within(history()).getAllByRole('row').slice(1).map((row) => [...row.querySelectorAll('td')].map(textOf));
    const big = textOf(document.querySelector('[data-hero]')).slice(1);

    fireEvent.click(within(views).getByRole('button', { name: 'By month' }));
    expect(cells()).toEqual([
      ['Dec 1 to today', '500.00', expect.any(String), big],
      ['Nov 10 to Dec 1', '', '5.18', '1,505.18'],
    ]);
    fireEvent.click(within(views).getByRole('button', { name: 'By day' }));
    expect(cells()[0]).toEqual(['Today', '', expect.any(String), '1,005.18']);
    expect(cells().find(([day]) => day!.startsWith('Dec 12'))![0]).toBe('Dec 12They paid $500.00');
    expect(cells().find(([day]) => day!.startsWith('Dec 1I'))![0]).toBe('Dec 1Interest added $5.18');
  });

  it('has no days on a loan without interest, and still has its months', async () => {
    await open(riley({ interestRateBps: null, interestRateBasis: null }));
    const views = within(history()).getByRole('group', { name: 'Show the history' });
    expect(within(views).getAllByRole('button').map(textOf)).toEqual(['Every entry', 'By month']);
  });

  it('shows lately first, and the rest on request', async () => {
    const id = mortgage({ purchaseDate: '2024-01-01', balanceAsOfDate: '2024-01-01' });
    await open(id);
    expect(lines()).toHaveLength(12);
    expect(said().at(-1)).not.toContain('Owed at the start');
    fireEvent.click(within(history()).getByRole('button', { name: 'Show older' }));
    expect(said().at(-1)).toContain('Owed at the start');
    expect(within(history()).queryByRole('button', { name: 'Show older' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Download as a spreadsheet' }).getAttribute('href')).toBe(`/api/loans/${id}/ledger.csv`);
  });

  it('keeps every payment when a balance is checked, as one more line', async () => {
    const id = riley();
    await open(id);
    await record(id, '500', '2026-12-12');
    setLoanAnchor({ itemId: id, asOfDate: '2026-12-20', balanceCents: 1_010_00, source: 'reconcile', actorUserId: alex });
    await reopen(id);
    expect(said().map((words) => words.replace(/^[A-Z][a-z]+ \d+/, '').replace(/[−+$].*/, ''))).toEqual(['Balance checked', 'Interest added19 days at 6%', 'They paid', 'Interest added21 days at 6%', 'Owed at the start']);
    expect(said()[0]).toMatch(/^Dec 20Balance checked\$\d\.\d\d more than the app had\+\$\d\.\d\d\$1,010\.00$/);
  });

  it('is short on a loan nobody has paid yet, and says so on one without a balance', async () => {
    const id = addItem('loan', { name: 'Car loan', ownerUserId: alex });
    await open(id);
    expect(textOf(history())).toBe('HistoryNo payments or balances.Find payments by name');
    fireEvent.click(within(history()).getByRole('button', { name: 'Find payments by name' }));
    fireEvent.change(within(dialog()).getByLabelText('Name contains'), { target: { value: 'BIRCH TRUST' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Add name' }));
    await vi.waitFor(() => expect(listLoanRules(id).map((rule) => rule.merchantContains)).toEqual(['BIRCH TRUST']));
  });

  it('offers to count the regular payment it found in the accounts, and takes it back', async () => {
    const id = mortgage();
    const top = () => screen.getByRole('region', { name: 'Owing today' });
    const big = () => textOf(document.querySelector('[data-hero]'));
    await open(id);
    expect(textOf(top())).toContain('No payments are counted since Oct 1, so this may be too high.');
    for (const day of ['2026-09-03', '2026-10-05', '2026-11-03', '2026-12-03']) unlinked(day, -2_145_00);
    await reopen(id);
    expect(textOf(top())).toContain('3 payments of $2,145.00 to BIRCH TRUST PMT are not counted, so this is too high.');
    const before = big();
    const count = async () => {
      fireEvent.click(within(top()).getByRole('button', { name: 'Count them' }));
      await screen.findByText('Name added. 4 past payments linked, $6,435.00 taken off the balance. 1 was in it already.');
    };
    await count();
    fireEvent.click(button('Undo'));
    await screen.findByText('Undone.');
    await reopen(id);
    expect(big()).toBe(before);
    await count();
    await reopen(id);
    expect(textOf(top())).not.toContain('too high');
    expect(big()).not.toBe(before);
  });

  it('does not say a payment is missing before one was due, or on money we lent', async () => {
    await open(mortgage({ balanceAsOfDate: '2026-12-10', purchaseDate: '2026-12-10' }));
    expect(screen.queryByText(/too high/)).toBeNull();
    cleanup();
    await open(riley({ billingCycle: 'monthly', billingAmountCents: 100_00 }));
    expect(screen.queryByText(/too high/)).toBeNull();
    // Nor is there a name to find what they pay back by: only money that goes out is.
    expect(screen.queryByRole('button', { name: 'Find payments by name' })).toBeNull();
  });

  it('says which payments the first balance has already', async () => {
    const id = mortgage();
    fromBank(id, '2026-09-15', -500_00);
    await open(id);
    expect(said().at(-1)).toBe('Sep 15PaymentAlready in the balance of Oct 1−$500.00');
  });
});

describe('a payment on a line', () => {
  it('that was typed in can be changed, and the balance follows', async () => {
    const id = riley();
    await open(id);
    await record(id, '500', '2026-12-12');
    fireEvent.click(within(press('They paid')).getByRole('button', { name: 'Change Dec 12' }));
    expect((within(dialog()).getByLabelText('How much') as HTMLInputElement).value).toBe('500.00');
    expect((within(dialog()).getByLabelText('Date') as HTMLInputElement).value).toBe('2026-12-12');
    set('How much', '600');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save payment' }));
    await screen.findByText('Saved. $600.00 came off what they owe.');
    expect(itemLedger(id, user).rows.map((row) => row.amountCents)).toEqual([600_00]);
  });

  it('that was typed in can be deleted, and put back', async () => {
    const id = riley();
    await open(id);
    await record(id, '500', '2026-12-12');
    fireEvent.click(within(press('They paid')).getByRole('button', { name: 'Delete Dec 12' }));
    await screen.findByText('Payment deleted. It is gone from Transactions too.');
    expect(t.sqlite.prepare('select count(*) as n from transactions').get()).toEqual({ n: 0 });
    fireEvent.click(button('Undo'));
    await screen.findByText('Saved. $500.00 came off what they owe.');
    expect(itemLedger(id, user).rows.map((row) => [row.date, row.amountCents, row.afterBalance])).toEqual([['2026-12-12', 500_00, true]]);
  });

  it('that came from the bank can only be unlinked, and stays in Transactions', async () => {
    const id = mortgage();
    const txnId = fromBank(id, '2026-11-03', -500_00);
    await open(id);
    const row = press(/^Nov 3Payment/);
    expect(within(row).queryByRole('button', { name: /^Change/ })).toBeNull();
    expect(within(row).getByRole('link', { name: 'Open in Transactions' }).getAttribute('href')).toBe(`/transactions?id=${txnId}`);
    fireEvent.click(within(row).getByRole('button', { name: /^Unlink/ }));
    await screen.findByText('Unlinked. The transaction itself is untouched.');
    expect(itemLedger(id, user).rows).toEqual([]);
    expect(t.sqlite.prepare('select count(*) as n from transactions').get()).toEqual({ n: 1 });
  });

  it('says how much of a transaction is on it when that is not all', async () => {
    const id = mortgage();
    const txnId = fromBank(id, '2026-11-03', -2_145_00);
    const spent = categoryIdByName(t.db, 'Groceries');
    setTransactionSplits({
      txnId,
      parts: [{ categoryId: spent, loanItemId: id, amountCents: -1_700_00 }, { categoryId: spent, amountCents: -445_00 }],
      userId: alex,
      viewer: user,
    });
    await open(id);
    const row = press(/^Nov 3Payment/);
    expect(textOf(row)).toContain('−$1,700.00');
    expect(textOf(row)).toContain('part of $2,145.00');
  });

  it('of the day of a balance asks which came first', async () => {
    const id = riley();
    fromBank(id, '2026-12-20', 200_00, 'E-TRANSFER');
    setLoanAnchor({ itemId: id, asOfDate: '2026-12-20', balanceCents: 1_300_00, source: 'reconcile', actorUserId: alex });
    await open(id);
    const row = press('They paid');
    const which = within(row).getByRole('group', { name: 'Was it in the balance of Dec 20?' });
    expect(within(which).getByRole('button', { name: 'Yes, already in it' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(which).getByRole('button', { name: 'No, it came after' }));
    await screen.findByText('Saved. $200.00 came off what they owe.');
    await reopen(id);
    expect(textOf(document.querySelector('[data-hero]'))).toMatch(/^\$1,10\d\.\d\d$/);
  });
});

describe('a balance on a line', () => {
  it('can be changed for its own day, and taken out', async () => {
    const id = riley();
    setLoanAnchor({ itemId: id, asOfDate: '2026-12-20', balanceCents: 15_00, source: 'reconcile', actorUserId: alex });
    await open(id);
    fireEvent.click(within(press('Balance checked')).getByRole('button', { name: 'Change the balance of Dec 20' }));
    expect(textOf(dialog())).toContain('Change the balance of Dec 20');
    expect(within(dialog()).queryByLabelText('On')).toBeNull();
    set('What they owe', '1500');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save balance' }));
    await screen.findByText(/^Balance saved\./);
    expect(listLoanAnchors(id).filter((anchor) => anchor.retractedAt === null).map((anchor) => [anchor.asOfDate, anchor.balanceCents])).toEqual([['2026-11-10', 1_500_00], ['2026-12-20', 1_500_00]]);

    await reopen(id);
    fireEvent.click(within(press('Balance checked')).getByRole('button', { name: 'Delete the balance of Dec 20' }));
    await screen.findByText('Balance deleted.');
    expect(listLoanAnchors(id).filter((anchor) => anchor.retractedAt === null)).toHaveLength(1);
    fireEvent.click(button('Undo'));
    await screen.findByText('The balance is back.');
    expect(listLoanAnchors(id).filter((anchor) => anchor.retractedAt === null)).toHaveLength(2);
  });

  it('the loan counts from can be changed, and not taken out', async () => {
    await open(riley());
    const start = press('Owed at the start');
    expect(within(start).getByRole('button', { name: 'Change the balance of Nov 10' })).toBeTruthy();
    expect(within(start).queryByRole('button', { name: /^Delete/ })).toBeNull();
  });
});

describe('Record a payment', () => {
  const press = () => fireEvent.click(button('Record a payment'));

  it('fills in all of it, and says that it pays the loan off', async () => {
    const id = riley();
    await open(id);
    press();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'All of it, $1,511.86' }));
    expect((within(dialog()).getByLabelText('How much') as HTMLInputElement).value).toBe('1511.86');
    await vi.waitFor(() => expect(effect()).toBe('This pays off the loan.$1,500.00 off the loan and $11.86 interest.'));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save payment' }));
    await screen.findByText('Saved. $1,511.86 came off, and the loan is paid off.');
    await reopen(id);
    expect(textOf(document.querySelector('[data-hero]'))).toBe('$0.00');
  });

  it('writes an ordinary transaction from the account chosen, with the usual payment filled in', async () => {
    await open(mortgage());
    press();
    expect((within(dialog()).getByLabelText('How much') as HTMLInputElement).value).toBe('2145.00');
    expect(textOf(within(dialog()).getByLabelText('Account'))).toBe('Joint chequing');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save payment' }));
    await screen.findByText(/^Saved\. \$2,145\.00 came off what you owe\.$/);
    expect(t.sqlite.prepare('select date, amount_cents, account_id from transactions').all()).toEqual([{ date: '2026-12-28', amount_cents: -2_145_00, account_id: chequing }]);
  });

  it('takes more money lent on the same form', async () => {
    const id = riley();
    await open(id);
    press();
    const what = within(dialog()).getByRole('group', { name: 'What happened' });
    expect(within(what).getAllByRole('button').map(textOf)).toEqual(['They paid', 'You lent more']);
    fireEvent.click(within(what).getByRole('button', { name: 'You lent more' }));
    set('How much', '200');
    await vi.waitFor(() => expect(effect()).toBe('That makes it $1,711.86.'));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save payment' }));
    await screen.findByText(/^Saved\./);
    expect(itemLedger(id, user).rows.map((row) => row.amountCents)).toEqual([-200_00]);
  });

  it('asks about the balance only on the day of one, and says when it changes nothing', async () => {
    const id = riley();
    setLoanAnchor({ itemId: id, asOfDate: '2026-12-20', balanceCents: 1_400_00, source: 'reconcile', actorUserId: alex });
    await open(id);
    press();
    set('How much', '100');
    expect(within(dialog()).queryByRole('checkbox')).toBeNull();
    set('Date', '2026-12-15');
    await vi.waitFor(() => expect(effect()).toBe('What is owed stays the same.It is already in the balance of Dec 20.'));
    set('Date', '2026-12-20');
    await vi.waitFor(() => expect(effect()).toMatch(/^That leaves \$1,30\d\.\d\d\./));
    const box = within(dialog()).getByRole('checkbox', { name: 'Already in the balance of Dec 20' }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await vi.waitFor(() => expect(effect()).toBe('What is owed stays the same.It is already in the balance of Dec 20.'));
  });

  it('needs an account to put it in', async () => {
    t.sqlite.prepare('delete from accounts').run();
    await open(riley());
    press();
    expect(textOf(dialog())).toContain('Add a bank or cash account in Settings first.');
  });
});

describe('Check the balance', () => {
  const press = () => fireEvent.click(button('Check the balance'));

  it('holds what was typed against the same day, before it is saved', async () => {
    const id = riley();
    await open(id);
    press();
    await vi.waitFor(() => expect(effect()).toBe('The app has $1,511.86 for Dec 28.'));
    set('What they owe', '1,500.00');
    await vi.waitFor(() => expect(effect()).toBe('The app has $1,511.86 for Dec 28.$11.86 less goes in as one line. Everything before it stays.'));
    set('On', '2026-12-01');
    await vi.waitFor(() => expect(effect()).toContain('The app has $1,505.18 for Dec 1.'));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save balance' }));
    await screen.findByText('Balance saved. It is $5.18 less than the app had.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(listLoanAnchors(id).at(-1)).toMatchObject({ asOfDate: '2026-12-01', balanceCents: 1_500_00 });
  });

  it('takes a balance between people with the interest in it, and a bank’s without', async () => {
    await open(riley());
    press();
    const box = () => within(dialog()).queryByRole('checkbox') as HTMLInputElement | null;
    await vi.waitFor(() => expect(box()).not.toBeNull());
    expect(box()!.checked).toBe(true);
    expect(textOf(box()!.closest('label'))).toBe('This includes the $6.68 interest so far');

    const id = mortgage();
    await reopen(id);
    press();
    expect(within(dialog()).getByLabelText('What the lender says you owe')).toBeTruthy();
    await vi.waitFor(() => expect(box()).not.toBeNull());
    expect(box()!.checked).toBe(false);
    expect(effect()).toMatch(/^The app has \$[\d,.]+ for Dec 28, without \$[\d,.]+ interest so far\.$/);
    set('What the lender says you owe', '299,500.00');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save balance' }));
    await screen.findByText(/^Balance saved\./);
    expect(listLoanAnchors(id).at(-1)).toMatchObject({ balanceCents: 299_500_00, leavesOutInterest: true });
    await reopen(id);
    // The interest of December goes on building up, and joins it on the 1st.
    expect(textOf(screen.getByRole('region', { name: 'Owing today' }))).toMatch(/\$299,500\.00, plus \$1,\d{3}\.\d\d interest so far this month\./);
  });

  it('gives a loan its first balance', async () => {
    const id = addItem('loan', { name: 'Car loan', ownerUserId: alex });
    await open(id);
    expect(textOf(screen.getByText(/^No balance yet/))).toBe('No balance yet. Add it with Check the balance, and everything here counts from it.');
    expect(document.querySelectorAll('[data-hero]')).toHaveLength(0);
    press();
    set('What the lender says you owe', '9000');
    await vi.waitFor(() => expect(effect()).toMatch(/^This is the first balance\./));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save balance' }));
    await screen.findByText('Balance saved.');
    expect(getWarrantyItem(id, user)!.currentBalanceCents).toBe(9_000_00);
  });
});

describe('a loan that is not set up yet', () => {
  it('asks how a rate is charged rather than guessing, and opens Edit on that question', async () => {
    const id = addItem('loan', { name: 'Car loan', ownerUserId: alex, currentBalanceCents: 9_000_00, interestRateBps: 650, interestRateBasis: 'apr_monthly' });
    // As a loan from before the question was asked still is.
    t.sqlite.prepare('update warranty_items set interest_rate_basis = null where id = ?').run(id);
    await open(id);
    fireEvent.click(button('Choose how it is charged'));
    expect(document.activeElement).toBe(within(dialog()).getByLabelText('How the rate is charged'));
  });

  it('can count interest from an earlier day than its first rate, and takes it back', async () => {
    const id = riley();
    t.sqlite.prepare("update loan_rate_history set effective_from = '2026-12-24' where item_id = ?").run(id);
    await open(id);
    expect(textOf(screen.getByRole('region', { name: 'Owed to you today' }))).toContain('interest since Dec 24.');
    expect(textOf(fold('Details'))).toContain('Interest is only counted from Dec 24.');
    fireEvent.click(screen.getByRole('button', { name: 'Count it from Nov 10', hidden: true }));
    await screen.findByText('Interest is counted from Nov 10 now.');
    expect(listRateHistory(id)[0]!.effectiveFrom).toBe('2026-11-10');
    fireEvent.click(button('Undo'));
    await screen.findByText('Interest is counted from Dec 24 now.');
    expect(listRateHistory(id)[0]!.effectiveFrom).toBe('2026-12-24');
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
