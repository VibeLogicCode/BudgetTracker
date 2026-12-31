// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { household, type Household } from '../helpers/ledger';
import type { SessionUser } from '@/lib/auth/session';
import type { Viewer } from '@/lib/auth/viewer';
import { setNextTime } from '@/lib/categorize/next-time';
import * as loans from '@/lib/loans';
import { setLoanPart, setTransactionSplits } from '@/lib/splits';
import { addInstallment } from '@/lib/warranty/installments';
import { createWarrantyItem } from '@/lib/warranty/items';
import { createItemType } from '@/lib/warranty/types';

let currentUser: SessionUser;
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => currentUser }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
// Its functions can be spied on; every one is the real one until a test says otherwise.
vi.mock('@/lib/loans', async (original) => ({ ...(await original<typeof import('@/lib/loans')>()) }));

import { TransactionPanel } from '@/app/(app)/transactions/transaction-panel';

const AT = new Date('2026-03-10T14:00:00.000Z');
let h: Household;

const as = (viewer: Viewer, name: string) => {
  currentUser = { ...viewer, name, username: name.toLowerCase() };
};

beforeEach(() => {
  vi.useFakeTimers({ now: AT, toFake: ['Date'] });
  // Wide enough for the panel to sit beside the list.
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
  h = household();
  as(h.alex, 'Alex');
});
afterEach(() => {
  cleanup();
  h.t.cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const field = (name: string | RegExp) => screen.getByLabelText<HTMLSelectElement>(name);
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const pick = (name: string | RegExp, value: string | number) => fireEvent.change(field(name), { target: { value: String(value) } });
const pressed = (group: string | RegExp) =>
  within(screen.getByRole('group', { name: group }))
    .getAllByRole('button')
    .map((one) => [one.textContent, one.getAttribute('aria-pressed') === 'true']);

async function open(rowId: number, props: Partial<Parameters<typeof TransactionPanel>[0]> = {}) {
  const calls = { onClose: vi.fn(), onChanged: vi.fn(), onDeleted: vi.fn() };
  const view = render(<TransactionPanel rowId={rowId} {...calls} {...props} />);
  await screen.findByLabelText('Note');
  return { ...calls, ...view };
}

/** Waits for the save, checks it, takes it back with Undo and checks that too. */
async function savesAndUndoes(change: () => void, after: () => void, before: () => void) {
  before();
  change();
  await screen.findByText(/^Saved/);
  after();
  press('Undo');
  await screen.findByText('Undone.');
  before();
}

/** Each loan or bill it is on, as its line reads. */
const linked = () => [...(screen.getByRole('heading', { name: 'Part of' }).nextElementSibling?.children ?? [])].map((one) => one.textContent);
/** What the database has on loans, whatever the screen shows. */
const onLoans = () => h.t.sqlite.prepare('select item_id as loan, amount_cents as cents from loan_payments order by item_id').all();
const owing = (loan: number) => (h.t.sqlite.prepare('select current_balance_cents as cents from warranty_items where id = ?').get(loan) as { cents: number }).cents;
const PART_OF = 'Part of a bill or loan';
const howMuch = () => screen.queryByRole('group', { name: /^Is all / });
/** Puts a deposit that asks first on a loan, all of it. */
async function putAllOn(loan: number) {
  pick(PART_OF, `loan:${loan}`);
  press('All of it');
  await screen.findByText(/^Counts the whole/);
}

function addItem(kind: 'loan' | 'bill', name: string, currentBalanceCents: number | null = null, loanDirection: 'owed' | 'lent' = 'owed'): number {
  return createWarrantyItem({
    name,
    vendor: null,
    model: null,
    serial: null,
    purchaseDate: '2026-01-05',
    warrantyMonths: null,
    isLifetime: false,
    priceCents: null,
    transactionId: null,
    typeId: createItemType(`${name} type`, kind).id,
    notes: null,
    ownerUserId: h.alex.id,
    currentBalanceCents,
    loanDirection,
  });
}

describe('TransactionPanel', () => {
  it('opens from an id alone, shows its name first, takes focus and closes', async () => {
    const id = h.add('CORNER BISTRO', -5_250, { categoryId: h.category('Restaurants'), source: 'manual' });
    const onClose = vi.fn();
    render(<TransactionPanel rowId={id} title="CORNER BISTRO" onClose={onClose} />);
    const panel = screen.getByRole('complementary', { name: 'CORNER BISTRO' });
    expect(document.activeElement).toBe(panel);
    expect(panel.textContent).toContain('Loading…');
    await screen.findByText('−$52.50');
    for (const words of ['Mar 9, Chequing', 'From the bank: CORNER BISTRO', 'Filed by hand', 'Changes save right away']) {
      expect(screen.getByText((_, node) => node?.textContent === words || node?.textContent?.startsWith(`${words}`) === true, { selector: 'p, span' })).toBeTruthy();
    }
    press('Close');
    expect(onClose).toHaveBeenCalled();
  });

  it('says so when the transaction is gone, and can try again', async () => {
    render(<TransactionPanel rowId={404} onClose={() => {}} />);
    expect((await screen.findByRole('alert')).textContent).toContain('That transaction no longer exists.');
    expect(button('Try again')).toBeTruthy();
  });

  it('category, person, kind and note each save when changed, with Undo', async () => {
    const { add, category, sam, row } = h;
    const [groceries, gifts] = [category('Groceries'), category('Gifts')];
    const id = add('CORNER BISTRO', -900, { categoryId: groceries, source: 'manual' });
    const { onChanged } = await open(id);
    await savesAndUndoes(
      () => pick('Category', gifts),
      () => expect(row(id).categoryId).toBe(gifts),
      () => expect([row(id).categoryId, field('Category').value]).toEqual([groceries, String(groceries)]),
    );
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(onChanged.mock.calls[0]?.[0]).toMatchObject({ changeIds: [expect.any(Number)], at: '2026-03-10T14:00:00.000Z', row: { id, categoryId: gifts } });
    await savesAndUndoes(
      () => pick('Person', sam.id),
      () => expect(row(id).person).toBe(sam.id),
      () => expect([row(id).person, field('Person').value]).toEqual([null, '']),
    );
    await savesAndUndoes(
      () => press('Transfer'),
      () => {
        expect(row(id).isTransfer).toBe(1);
        expect(screen.getByText('Moved between our accounts, so it is not counted as spending.')).toBeTruthy();
        expect(screen.queryByLabelText('Category')).toBeNull();
      },
      () => expect(row(id).isTransfer).toBe(0),
    );
    await savesAndUndoes(
      () => {
        fireEvent.change(field('Note'), { target: { value: 'birthday' } });
        expect(row(id).notes).toBeNull();
        fireEvent.blur(field('Note'));
      },
      () => expect(row(id).notes).toBe('birthday'),
      () => expect([row(id).notes, field('Note').value]).toEqual([null, '']),
    );
  });

  it('keeps a note that was still being typed when the panel closed', async () => {
    const id = h.add('CORNER BISTRO');
    const { unmount, onChanged } = await open(id);
    fireEvent.change(field('Note'), { target: { value: 'for Riley' } });
    unmount();
    await waitFor(() => expect(h.row(id).notes).toBe('for Riley'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('a waiting one asks for a category and offers its suggestion', async () => {
    const id = h.add('CORNER BISTRO', -900, { categoryId: h.category('Restaurants'), source: 'bayes' });
    await open(id);
    expect(field('Category').selectedOptions[0]?.textContent).toBe('Needs a category');
    expect(screen.getByText(/^Suggested: Restaurants/)).toBeTruthy();
    expect(screen.getByText('Not decided yet. Picking a category decides it.')).toBeTruthy();
    press('Use it');
    await screen.findByText('Saved');
    expect(h.row(id)).toMatchObject({ categoryId: h.category('Restaurants'), source: 'manual' });
    expect(pressed(/^Next time/)).toEqual([['File as Restaurants', true], ['Ask me', false]]);
  });

  it('Next time is two answers, one tap each', async () => {
    const { add, category, alex, memories } = h;
    const groceries = category('Groceries');
    setNextTime({ viewer: alex, normalizedMerchant: 'CORNER BISTRO', nextTime: { mode: 'file', categoryId: groceries }, at: AT });
    await open(add('CORNER BISTRO', -900, { categoryId: groceries, source: 'rule' }));
    expect(pressed('Next time, for CORNER BISTRO')).toEqual([['File as Groceries', true], ['Ask me', false]]);
    await savesAndUndoes(
      () => press('Ask me'),
      () => expect(memories()).toMatchObject([{ kind: 'always_ask' }]),
      () => expect(memories()).toMatchObject([{ kind: 'category', categoryId: groceries }]),
    );
    expect(pressed(/^Next time/)).toEqual([['File as Groceries', true], ['Ask me', false]]);
  });

  it('a store the app switched says so, and Keep filing as takes it back', async () => {
    const { add, category, alex, memories } = h;
    const [groceries, restaurants] = [category('Groceries'), category('Restaurants')];
    setNextTime({ viewer: alex, normalizedMerchant: 'CORNER BISTRO', nextTime: { mode: 'file', categoryId: groceries }, at: AT });
    const [a, b] = [1, 2].map(() => add('CORNER BISTRO', -900, { categoryId: groceries, source: 'rule' })) as [number, number];
    const { rerender } = await open(a);
    pick('Category', restaurants);
    await screen.findByText('Saved');
    rerender(<TransactionPanel rowId={b} onClose={() => {}} />);
    await waitFor(() => expect(field('Category').value).toBe(String(groceries)));
    pick('Category', restaurants);
    await screen.findByText(/^You filed CORNER BISTRO under more than one category, so it asks from now on/);
    press('Keep filing as Groceries');
    await waitFor(() => expect(screen.queryByText(/asks from now on/)).toBeNull());
    expect(memories()).toMatchObject([{ kind: 'category', categoryId: groceries }]);
  });

  it('More options: only about this amount, and the person, after saying what that changes', async () => {
    const { add, category, sam, row, rules } = h;
    const groceries = category('Groceries');
    const [id, near, far] = [add('CORNER BISTRO', -5_000, { categoryId: groceries, source: 'manual' }), add('CORNER BISTRO', -5_100), add('CORNER BISTRO', -90_000)];
    await open(id);
    const more = screen.getByText('More options').closest('details') as HTMLDetailsElement;
    more.open = true;
    fireEvent(more, new Event('toggle'));
    expect(button('Remember this').disabled).toBe(true);
    fireEvent.click(field(/^Only when the amount is about this much/));
    pick('Also set the person to', sam.id);
    await screen.findByText(/^Files as Groceries. 3 transactions from this store, 2 of them about this much. 1 would change category; 2 would change person/);
    await savesAndUndoes(
      () => press('Remember this'),
      () => {
        expect([id, near].map((one) => row(one))).toMatchObject([1, 2].map(() => ({ categoryId: groceries, person: sam.id })));
        expect(row(far)).toMatchObject({ categoryId: null, person: null });
        expect(rules()).toHaveLength(2);
      },
      () => expect([rules(), row(near).categoryId, row(id).person]).toEqual([[], null, null]),
    );
  });

  it('asks whether its store is a bill, between Next time and Person, with Undo', async () => {
    const id = h.add('STREAMBOX', -1_899);
    const before = h.row(id);
    await open(id);
    const names = screen.getAllByText(/^(Next time, for|Is) STREAMBOX|^(Person|Kind)$/).map((one) => one.textContent);
    expect(names).toEqual(['Next time, for STREAMBOX', 'Is STREAMBOX a bill?', 'Person', 'Kind']);
    const hint = 'Not decided yet. The same charge every month counts by itself.';
    const answers = (yes: boolean, not: boolean) => [
      ['Yes, it comes back', yes],
      ['Not a bill', not],
    ];
    const undecided = () => {
      expect(pressed('Is STREAMBOX a bill?')).toEqual(answers(false, false));
      expect(screen.getByText(hint)).toBeTruthy();
    };
    undecided();
    press('Yes, it comes back');
    await screen.findByText('Saved. STREAMBOX is now under Bills.');
    expect(pressed('Is STREAMBOX a bill?')).toEqual(answers(true, false));
    expect(screen.queryByText(hint)).toBeNull();
    press('Undo');
    await screen.findByText('Undone.');
    undecided();
    press('Not a bill');
    await screen.findByText('Saved. STREAMBOX is not counted as a bill.');
    expect(pressed('Is STREAMBOX a bill?')).toEqual(answers(false, true));
    expect(h.row(id)).toEqual(before);
  });

  it('does not ask it of a transfer or of money that came in', async () => {
    const { rerender } = await open(h.add('STREAMBOX', -1_899, { isTransfer: true }));
    expect(screen.queryByText(/a bill\?$/)).toBeNull();
    rerender(<TransactionPanel rowId={h.add('PAYROLL', 90_000)} onClose={() => {}} />);
    await screen.findByRole('group', { name: 'Next time, for PAYROLL' });
    expect(screen.queryByText(/a bill\?$/)).toBeNull();
  });

  it('stops offering an Undo the list has used itself', async () => {
    const id = h.add('CORNER BISTRO');
    const { onChanged, rerender } = await open(id);
    pick('Category', h.category('Gifts'));
    await screen.findByText('Saved');
    const changeId = onChanged.mock.calls[0]?.[0].changeIds[0] as number;
    rerender(<TransactionPanel rowId={id} onClose={() => {}} undone={new Set([changeId + 1])} />);
    expect(button('Undo')).toBeTruthy();
    rerender(<TransactionPanel rowId={id} onClose={() => {}} undone={new Set([changeId])} />);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(screen.getByText('Changes save right away')).toBeTruthy();
  });

  it('says what came of a save, also when the list has it read again meanwhile', async () => {
    const id = h.add('CORNER BISTRO');
    const { rerender } = await open(id, { version: 0 });
    pick('Category', h.category('Gifts'));
    rerender(<TransactionPanel rowId={id} onClose={() => {}} version={1} />);
    await waitFor(() => expect(h.row(id).categoryId).toBe(h.category('Gifts')));
    await screen.findByText('Saved');
    expect(screen.queryByText('Saving…')).toBeNull();
    expect(button('Undo')).toBeTruthy();
    expect(field('Category').value).toBe(String(h.category('Gifts')));
  });

  it('part of a bill, then unlinked; a loan; or a new loan', async () => {
    const hydro = addItem('bill', 'Hydro');
    const due = addInstallment({ itemId: hydro, dueDate: '2026-03-12', amountCents: 9_000 });
    const car = addItem('loan', 'Car loan', 500_000);
    const id = h.add('CITY HYDRO', -9_000);
    await open(id);
    const part = 'Part of a bill or loan';
    expect(within(field(part)).getAllByRole('option').map((one) => one.textContent)).toEqual(['None', 'Hydro, due Mar 12', 'Car loan', 'New bill, loan or warranty…']);
    pick(part, `bill:${hydro}:${due}`);
    await screen.findByRole('button', { name: 'Unlink from Hydro' });
    // What pays a bill pays no loan as well.
    expect(screen.queryByLabelText('Move to another loan')).toBeNull();
    press('Unlink from Hydro');
    await waitFor(() => expect(field(part).value).toBe(''));
    await screen.findByText('Saved');
    pick(part, `loan:${car}`);
    await screen.findByText('Saved. $90.00 came off what you owe.');
    press('Undo');
    await screen.findByText('Undone. It is back in Review.');
    pick(part, 'new');
    for (const kind of ['Bill', 'Warranty']) {
      expect(screen.getByRole('link', { name: kind }).getAttribute('href')).toBe(`/bills/new?kind=${kind.toLowerCase()}&transactionId=${id}`);
    }
    press('Loan');
    // Money that went out was more likely lent than spent on something still owed for.
    expect(pressed('Who owes')).toEqual([['They owe us', true], ['We owe', false]]);
    fireEvent.change(field('Name of the loan'), { target: { value: 'Lent to Riley' } });
    press('Start this loan');
    await screen.findByText('Saved. Lent to Riley is now under Loans. $90.00 was added to what they owe.');
    expect(button('Unlink from Lent to Riley')).toBeTruthy();
    const made = onLoans() as { loan: number }[];
    expect(screen.getByRole('link', { name: 'Open the loan' }).getAttribute('href')).toBe(`/bills/${made[0]?.loan}`);
    press('Undo');
    await screen.findByText('Undone. It is back in Review.');
    expect(screen.queryByRole('link', { name: 'Open the loan' })).toBeNull();
    expect(within(field(part)).getAllByRole('option').map((one) => one.textContent)).toContain('Lent to Riley');
  });

  it('something bought and still owed for starts a loan too', async () => {
    await open(h.add('MAPLE SOFAS', -90_000));
    pick(PART_OF, 'new');
    press('Loan');
    press('We owe');
    expect(pressed('Who owes')).toEqual([['They owe us', false], ['We owe', true]]);
    fireEvent.change(field('Name of the loan'), { target: { value: 'Sofa' } });
    press('Start this loan');
    await screen.findByText(/^Saved\. Sofa is now under Loans\./);
    expect(h.t.sqlite.prepare('select loan_direction as direction, current_balance_cents as cents from warranty_items').all()).toEqual([{ direction: 'owed', cents: 90_000 }]);
  });

  it('is on one loan: picking another one moves it there, says so, and Undo moves it back', async () => {
    const [car, home] = [addItem('loan', 'Car loan', 500_000), addItem('loan', 'Home loan', 900_000)];
    await open(h.add('MAPLE AUTO FIN', -9_000));
    pick(PART_OF, `loan:${car}`);
    await screen.findByRole('button', { name: 'Unlink from Car loan' });
    expect(within(field('Move to another loan')).getAllByRole('option').map((one) => one.textContent)).toEqual(['Pick a loan', 'Home loan']);
    pick('Move to another loan', `loan:${home}`);
    await screen.findByText('Saved. It is now on Home loan instead of Car loan. $90.00 came off what you owe.');
    expect(linked()).toEqual(['Home loanUnlinkCounts the whole $90.00.Only part…']);
    expect([onLoans(), owing(car), owing(home)]).toEqual([[{ loan: home, cents: 9_000 }], 500_000, 891_000]);
    press('Undo');
    await screen.findByText('Undone.');
    expect(linked()).toEqual(['Car loanUnlinkCounts the whole $90.00.Only part…']);
    expect([onLoans(), owing(car), owing(home)]).toEqual([[{ loan: car, cents: 9_000 }], 491_000, 900_000]);
  });

  it('says why when it is on a loan that is not theirs to change', async () => {
    const [car, home] = [addItem('loan', 'Car loan', 500_000), addItem('loan', 'Home loan', 900_000)];
    await open(h.add('MAPLE AUTO FIN', -9_000));
    pick(PART_OF, `loan:${car}`);
    await screen.findByRole('button', { name: 'Unlink from Car loan' });
    const refused = vi.spyOn(loans, 'assignTransactionToLoan').mockImplementation(() => {
      throw new Error(loans.ON_ANOTHER_LOAN_ERROR);
    });
    onTestFinished(() => refused.mockRestore());
    pick('Move to another loan', `loan:${home}`);
    expect((await screen.findByRole('alert')).textContent).toBe(loans.ON_ANOTHER_LOAN_ERROR);
    expect(onLoans()).toEqual([{ loan: car, cents: 9_000 }]);
    expect(linked()[0]).toContain('Car loan');
  });

  describe('asks before it puts too much on a loan', () => {
    it('money that came in can be pay with something paid back in it: all of it, once that is said', async () => {
      const work = addItem('loan', 'Work expenses', 12_000, 'lent');
      await open(h.add('ACME TOOLS INC', 222_000));
      pick(PART_OF, `loan:${work}`);
      expect(pressed('Is all $2,220.00 for Work expenses?')).toEqual([['All of it', false], ['Only part…', false]]);
      expect(screen.getByText('They owe $120.00. Not saved until you answer.')).toBeTruthy();
      expect(field(PART_OF).value).toBe(`loan:${work}`);
      expect(onLoans()).toEqual([]);
      button('All of it').focus();
      press('All of it');
      await screen.findByText('Saved. $120.00 of the $2,220.00 came off, because that was all that was owed. The loan is paid off.');
      expect(onLoans()).toEqual([{ loan: work, cents: 222_000 }]);
      expect(howMuch()).toBeNull();
      // The buttons are gone, and the keyboard goes on at what took their place.
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Part of' })));
      press('Undo');
      await screen.findByText('Undone. It is back in Review.');
      expect([howMuch(), field(PART_OF).value]).toEqual([null, '']);
    });

    it('or only part of it, with what is owed filled in', async () => {
      const work = addItem('loan', 'Work expenses', 12_000, 'lent');
      await open(h.add('ACME TOOLS INC', 222_000));
      pick(PART_OF, `loan:${work}`);
      press('Only part…');
      expect(pressed(/^Is all /)).toEqual([['All of it', false], ['Only part…', true]]);
      expect(field('How much of it').value).toBe('120.00');
      expect(document.activeElement).toBe(field('How much of it'));
      press('Save');
      await screen.findByText('For the other $2,100.00.');
      expect(screen.getByText('Saved. $120.00 came off, and the loan is paid off.')).toBeTruthy();
      expect(linked()).toEqual(['Work expenses, $120.00 of $2,220.00Change…Unlink']);
      expect([howMuch(), onLoans()]).toEqual([null, [{ loan: work, cents: 12_000 }]]);
    });

    it('with less than is owed it fills in nothing', async () => {
      const work = addItem('loan', 'Work expenses', 500_000, 'lent');
      await open(h.add('ACME TOOLS INC', 222_000));
      pick(PART_OF, `loan:${work}`);
      expect(screen.getByText('Not saved until you answer.')).toBeTruthy();
      press('Only part…');
      expect(field('How much of it').value).toBe('');
    });

    it('a payment larger than what we owe', async () => {
      const car = addItem('loan', 'Car loan', 40_000);
      await open(h.add('MAPLE AUTO FIN', -50_000));
      pick(PART_OF, `loan:${car}`);
      expect(howMuch()).toBeTruthy();
      expect(screen.getByText('You owe $400.00. Not saved until you answer.')).toBeTruthy();
      expect(onLoans()).toEqual([]);
    });

    it('is left again with None, Cancel or another loan, and nothing was saved', async () => {
      const [work, trip] = [addItem('loan', 'Work expenses', 12_000, 'lent'), addItem('loan', 'Trip money', 30_000, 'lent')];
      await open(h.add('ACME TOOLS INC', 222_000));
      pick(PART_OF, `loan:${work}`);
      pick(PART_OF, '');
      expect([howMuch(), field(PART_OF).value]).toEqual([null, '']);
      pick(PART_OF, `loan:${work}`);
      press('Only part…');
      pick(PART_OF, `loan:${trip}`);
      expect(pressed('Is all $2,220.00 for Trip money?')).toEqual([['All of it', false], ['Only part…', false]]);
      expect(screen.queryByLabelText('How much of it')).toBeNull();
      press('Only part…');
      expect(field('How much of it').value).toBe('300.00');
      press('Cancel');
      await waitFor(() => expect(document.activeElement).toBe(field(PART_OF)));
      expect([howMuch(), field(PART_OF).value, onLoans()]).toEqual([null, '', []]);
    });

    it.each([
      ['a deposit of exactly what they owe', 222_000, 'lent', 222_000, 'Saved. $2,220.00 came off, and the loan is paid off.'],
      ['a payment of exactly what we owe', -50_000, 'owed', 50_000, 'Saved. $500.00 came off, and the loan is paid off.'],
      ['a payment of less than we owe', -50_000, 'owed', 80_000, 'Saved. $500.00 came off what you owe.'],
      ['money lent, however little they owe', -50_000, 'lent', 100, 'Saved. $500.00 was added to what they owe.'],
      ['money borrowed', 222_000, 'owed', 100, 'Saved. $2,220.00 was added to what you owe.'],
    ] as const)('does not ask about %s', async (_what, amountCents, direction, balance, said) => {
      const loan = addItem('loan', 'Loan to Riley', balance, direction);
      await open(h.add('E-TRANSFER RILEY', amountCents));
      pick(PART_OF, `loan:${loan}`);
      expect(howMuch()).toBeNull();
      await screen.findByText(said);
    });

    it('nor about a transfer, which has no parts', async () => {
      const loan = addItem('loan', 'Loan to Riley', 12_000, 'lent');
      await open(h.add('E-TRANSFER RILEY', 222_000, { isTransfer: true }));
      pick(PART_OF, `loan:${loan}`);
      expect(howMuch()).toBeNull();
      await screen.findByText(/^Saved\. \$120\.00 of the \$2,220\.00 came off/);
    });

    it('also when it moves to another loan, which can take only part of it', async () => {
      const [work, trip] = [addItem('loan', 'Work expenses', 300_000, 'lent'), addItem('loan', 'Trip money', 12_000, 'lent')];
      await open(h.add('ACME TOOLS INC', 222_000));
      await putAllOn(work);
      pick('Move to another loan', `loan:${trip}`);
      expect(screen.getByText('They owe $120.00. Not saved until you answer.')).toBeTruthy();
      // Until then it stays where it is.
      expect(onLoans()).toEqual([{ loan: work, cents: 222_000 }]);
      press('Only part…');
      press('Save');
      await screen.findByText('Saved. It is now on Trip money instead of Work expenses. $120.00 came off, and the loan is paid off.');
      expect([onLoans(), owing(work), owing(trip)]).toEqual([[{ loan: trip, cents: 12_000 }], 300_000, 0]);
      expect(linked()).toEqual(['Trip money, $120.00 of $2,220.00Change…Unlink']);
      press('Undo');
      await screen.findByText('Undone.');
      expect([onLoans(), owing(work), owing(trip)]).toEqual([[{ loan: work, cents: 222_000 }], 78_000, 12_000]);
    });
  });

  it('says so when the money is in a balance already, for all of it and for part of it', async () => {
    const work = addItem('loan', 'Work expenses', 50_000, 'lent');
    const inside = 'Saved. It is already in the balance of Jan 5, so what is owed stays the same.';
    const id = h.add('ACME TOOLS INC', 20_000, { date: '2026-01-03' });
    await open(id);
    pick(PART_OF, `loan:${work}`);
    press('All of it');
    await screen.findByText(inside);
    press('Only part…');
    fireEvent.change(field('How much of it'), { target: { value: '120' } });
    press('Save');
    await screen.findByText('For the other $80.00.');
    expect(screen.getByText(inside)).toBeTruthy();
    expect(owing(work)).toBe(50_000);
  });

  it('says what counts of a split purchase on a loan: all of it, and its dialog is the way to put one part there', async () => {
    const { add, category, alex } = h;
    const car = addItem('loan', 'Car loan', 900_000);
    const split = add('MAPLE AUTO FIN', -50_000);
    const parts = [20_000, 30_000].map((cents) => ({ categoryId: category('Gifts'), amountCents: -cents }));
    setTransactionSplits({ txnId: split, parts, userId: alex.id });
    await open(split);
    pick('Part of a bill or loan', `loan:${car}`);
    await screen.findByText('Counts the whole $500.00.');
    expect(screen.queryByRole('button', { name: 'Only part…' })).toBeNull();

    press('Change the split…');
    pick('Category or loan for part 1', `loan:${car}`);
    // It was spent on something too, and says so before it can be saved.
    expect(screen.getByText('Pick a category too. Paying back a loan is spending.')).toBeTruthy();
    expect(button('Save split').disabled).toBe(true);
    pick('What part 1 was spent on', category('Gas'));
    press('Save split');
    await screen.findByText('Saved');
    expect(screen.getByRole('heading', { name: 'Split into parts' }).nextElementSibling?.textContent).toBe('Car loan, Gas−$200.00Gifts−$300.00');
    expect(linked()).toEqual(['Car loan, $200.00 of $500.00Unlink']);
  });

  it('only part of it on a loan: one field, and it still reads as one purchase', async () => {
    const work = addItem('loan', 'Work expenses', 12_000, 'lent');
    const id = h.add('ACME TOOLS INC', 222_000);
    await open(id);
    await putAllOn(work);
    expect(linked()).toEqual(['Work expensesUnlinkCounts the whole $2,220.00.Only part…']);

    // Newer browsers answer this with a promise, which once took the whole page down.
    const scrolled = vi.fn(() => Promise.resolve());
    Element.prototype.scrollIntoView = scrolled as unknown as Element['scrollIntoView'];
    onTestFinished(() => void Reflect.deleteProperty(Element.prototype, 'scrollIntoView'));
    press('Only part…');
    expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' });
    // What was owing, and the keyboard is in it.
    expect(field('How much of it').value).toBe('120.00');
    expect(document.activeElement).toBe(field('How much of it'));
    for (const [typed, problem] of [['0', 'Enter an amount above zero.'], ['', 'Enter an amount above zero.'], ['2,220.01', 'The whole transaction is $2,220.00. Enter that or less.']] as const) {
      fireEvent.change(field('How much of it'), { target: { value: typed } });
      press('Save');
      expect((await screen.findByRole('alert')).textContent).toBe(problem);
      expect(linked()[0]).toContain('Counts the whole $2,220.00.');
    }
    fireEvent.change(field('How much of it'), { target: { value: '120' } });
    press('Save');
    await screen.findByText('For the other $2,100.00.');
    expect(linked()).toEqual(['Work expenses, $120.00 of $2,220.00Change…Unlink']);
    expect(screen.queryByLabelText('How much of it')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Split into parts' })).toBeNull();
    expect(screen.queryByLabelText('Move to another loan')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Kind' })).toBeNull();
    // The rest still wants its category.
    expect(field('Category').options[0]?.text).toBe('Needs a category');
    expect(screen.getByText('Waiting in Review')).toBeTruthy();
    pick('Category', h.category('Salary'));
    await screen.findByText('Filed by hand');
    expect(screen.getByText('For the other $2,100.00.')).toBeTruthy();

    // Another amount, and all of it is a link of the whole again.
    press('Change how much is on Work expenses');
    expect(field('How much of it').value).toBe('120.00');
    fireEvent.change(field('How much of it'), { target: { value: '150.00' } });
    press('Save');
    await screen.findByText('For the other $2,070.00.');
    press('Undo');
    await screen.findByText('For the other $2,100.00.');
    press('Change how much is on Work expenses');
    fireEvent.change(field('How much of it'), { target: { value: '2220' } });
    press('Save');
    await screen.findByText('Counts the whole $2,220.00.');
    // The button that was pressed is gone, and the one in its place has the keyboard.
    await waitFor(() => expect(document.activeElement).toBe(button('Only part…')));
    press('Undo');
    await screen.findByText('For the other $2,100.00.');

    press('Unlink from Work expenses');
    await waitFor(() => expect(field('Part of a bill or loan').value).toBe(''));
    expect(screen.queryByText(/^For the other/)).toBeNull();
    expect(field('Category').value).toBe(String(h.category('Salary')));
  });

  it('brings a question or a form that opens under the list into view, buttons and all', async () => {
    const work = addItem('loan', 'Work expenses', 12_000, 'lent');
    await open(h.add('ACME TOOLS INC', 222_000));
    const shown: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      shown.push(this.textContent ?? '');
    };
    onTestFinished(() => void Reflect.deleteProperty(Element.prototype, 'scrollIntoView'));
    pick(PART_OF, `loan:${work}`);
    expect(shown.at(-1)).toContain('Not saved until you answer.');
    pick(PART_OF, 'new');
    expect(shown.at(-1)).toContain('Start this loan');
  });

  it('the name of the loan it is on opens that loan', async () => {
    const work = addItem('loan', 'Work expenses', 500_000, 'lent');
    await open(h.add('ACME TOOLS INC', 222_000));
    await putAllOn(work);
    expect(screen.getByRole('link', { name: 'Work expenses' }).getAttribute('href')).toBe(`/bills/${work}`);
  });

  it('Cancel and Escape leave the amount as it was, and the keyboard goes back to the button', async () => {
    const work = addItem('loan', 'Work expenses', 500_000, 'lent');
    await open(h.add('ACME TOOLS INC', 222_000));
    await putAllOn(work);
    for (const leave of [() => press('Cancel'), () => fireEvent.keyDown(field('How much of it'), { key: 'Escape' })]) {
      press('Only part…');
      // More is owing than came in, so there is nothing to offer.
      expect(field('How much of it').value).toBe('');
      leave();
      await waitFor(() => expect(document.activeElement).toBe(button('Only part…')));
      expect(screen.queryByLabelText('How much of it')).toBeNull();
    }
  });

  it('keeps what was typed when paying back needs a category first, and shows what it was spent on after', async () => {
    const car = addItem('loan', 'Car loan', 40_000);
    await open(h.add('MAPLE AUTO FIN', -50_000));
    pick(PART_OF, `loan:${car}`);
    press('Only part…');
    press('Save');
    await screen.findByText('Pick a category too. Paying back a loan is spending.');
    expect(field('How much of it').value).toBe('400.00');
    pick('Category', h.category('Gas'));
    await screen.findByText('Saved');
    press('Save');
    await screen.findByText('For the other $100.00.');
    pick('Category', h.category('Groceries'));
    await screen.findByText('Filed as Gas');
    expect(linked()).toEqual(['Car loan, $400.00 of $500.00Filed as GasChange…Unlink']);
  });

  it('Split… opens on the part and the rest', async () => {
    const work = addItem('loan', 'Work expenses', 50_000, 'lent');
    const id = h.add('ACME TOOLS INC', 222_000);
    setLoanPart({ txnId: id, itemId: work, amountCents: 12_000, viewer: h.alex, at: AT });
    await open(id);
    press('Split…');
    const chosen = (part: number) => [field(`Category or loan for part ${part}`).selectedOptions[0]?.text, field(`Amount for part ${part}`).value];
    expect([chosen(1), chosen(2)]).toEqual([['Work expenses', '120.00'], ['Pick a category', '2100.00']]);
    expect(within(field('Category or loan for part 2')).getByRole('group', { name: 'Loans' }).textContent).toBe('Work expenses');
    press('Cancel');
    pick('Category', h.category('Salary'));
    await screen.findByText('Filed by hand');
    button('Split…').focus();
    press('Split…');
    expect([chosen(1), chosen(2)]).toEqual([['Work expenses', '120.00'], ['Salary', '2100.00']]);
    press('Save split');
    await screen.findByText('Split into 2 parts');
    expect(document.activeElement).toBe(button('Change the split…'));
  });

  it('a self-only member reads that some of it is on a loan, not which', async () => {
    const work = addItem('loan', 'Work expenses', 50_000, 'lent');
    const id = h.add('ACME TOOLS INC', 222_000, { person: h.riley.id });
    setLoanPart({ txnId: id, itemId: work, amountCents: 12_000, viewer: h.alex, at: AT });
    as(h.riley, 'Riley');
    await open(id);
    expect(screen.getByText('For the other $2,100.00, after $120.00 on a loan.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('Work expenses');
    pick('Category', h.category('Salary'));
    await screen.findByText('Saved');
    expect(h.row(id)).toMatchObject({ categoryId: h.category('Salary') });
  });

  it('money that came in can only start a loan', async () => {
    await open(h.add('BANK OF MAPLE', 500_000));
    expect(within(field('Part of a bill or loan')).getAllByRole('option').map((one) => one.textContent)).toEqual(['None', 'New loan…']);
    pick('Part of a bill or loan', 'new');
    expect(field('Name of the loan')).toBeTruthy();
    // They cannot owe us for money that came in.
    expect(pressed('Who owes')).toEqual([['We owe', true]]);
    expect(screen.queryByRole('link', { name: 'Bill' })).toBeNull();
  });

  it('a new name, for this one or for everything from the store', async () => {
    const id = h.add('CORNER BISTRO');
    await open(id);
    press('Edit name');
    expect(document.activeElement).toBe(field('Name'));
    fireEvent.change(field('Name'), { target: { value: 'The Bistro' } });
    fireEvent.click(field(/^For everything from CORNER BISTRO/));
    press('Save name');
    await screen.findByRole('heading', { name: 'The Bistro' });
    expect(h.rules()).toMatchObject([{ rule_kind: 'rename', rename_to: 'The Bistro' }]);
  });

  it('More holds Show all from the store and Delete…, and nothing else', async () => {
    await open(h.add('CORNER BISTRO', -900, { categoryId: h.category('Gifts'), source: 'manual' }));
    press('More for CORNER BISTRO');
    expect(screen.getAllByRole('menuitem').map((one) => one.textContent)).toEqual(['Show all from CORNER BISTRO', 'Delete…']);
    expect(screen.getByRole('menuitem', { name: /^Show all/ }).getAttribute('href')).toBe('/transactions?store=CORNER+BISTRO');
  });

  it('Split… sits on the Category line, and the parts take its place', async () => {
    const id = h.add('CORNER BISTRO', -900, { categoryId: h.category('Gifts'), source: 'manual' });
    const { rerender } = await open(id);
    expect(button('Split…').parentElement?.textContent).toBe('CategorySplit…');
    button('Split…').focus();
    press('Split…');
    pick('Category for part 1', h.category('Groceries'));
    pick('Category for part 2', h.category('Gifts'));
    fireEvent.change(field('Amount for part 1'), { target: { value: '5' } });
    fireEvent.change(field('Amount for part 2'), { target: { value: '4' } });
    press('Save split');
    await screen.findByText('Saved');
    expect(screen.getByRole('heading', { name: 'Split into parts' })).toBeTruthy();
    expect(screen.queryByLabelText('Category')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Split…' })).toBeNull();
    // The button it was opened with is gone; the keyboard goes on at the one in its place.
    expect(document.activeElement).toBe(button('Change the split…'));
    press('Undo');
    await waitFor(() => expect(field('Category').value).toBe(String(h.category('Gifts'))));

    for (const none of [h.add('CORNER BISTRO', 0), h.add('CORNER BISTRO', -900, { isTransfer: true })]) {
      rerender(<TransactionPanel rowId={none} onClose={() => {}} />);
      await screen.findByLabelText('Note');
      expect(screen.queryByRole('button', { name: 'Split…' })).toBeNull();
    }
  });

  it('Delete says what goes with it, and is the one thing that asks first', async () => {
    const id = h.add('CORNER BISTRO', -900);
    const { onClose, onDeleted } = await open(id);
    press('More for CORNER BISTRO');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete this transaction?' });
    expect(dialog.textContent).toContain('CORNER BISTRO, −$9.00, Mar 9, Chequing.');
    expect(dialog.textContent).toContain('This can’t be undone.');
    expect(h.rows()).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith('CORNER BISTRO'));
    expect(onClose).toHaveBeenCalled();
    expect(h.rows()).toEqual([]);
  });

  it('puts the old answer back and says why when a save is refused', async () => {
    const id = h.add('CORNER BISTRO', -900, { categoryId: h.category('Groceries'), source: 'manual' });
    await open(id);
    h.t.sqlite.prepare('delete from transactions').run();
    pick('Category', h.category('Gifts'));
    expect((await screen.findByRole('alert')).textContent).toBe('That transaction no longer exists.');
    expect(field('Category').value).toBe(String(h.category('Groceries')));
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('a self-only member finds a category and a note, and nothing else', async () => {
    const { add, riley, category, row } = h;
    const id = add('SNACK SHACK', -900, { person: riley.id, categoryId: category('Groceries'), source: 'manual' });
    as(riley, 'Riley');
    await open(id);
    expect([...document.querySelectorAll('select, textarea, input')].map((one) => (one as HTMLSelectElement).labels?.[0]?.textContent)).toEqual(['Category', 'Note']);
    expect(screen.getAllByRole('button').map((one) => one.textContent)).toEqual(['Close']);
    pick('Category', category('Gifts'));
    await screen.findByText('Saved');
    expect(row(id).categoryId).toBe(category('Gifts'));
    press('Undo');
    await screen.findByText('Undone.');
    expect(row(id).categoryId).toBe(category('Groceries'));
  });
});
