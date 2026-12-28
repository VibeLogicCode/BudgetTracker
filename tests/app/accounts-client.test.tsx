// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccountsClient, type AccountRow, type FormatOption, type PersonOption } from '@/app/(app)/settings/accounts/accounts-client';
import { createAccountAction, setAccountActiveAction, updateAccountAction } from '@/app/(app)/settings/accounts/actions';
import { discrepancyMessage } from '@/lib/discrepancy-message';

vi.mock('@/app/(app)/settings/accounts/actions', () => ({
  createAccountAction: vi.fn(async () => ({ message: 'Visa added.' })),
  updateAccountAction: vi.fn(async () => ({ message: 'Chequing saved.' })),
  setAccountActiveAction: vi.fn(async () => ({ message: 'Chequing is hidden.' })),
}));

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

const PEOPLE: PersonOption[] = [{ id: 1, name: 'Alex' }];
const FORMATS: FormatOption[] = [
  { id: 10, name: 'Corner Bank Chequing' },
  { id: 11, name: 'Corner Bank Visa' },
];
const TODAY = '2026-08-22';

function account(over: Partial<AccountRow> = {}): AccountRow {
  return {
    id: 42,
    name: 'Chequing',
    institution: 'Corner Bank',
    type: 'chequing',
    ownerUserId: null,
    isActive: true,
    isSimplefinManaged: false,
    importProfileId: null,
    importProfileName: null,
    expectedImportWeeks: null,
    latestBalanceCents: null,
    latestBalanceDate: null,
    latestBalanceMovedCents: 0,
    discrepancies: [],
    ...over,
  };
}

const show = (...accounts: AccountRow[]) =>
  render(<AccountsClient accounts={accounts} people={PEOPLE} formats={FORMATS} today={TODAY} />);
const sentTo = (action: unknown) =>
  Object.fromEntries(vi.mocked(action as (previous: object, formData: FormData) => unknown).mock.calls[0][1]);

function choose(item: string, name = 'Chequing') {
  fireEvent.click(screen.getByRole('button', { name: `More for ${name}` }));
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
}

function edit(over: Partial<AccountRow> = {}) {
  show(account(over));
  choose('Edit…');
  return within(screen.getByRole('dialog'));
}

const options = (select: HTMLElement) => [...(select as HTMLSelectElement).options].map((option) => option.textContent);
const valueOf = (control: HTMLElement) => (control as HTMLInputElement | HTMLSelectElement).value;

describe('Accounts: the list', () => {
  it('says what each account is, whose, and what is in it', () => {
    show(
      account({ latestBalanceCents: 123456, latestBalanceDate: '2026-08-15' }),
      account({ id: 2, name: 'Visa', type: 'credit', ownerUserId: 1, latestBalanceCents: -45000, latestBalanceDate: '2025-12-31' }),
      account({ id: 3, name: 'Old one', isActive: false, institution: '' }),
    );
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      'ChequingChequing, Corner Bank, Shared$1,234.56on Aug 15More',
      expect.stringMatching(/^VisaCredit card, Corner Bank, Alex.\$450\.00on Dec 31, 2025More$/),
      'Old oneHidden, chequing, SharedNo balance yetMore',
    ]);
  });

  it('does not put the statement’s date on a balance that has moved since', () => {
    show(account({ latestBalanceCents: 97500, latestBalanceDate: '2026-08-01', latestBalanceMovedCents: -2500 }));
    expect(screen.getByText('$975.00')).toBeTruthy();
    expect(screen.queryByText('on Aug 1')).toBeNull();
    expect(screen.getByText('Based on Aug 1')).toBeTruthy();
  });

  it('leaves the date off a balance from today or yesterday', () => {
    show(
      account({ latestBalanceCents: 97500, latestBalanceDate: '2026-08-22' }),
      account({ id: 2, name: 'Visa', latestBalanceCents: -45000, latestBalanceDate: '2026-08-21', latestBalanceMovedCents: -2500 }),
      account({ id: 3, name: 'Savings', latestBalanceCents: 100, latestBalanceDate: '2026-08-20', latestBalanceMovedCents: 50 }),
    );
    expect(screen.queryByText(/Aug 2[12]/)).toBeNull();
    expect(screen.getByText('Based on Aug 20')).toBeTruthy();
  });

  it('shows each stretch where the statement and the transactions disagree', () => {
    const gaps = [
      { accountId: 42, fromDate: '2026-07-01', toDate: '2026-07-20', expectedCents: 95000, impliedCents: 100000, deltaCents: 5000 },
      { accountId: 42, fromDate: '2026-05-01', toDate: '2026-05-15', expectedCents: 20000, impliedCents: 19000, deltaCents: -1000 },
    ];
    show(account({ discrepancies: gaps }));
    for (const gap of gaps) expect(screen.getByText(discrepancyMessage(gap))).toBeTruthy();
  });

  it('says nothing about them for an account that adds up', () => {
    show(account());
    expect(screen.queryByText(/missing rows/i)).toBeNull();
  });

  it('starts with a way to add the first one', () => {
    show();
    expect(screen.getByText('No accounts yet')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Add account' })).toHaveLength(1);
  });
});

describe('discrepancyMessage', () => {
  const gap = { accountId: 1, fromDate: '2026-07-01', toDate: '2026-07-20', expectedCents: 95000, impliedCents: 100000 };

  it('says which way the statement differs, and between which days, without guessing why', () => {
    expect(discrepancyMessage({ ...gap, deltaCents: 5000 })).toBe(
      'Your statement balance for Jul 20, 2026 is $50.00 lower than your imported transactions account for. An import is probably missing rows between Jul 1, 2026 and Jul 20, 2026.',
    );
    expect(discrepancyMessage({ ...gap, deltaCents: -5000 })).toContain('$50.00 higher than');
  });
});

describe('Accounts: the menu', () => {
  it('is Edit and Hide account', () => {
    show(account());
    fireEvent.click(screen.getByRole('button', { name: 'More for Chequing' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Edit…', 'Hide account']);
  });

  it('hides with one tap and says so', async () => {
    show(account());
    choose('Hide account');
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Chequing is hidden.'));
    expect(sentTo(setAccountActiveAction)).toEqual({ accountId: '42', active: '0' });
  });

  it('shows a hidden one again', async () => {
    show(account({ isActive: false }));
    choose('Show account');
    await waitFor(() => expect(sentTo(setAccountActiveAction)).toEqual({ accountId: '42', active: '1' }));
  });
});

describe('Accounts: Edit', () => {
  it('starts from what the account has, and saves everything together', async () => {
    const dialog = edit({ ownerUserId: 1, importProfileId: 10, importProfileName: 'Corner Bank Chequing', expectedImportWeeks: 5 });
    expect(valueOf(dialog.getByLabelText('Name'))).toBe('Chequing');
    expect(valueOf(dialog.getByLabelText('Person'))).toBe('1');
    expect(valueOf(dialog.getByLabelText('Bank file format'))).toBe('10');
    expect(valueOf(dialog.getByLabelText('Remind me to import'))).toBe('5');

    fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'Everyday' } });
    fireEvent.change(dialog.getByLabelText('Person'), { target: { value: '' } });
    fireEvent.change(dialog.getByLabelText('Bank file format'), { target: { value: '11' } });
    fireEvent.change(dialog.getByLabelText('Remind me to import'), { target: { value: '0' } });
    fireEvent.change(dialog.getByLabelText('Balance today'), { target: { value: '500.00' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sentTo(updateAccountAction)).toEqual({
      accountId: '42',
      name: 'Everyday',
      owner: '',
      profile: '11',
      cadence: '0',
      balance: '500.00',
      asOfDate: TODAY,
    });
  });

  it('Cancel saves nothing', () => {
    const dialog = edit();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(updateAccountAction).not.toHaveBeenCalled();
  });

  it('keeps the dialog and what was typed when the server refuses', async () => {
    vi.mocked(updateAccountAction).mockResolvedValueOnce({ error: 'Enter a valid balance.' });
    const dialog = edit();
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Enter a valid balance.');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('starts the balance empty whatever is stored, because an empty one is left alone', () => {
    const dialog = edit({ latestBalanceCents: 999999, latestBalanceDate: '2020-01-01' });
    expect(valueOf(dialog.getByLabelText('Balance today'))).toBe('');
    expect(valueOf(dialog.getByLabelText('On'))).toBe(TODAY);
  });

  it('asks for what is owed on a card', () => {
    const dialog = edit({ type: 'credit' });
    expect(dialog.getByLabelText('You owe today')).toBeTruthy();
    expect(dialog.queryByLabelText('Balance today')).toBeNull();
  });

  it('offers only formats an import would accept, plus asking', () => {
    expect(options(edit().getByLabelText('Bank file format'))).toEqual(['Ask when importing', 'Corner Bank Chequing', 'Corner Bank Visa']);
  });

  it('keeps a format that was turned off, so a new name does not clear it', () => {
    const select = edit({ importProfileId: 99, importProfileName: 'Harbour Bank' }).getByLabelText('Bank file format');
    expect(valueOf(select)).toBe('99');
    expect(options(select)).toContain('Harbour Bank (off)');
  });

  it('keeps a number of weeks the list does not offer', () => {
    const select = edit({ expectedImportWeeks: 7 }).getByLabelText('Remind me to import');
    expect(valueOf(select)).toBe('7');
    expect(options(select)).toContain('Every 7 weeks');
  });

  it('asks for no format on an account bank sync fills, and keeps its reminder', () => {
    const dialog = edit({ isSimplefinManaged: true, expectedImportWeeks: 5 });
    expect(dialog.queryByLabelText('Bank file format')).toBeNull();
    expect(valueOf(dialog.getByLabelText('Remind me to import'))).toBe('5');
  });

  it('asks neither for something you own, and sends back what was stored', async () => {
    const dialog = edit({ type: 'asset', importProfileId: 10, expectedImportWeeks: 5 });
    expect(dialog.queryByLabelText('Bank file format')).toBeNull();
    expect(dialog.queryByLabelText('Remind me to import')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sentTo(updateAccountAction)).toMatchObject({ profile: '10', cadence: '5' }));
  });
});

describe('Accounts: who a card’s transactions go to', () => {
  const pinned = { importProfileId: 10, importProfileName: 'Corner Bank Chequing' };

  it('names the person when the format does not say who used the card', () => {
    const dialog = edit({ ...pinned, ownerUserId: 1, cardholder: { column: false, linked: 0 } });
    expect(dialog.getByText('This format does not say who used the card, so new transactions go to Alex.')).toBeTruthy();
  });

  it('says Shared for an account that is nobody’s', () => {
    const dialog = edit({ ...pinned, cardholder: { column: false, linked: 0 } });
    expect(dialog.getByText(/new transactions go to Shared\./)).toBeTruthy();
  });

  it('counts the cards that have a person', () => {
    const dialog = edit({ ...pinned, cardholder: { column: true, linked: 2 } });
    expect(dialog.getByText('This format says who used the card. 2 cards have a person.')).toBeTruthy();
  });

  it('says nothing where there is no format to speak of', () => {
    expect(edit({ cardholder: { column: null, linked: 0 } }).queryByText(/who used the card/)).toBeNull();
  });
});

describe('Accounts: adding one', () => {
  it('explains the two types that need it, and sends the form', async () => {
    show(account());
    fireEvent.click(screen.getByRole('button', { name: 'Add account' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Add account' }));
    const type = dialog.getByLabelText('Type');
    fireEvent.change(type, { target: { value: 'savings' } });
    expect(dialog.getByText(/left out of what is left to spend/)).toBeTruthy();
    fireEvent.change(type, { target: { value: 'asset' } });
    expect(dialog.getByText(/takes no transactions/)).toBeTruthy();
    fireEvent.change(type, { target: { value: 'credit' } });
    fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'Visa' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Add account' }));
    await waitFor(() => expect(createAccountAction).toHaveBeenCalled());
    expect(sentTo(createAccountAction)).toEqual({ name: 'Visa', type: 'credit', institution: '', owner: '' });
  });
});
