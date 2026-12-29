// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { household, type Household } from '../helpers/ledger';
import type { SessionUser } from '@/lib/auth/session';
import { listCategories } from '@/lib/categories';
import { setNextTime, storeMemory } from '@/lib/categorize/next-time';
import { recentChanges } from '@/lib/changes';
import { setLoanPart } from '@/lib/splits';
import { addInstallment } from '@/lib/warranty/installments';
import { createWarrantyItem } from '@/lib/warranty/items';
import { createItemType } from '@/lib/warranty/types';

let currentUser: SessionUser;
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => currentUser }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

import { loadReview } from '@/app/(app)/transactions/review/load-review';
import { ReviewTab } from '@/app/(app)/transactions/review/review-tab';
import { renameRowAction } from '@/app/(app)/transactions/row-actions';

/** Review with the real panel, the real actions and a real database: what is answered in the panel. */

const AT = new Date('2026-03-10T14:00:00.000Z');
let h: Household;
let seconds: number;

beforeEach(() => {
  vi.useFakeTimers({ now: AT, toFake: ['Date'] });
  // Wide enough for the panel to sit beside the list.
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
  h = household();
  seconds = 0;
  currentUser = { ...h.alex, name: 'Alex', username: 'alex' };
});
afterEach(() => {
  cleanup();
  h.t.cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const tab = () => (
  <ReviewTab
    data={loadReview(h.alex, new Date())}
    people={[
      { id: h.alex.id, name: 'Alex' },
      { id: h.sam.id, name: 'Sam' },
      { id: h.riley.id, name: 'Riley' },
    ]}
    categories={listCategories()}
  />
);
function show() {
  const view = render(tab());
  /** What the app does after every save: the page is read again, a moment later. */
  const reread = () => {
    vi.setSystemTime(new Date(AT.getTime() + ++seconds * 1000));
    view.rerender(tab());
  };
  return { reread, unmount: view.unmount };
}
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const press = async (name: string | RegExp) => act(async () => void fireEvent.click(button(name)));
const pick = async (name: string | RegExp, value: string) => act(async () => void fireEvent.change(screen.getByLabelText(name), { target: { value } }));
const panel = () => screen.getByRole('complementary');
const inPanel = async (name: string | RegExp) => act(async () => void fireEvent.click(within(panel()).getByRole('button', { name })));
const openRow = async (name: string | RegExp) => {
  await press(name);
  await within(panel()).findByLabelText('Note');
};
const filed = () => screen.getByRole('region', { name: 'Filed just now' });
const lines = () => [...filed().querySelectorAll('p')].map((line) => line.textContent);
const spoken = () => screen.getAllByRole('status').map((one) => one.textContent);
const chosen = (name: string | RegExp, where: HTMLElement = document.body) => {
  const select = within(where).getByLabelText<HTMLSelectElement>(name);
  return select.options[select.selectedIndex]?.text;
};
const changes = () => recentChanges({ viewer: h.alex, now: new Date() }).filter((change) => !change.undone);

function addItem(kind: 'loan' | 'bill', name: string): number {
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
    currentBalanceCents: kind === 'loan' ? 900_000 : null,
  });
}
const asks = (merchant: string) => setNextTime({ viewer: h.alex, normalizedMerchant: merchant, nextTime: { mode: 'ask' }, at: AT });

/** The four answers a panel can give besides a category, and how each reads on its line. */
const answers = [
  {
    as: 'a split',
    give: async () => {
      await inPanel('Split…');
      await pick(/^Category (or loan )?for part 1$/, String(h.category('Groceries')));
      await pick(/^Category (or loan )?for part 2$/, String(h.category('Gifts')));
      await pick('Amount for part 1', '30');
      await pick('Amount for part 2', '39.98');
      await press('Save split');
    },
  },
  {
    as: 'part of Car loan',
    give: () => pick('Part of a bill or loan', `loan:${addedLoan}`),
  },
  {
    as: 'part of Lent to Riley',
    give: async () => {
      await pick('Part of a bill or loan', 'new');
      await inPanel('Loan');
      await pick('Name of the loan', 'Lent to Riley');
      await inPanel('Start this loan');
    },
  },
  { as: 'a transfer', give: () => inPanel('Transfer') },
  { as: 'Gifts', give: () => pick('Category', String(h.category('Gifts'))) },
];
let addedLoan = 0;

describe.each(answers)('answered in the panel as $as', ({ as, give }) => {
  it('leaves the store it waited under for a line in Filed just now, and Undo brings it back', async () => {
    addedLoan = addItem('loan', 'Car loan');
    h.importRows(['CORNER BISTRO', 'BEAN BARN']);
    const id = h.add('LAKE OUTFITTERS', -6_998);
    const before = h.row(id);
    const { reread, unmount } = show();
    await press(/^LAKE OUTFITTERS/);
    await openRow('Mar 9 −$69.98 Edit');
    await give();
    await waitFor(() => expect(lines()).toEqual([`Filed LAKE OUTFITTERS, −$69.98 as ${as}`]));
    reread();
    expect(lines()).toHaveLength(1);
    expect(screen.queryByRole('checkbox', { name: 'Include LAKE OUTFITTERS' })).toBeNull();
    expect(changes()).toHaveLength(1);

    await press('Close');
    expect(document.activeElement).toBe(button('Undo LAKE OUTFITTERS'));
    await press('Undo LAKE OUTFITTERS');
    reread();
    expect(screen.getAllByRole('status').map((one) => one.textContent)).toContain('Undone. It is back in Review.');
    expect(screen.getByRole('checkbox', { name: 'Include LAKE OUTFITTERS' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Filed just now' })).toBeNull();
    expect([h.row(id), changes()]).toEqual([before, []]);
    unmount();
  });

  it('stays where it is in a store that asks, and a reload drops it', async () => {
    addedLoan = addItem('loan', 'Car loan');
    asks('CORNER MARKET');
    const [first] = [h.add('CORNER MARKET', -6_998), h.add('CORNER MARKET', -1_200, { date: '2026-03-05' })];
    const { reread, unmount } = show();
    await openRow('Edit −$69.98 on Mar 9');
    await give();
    const block = () => screen.getByRole('group', { name: 'CORNER MARKET' });
    await waitFor(() => expect(block().textContent).toContain(`Filed as ${as}`));
    reread();
    expect(block().textContent).toContain('1 of 2 filed');
    expect(block().textContent).toContain(`Filed as ${as}`);

    // The panel's own Undo and the line's are the same one.
    await press('Undo −$69.98 on Mar 9');
    reread();
    expect(block().textContent).toContain('2 purchases');
    expect(h.row(first as number)).toMatchObject({ categoryId: null, isTransfer: 0 });
    await waitFor(() => expect(within(panel()).queryByRole('button', { name: 'Undo' })).toBeNull());

    await give();
    await waitFor(() => expect(block().textContent).toContain(`Filed as ${as}`));
    unmount();
    show();
    expect(block().textContent).toContain('1 purchase');
    expect(screen.queryByText(/^Filed/)).toBeNull();
  });

  it('keeps the person picked for it in the list first, and Undo leaves that pick standing', async () => {
    addedLoan = addItem('loan', 'Car loan');
    asks('CORNER MARKET');
    const [asked, listed] = [h.add('CORNER MARKET', -6_998), h.add('LAKE OUTFITTERS', -6_998)];
    const before = [h.row(asked), h.row(listed)];
    const already = changes().length;
    const { reread } = show();
    await pick('Person for −$69.98 on Mar 9', String(h.sam.id));
    await pick('Person for LAKE OUTFITTERS', String(h.sam.id));
    await press(/^LAKE OUTFITTERS/);
    for (const [id, edit, undo] of [
      [asked, 'Edit −$69.98 on Mar 9', 'Undo −$69.98 on Mar 9'],
      [listed, 'Mar 9 −$69.98 Edit', 'Undo LAKE OUTFITTERS'],
    ] as const) {
      await openRow(edit);
      expect(chosen('Person', panel())).toBe('Sam');
      expect([h.row(asked), h.row(listed), changes().length]).toEqual([...before, already]);
      await give();
      await screen.findByRole('button', { name: undo });
      expect(h.row(id).person).toBe(h.sam.id);
      expect(changes()).toHaveLength(already + 1);
      reread();
      expect(chosen('Person', panel())).toBe('Sam');
      await press(undo);
      reread();
      expect([h.row(asked), h.row(listed)]).toEqual(before);
      expect(chosen('Person', panel())).toBe('Sam');
    }
    expect([chosen('Person for −$69.98 on Mar 9'), chosen('Person for LAKE OUTFITTERS')]).toEqual(['Sam', 'Sam']);
  });
});

describe('part of it on a loan', () => {
  const only = async (amount: string) => {
    await inPanel(/^(Only part…|Change how much is on)/);
    await pick('How much of it', amount);
    await inPanel('Save');
  };

  it('waits for the category of the rest, says so on its line, and reads part and rest once filed', async () => {
    addedLoan = addItem('loan', 'Work expenses');
    const id = h.add('LAKE OUTFITTERS', -6_998);
    const { reread } = show();
    await press(/^LAKE OUTFITTERS/);
    await openRow('Mar 9 −$69.98 Edit');
    await pick('Part of a bill or loan', `loan:${addedLoan}`);
    await waitFor(() => expect(lines()).toEqual(['Filed LAKE OUTFITTERS, −$69.98 as part of Work expenses']));
    reread();
    // Paying back what the household owes needs a category, so this one gets it first.
    await pick('Category', String(h.category('Gas')));
    reread();
    await only('20');
    await waitFor(() => expect(lines()).toEqual(['Filed LAKE OUTFITTERS, −$69.98 as $20.00 on Work expenses, rest Gas']));
    reread();
    await pick('Category', String(h.category('Gifts')));
    await waitFor(() => expect(lines()).toEqual(['Filed LAKE OUTFITTERS, −$69.98 as $20.00 on Work expenses, rest Gifts']));
    expect(h.row(id)).toMatchObject({ categoryId: h.category('Gifts') });
  });

  it('is answered from the list like any other, in both kinds of line', async () => {
    const work = createWarrantyItem({
      name: 'Work expenses', vendor: null, model: null, serial: null, purchaseDate: '2026-01-05', warrantyMonths: null, isLifetime: false, priceCents: null,
      transactionId: null, typeId: createItemType('Loan type', 'loan').id, notes: null, ownerUserId: h.alex.id, currentBalanceCents: 50_000, loanDirection: 'lent',
    });
    asks('CORNER MARKET');
    const [listed, asked] = [h.add('ACME TOOLS INC', 222_000), h.add('CORNER MARKET', -6_998)];
    for (const [txnId, amountCents] of [[listed, 12_000], [asked, 2_000]] as const) setLoanPart({ txnId, itemId: work, amountCents, viewer: h.alex, at: AT });
    const { reread } = show();
    // Folded, the line says it already.
    expect(button(/^ACME TOOLS INC/).textContent).toContain('$120.00 on Work expenses');
    await pick('Category for ACME TOOLS INC', String(h.category('Salary')));
    await press('Accept 1');
    await waitFor(() => expect(lines()).toEqual(['Filed ACME TOOLS INC, $2,220.00 as $120.00 on Work expenses, rest Salary']));
    reread();
    const block = () => screen.getByRole('group', { name: 'CORNER MARKET' });
    expect(block().textContent).toContain('For the rest, after $20.00 on Work expenses.');
    await pick('Category for −$69.98 on Mar 9', String(h.category('Groceries')));
    await waitFor(() => expect(block().textContent).toContain('Filed as $20.00 on Work expenses, rest Groceries'));
    expect([h.row(listed).categoryId, h.row(asked).categoryId]).toEqual([h.category('Salary'), h.category('Groceries')]);
  });
});

describe('the person', () => {
  it('picked in the panel takes over from the one picked in the list, and Undo brings that one back', async () => {
    const ids = [h.add('LAKE OUTFITTERS', -6_998), h.add('LAKE OUTFITTERS', -1_200, { date: '2026-03-05' })];
    const { reread } = show();
    await pick('Person for LAKE OUTFITTERS', String(h.sam.id));
    await press(/^LAKE OUTFITTERS/);
    await openRow('Mar 9 −$69.98 Edit');
    await act(async () => void fireEvent.change(within(panel()).getByLabelText('Person'), { target: { value: String(h.riley.id) } }));
    await within(panel()).findByText('Saved');
    reread();
    expect(ids.map((id) => h.row(id).person)).toEqual([h.riley.id, null]);
    expect([chosen('Person', panel()), chosen('Person for LAKE OUTFITTERS')]).toEqual(['Riley', 'Different people']);
    await inPanel('Undo');
    await within(panel()).findByText('Undone.');
    reread();
    expect([chosen('Person', panel()), chosen('Person for LAKE OUTFITTERS')]).toEqual(['Sam', 'Sam']);

    await act(async () => void fireEvent.change(within(panel()).getByLabelText('Person'), { target: { value: String(h.riley.id) } }));
    await within(panel()).findByText('Saved');
    reread();
    await pick('Category for LAKE OUTFITTERS', String(h.category('Gifts')));
    await press('Accept 2');
    expect(ids.map((id) => h.row(id).person)).toEqual([h.riley.id, h.sam.id]);
    expect(spoken()).toContain('Filed 2 purchases from LAKE OUTFITTERS.');
  });

  it('is not saved with a note, and one picked for the whole store again is for all of it', async () => {
    const id = h.add('LAKE OUTFITTERS', -6_998);
    const { reread } = show();
    await pick('Person for LAKE OUTFITTERS', String(h.sam.id));
    await press(/^LAKE OUTFITTERS/);
    await openRow('Mar 9 −$69.98 Edit');
    const note = within(panel()).getByLabelText('Note');
    await act(async () => void fireEvent.change(note, { target: { value: 'tent' } }));
    await act(async () => void fireEvent.blur(note));
    await within(panel()).findByText('Saved');
    expect(h.row(id)).toMatchObject({ notes: 'tent', person: null });
    await act(async () => void fireEvent.change(within(panel()).getByLabelText('Person'), { target: { value: String(h.riley.id) } }));
    await waitFor(() => expect(h.row(id).person).toBe(h.riley.id));
    reread();
    await pick('Person for LAKE OUTFITTERS', String(h.sam.id));
    expect(chosen('Person', panel())).toBe('Sam');
    await pick('Category for LAKE OUTFITTERS', String(h.category('Gifts')));
    await press('Accept 1');
    expect(h.row(id).person).toBe(h.sam.id);
  });
});

describe('two purchases of one store, answered one at a time', () => {
  /** Files both in the panel, the newer one last. */
  async function both(first: string, second: string, cents: readonly [number, number] = [-6_998, -1_200]) {
    const ids = [h.add('LAKE OUTFITTERS', cents[0]), h.add('LAKE OUTFITTERS', cents[1], { date: '2026-03-05' })];
    const { reread } = show();
    await press(/^LAKE OUTFITTERS/);
    await openRow(/^Mar 9 .* Edit$/);
    await pick('Category', String(h.category(first)));
    await waitFor(() => expect(lines()).toHaveLength(1));
    reread();
    await openRow(/^Mar 5 .* Edit$/);
    await pick('Category', String(h.category(second)));
    await waitFor(() => expect(lines()).toHaveLength(2));
    reread();
    return { ids, reread };
  }
  const nextTimes = () => within(filed()).getAllByLabelText<HTMLSelectElement>(/^Next time for/).map((select) => select.options[select.selectedIndex]?.text);
  const remembered = () => storeMemory(['LAKE OUTFITTERS']).get('LAKE OUTFITTERS')?.nextTime;

  it('say the one thing the store does next time', async () => {
    await both('Gifts', 'Groceries');
    await waitFor(() => expect(nextTimes()).toEqual(['File as Groceries', 'File as Groceries']));
    await pick('Next time for LAKE OUTFITTERS, −$69.98, filed', 'ask');
    await waitFor(() => expect(nextTimes()).toEqual(['Ask me', 'Ask me']));
  });

  it('say that nothing is decided once nothing is remembered, and an answer picked then is saved', async () => {
    const { reread } = await both('Gifts', 'Gifts');
    await press('Undo LAKE OUTFITTERS, −$69.98');
    reread();
    expect(remembered()).toEqual({ mode: 'unset' });
    await waitFor(() => expect(nextTimes()).toEqual(['Not decided']));
    await pick('Next time for LAKE OUTFITTERS, filed', String(h.category('Gifts')));
    expect(remembered()).toEqual({ mode: 'file', categoryId: h.category('Gifts') });
    await waitFor(() => expect(nextTimes()).toEqual(['File as Gifts']));
  });

  it('an Undo that takes the later one back too says so, and leaves no dead Undo anywhere', async () => {
    const { ids, reread } = await both('Gifts', 'Groceries');
    expect(within(panel()).getByRole('button', { name: 'Undo' })).toBeTruthy();
    await press('Undo LAKE OUTFITTERS, −$69.98');
    expect(spoken()).toContain('Undone, with 1 later change. 2 purchases are back in Review.');
    expect(screen.queryByRole('region', { name: 'Filed just now' })).toBeNull();
    expect(within(panel()).queryByRole('button', { name: 'Undo' })).toBeNull();
    reread();
    expect(ids.map((id) => h.row(id).categoryId)).toEqual([null, null]);
    expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy();
  });

  it('a new name for the store since is a later change too', async () => {
    const id = h.add('LAKE OUTFITTERS', -6_998);
    const { reread } = show();
    await pick('Category for LAKE OUTFITTERS', String(h.category('Gifts')));
    await press('Accept 1');
    reread();
    await renameRowAction({ rowId: id, name: 'Lake Shop', all: true });
    await press('Undo LAKE OUTFITTERS');
    expect(spoken()).toContain('Undone, with 1 later change. It is back in Review.');
  });

  it('a later one taken back in See changes puts the line back as it was', async () => {
    h.add('LAKE OUTFITTERS', -6_998);
    const { reread } = show();
    await press(/^LAKE OUTFITTERS/);
    await openRow('Mar 9 −$69.98 Edit');
    await pick('Category', String(h.category('Gifts')));
    await waitFor(() => expect(lines()).toHaveLength(1));
    reread();
    await pick('Category', String(h.category('Groceries')));
    await waitFor(() => expect(lines()).toEqual(['Filed LAKE OUTFITTERS, −$69.98 as Groceries']));
    await press('See changes');
    await press(/^Undo LAKE OUTFITTERS: Gifts to Groceries/);
    await waitFor(() => expect(lines()).toEqual(['Filed LAKE OUTFITTERS, −$69.98 as Gifts']));
    expect(within(panel()).queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('have names of their own when they cost the same', async () => {
    await both('Gifts', 'Gifts', [-6_998, -6_998]);
    expect(within(filed()).getAllByRole('button', { name: /^Undo LAKE/ }).map((one) => one.getAttribute('aria-label'))).toEqual([
      'Undo LAKE OUTFITTERS, −$69.98 on Mar 5',
      'Undo LAKE OUTFITTERS, −$69.98 on Mar 9',
    ]);
  });
});

describe('beside those', () => {
  it('Undo in the panel puts the row back in the list, and a second answer is one line', async () => {
    h.add('LAKE OUTFITTERS', -6_998);
    const { reread } = show();
    await press(/^LAKE OUTFITTERS/);
    await openRow('Mar 9 −$69.98 Edit');
    await inPanel('Transfer');
    await waitFor(() => expect(lines()).toHaveLength(1));
    reread();
    within(panel()).getByRole('button', { name: 'Undo' }).focus();
    await inPanel('Undo');
    await within(panel()).findByText('Undone. It is back in Review.');
    // The button that was pressed is gone; the keyboard stays in the panel.
    expect(panel().contains(document.activeElement)).toBe(true);
    reread();
    expect(screen.queryByRole('region', { name: 'Filed just now' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Include LAKE OUTFITTERS' })).toBeTruthy();
    await pick('Category', String(h.category('Gifts')));
    await waitFor(() => expect(lines()).toEqual(['Filed LAKE OUTFITTERS, −$69.98 as Gifts']));
    // Changed again: the same line says so.
    await inPanel('Transfer');
    await waitFor(() => expect(lines()).toEqual(['Filed LAKE OUTFITTERS, −$69.98 as a transfer']));
  });

  it('a payment of a bill still waits for its category, and so does a store called a bill', async () => {
    const hydro = addItem('bill', 'Hydro');
    const due = addInstallment({ itemId: hydro, dueDate: '2026-03-12', amountCents: 6_998 });
    h.add('CITY SERVICES', -6_998);
    h.add('STREAMBOX', -1_899);
    const { reread } = show();
    await press(/^CITY SERVICES/);
    await openRow('Mar 9 −$69.98 Edit');
    await pick('Part of a bill or loan', `bill:${hydro}:${due}`);
    await within(panel()).findByRole('button', { name: 'Unlink from Hydro' });
    await press(/^STREAMBOX/);
    await openRow('Mar 9 −$18.99 Edit');
    await inPanel('Yes, it comes back');
    await within(panel()).findByText('Saved. STREAMBOX is now under Bills.');
    reread();
    expect(screen.queryByRole('region', { name: 'Filed just now' })).toBeNull();
    for (const name of ['CITY SERVICES', 'STREAMBOX']) expect(screen.getByRole('checkbox', { name: `Include ${name}` })).toBeTruthy();
    expect(changes()).toHaveLength(2);
  });
});
