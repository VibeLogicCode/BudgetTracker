// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { household, type Household } from '../helpers/ledger';
import type { SessionUser } from '@/lib/auth/session';
import type { Viewer } from '@/lib/auth/viewer';
import { setNextTime } from '@/lib/categorize/next-time';
import { setTransactionSplits } from '@/lib/splits';
import { addInstallment } from '@/lib/warranty/installments';
import { createWarrantyItem } from '@/lib/warranty/items';
import { createItemType } from '@/lib/warranty/types';

let currentUser: SessionUser;
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => currentUser }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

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

function addItem(kind: 'loan' | 'bill', name: string, currentBalanceCents: number | null = null): number {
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
    expect(screen.queryByLabelText('Also part of')).toBeNull();
    press('Unlink from Hydro');
    await waitFor(() => expect(field(part).value).toBe(''));
    await screen.findByText('Saved');
    pick(part, `loan:${car}`);
    await screen.findByText('Saved. $90.00 came off the balance.');
    press('Undo');
    await screen.findByText('Undone. It is back in Review.');
    pick(part, 'new');
    for (const kind of ['Bill', 'Warranty']) {
      expect(screen.getByRole('link', { name: kind }).getAttribute('href')).toBe(`/bills/new?kind=${kind.toLowerCase()}&transactionId=${id}`);
    }
    press('Loan');
    fireEvent.change(field('Name of the loan'), { target: { value: 'Lent to Riley' } });
    press('Start this loan');
    await screen.findByText('Saved. Lent to Riley is now under Loans.');
    expect(button('Unlink from Lent to Riley')).toBeTruthy();
    press('Undo');
    await screen.findByText('Undone. It is back in Review.');
    expect(within(field(part)).getAllByRole('option').map((one) => one.textContent)).toContain('Lent to Riley');
  });

  it('one loan, and also part of another', async () => {
    const [car, home] = [addItem('loan', 'Car loan', 500_000), addItem('loan', 'Home loan', 900_000)];
    await open(h.add('MAPLE AUTO FIN', -9_000));
    pick('Part of a bill or loan', `loan:${car}`);
    await screen.findByRole('button', { name: 'Unlink from Car loan' });
    expect(within(field('Also part of')).getAllByRole('option').map((one) => one.textContent)).toEqual(['None', 'Home loan']);
    pick('Also part of', `loan:${home}`);
    await screen.findByRole('button', { name: 'Unlink from Home loan' });
    expect(button('Unlink from Car loan')).toBeTruthy();
    // No loan is left to add.
    expect(screen.queryByLabelText('Also part of')).toBeNull();
  });

  it('says a loan counts the whole of a split purchase', async () => {
    const { add, category, alex } = h;
    const car = addItem('loan', 'Car loan', 900_000);
    const [whole, split] = [add('MAPLE AUTO FIN', -50_000), add('MAPLE AUTO FIN', -50_000)];
    const parts = [20_000, 30_000].map((cents) => ({ categoryId: category('Gifts'), amountCents: -cents }));
    setTransactionSplits({ txnId: split, parts, userId: alex.id });
    const hint = 'A loan counts the whole $500.00, not one part.';
    const { rerender } = await open(whole);
    expect(screen.queryByText(hint)).toBeNull();
    rerender(<TransactionPanel rowId={split} onClose={() => {}} />);
    await screen.findByText(hint);
    pick('Part of a bill or loan', `loan:${car}`);
    await screen.findByRole('button', { name: 'Unlink from Car loan' });
    expect(screen.getByText(hint)).toBeTruthy();
  });

  it('money that came in can only start a loan', async () => {
    await open(h.add('BANK OF MAPLE', 500_000));
    expect(within(field('Part of a bill or loan')).getAllByRole('option').map((one) => one.textContent)).toEqual(['None', 'New loan…']);
    pick('Part of a bill or loan', 'new');
    expect(field('Name of the loan')).toBeTruthy();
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
