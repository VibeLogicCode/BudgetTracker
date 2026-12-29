// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { household, type Household } from '../helpers/ledger';
import type { SessionUser } from '@/lib/auth/session';
import { listCategories } from '@/lib/categories';
import { setNextTime } from '@/lib/categorize/next-time';
import { recentChanges } from '@/lib/changes';
import { addInstallment } from '@/lib/warranty/installments';
import { createWarrantyItem } from '@/lib/warranty/items';
import { createItemType } from '@/lib/warranty/types';

let currentUser: SessionUser;
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => currentUser }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

import { loadReview } from '@/app/(app)/transactions/review/load-review';
import { ReviewTab } from '@/app/(app)/transactions/review/review-tab';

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

const tab = () => <ReviewTab data={loadReview(h.alex, new Date())} people={[]} categories={listCategories()} />;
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
const pick = async (name: string, value: string) => act(async () => void fireEvent.change(screen.getByLabelText(name), { target: { value } }));
const panel = () => screen.getByRole('complementary');
const inPanel = async (name: string | RegExp) => act(async () => void fireEvent.click(within(panel()).getByRole('button', { name })));
const openRow = async (name: string | RegExp) => {
  await press(name);
  await within(panel()).findByLabelText('Note');
};
const filed = () => screen.getByRole('region', { name: 'Filed just now' });
const lines = () => [...filed().querySelectorAll('p')].map((line) => line.textContent);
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
      await pick('Category for part 1', String(h.category('Groceries')));
      await pick('Category for part 2', String(h.category('Gifts')));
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
    await inPanel('Undo');
    await within(panel()).findByText('Undone. It is back in Review.');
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
