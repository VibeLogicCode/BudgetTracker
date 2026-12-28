// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { categoryIdByName, createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { addItem } from '../helpers/items';
import type { FilledField, SuggestedFieldsDto } from '@/components/warranty/ReceiptUploader';
import { warrantyReceipts } from '@/db/schema';
import type { SessionUser } from '@/lib/auth/session';
import { addInstallment, listInstallments, markInstallmentPaid } from '@/lib/warranty/installments';
import { getWarrantyItem, listWarrantyReceipts } from '@/lib/warranty/items';
import { createItemType } from '@/lib/warranty/types';
import { SaidHere } from '@/app/(app)/bills/said';
import ItemPage from '@/app/(app)/bills/[id]/page';

/** Hands the uploader's own props to the test, so a finished read can be delivered directly. */
const uploader = vi.hoisted(() => ({
  props: null as null | {
    onSuggestions?: (fields: SuggestedFieldsDto) => ReadonlyArray<FilledField> | void;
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

const TODAY = '2026-12-28';
let t: TestDb;
let alex: number;

const open = async (id: number) => render(<SaidHere>{await ItemPage({ params: Promise.resolve({ id: String(id) }) })}</SaidHere>);
const textOf = (element: Element | null | undefined) => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const dialog = () => screen.getByRole('dialog');
const inDialog = (label: string) => within(dialog()).getByLabelText(label) as HTMLInputElement;
const press = (name: string) => fireEvent.click(within(dialog()).getByRole('button', { name }));
const region = (name: string) => screen.getByRole('region', { name });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T17:00:00.000Z') });
  t = createSeededTestDb();
  alex = insertTestUser(t.db, { name: 'Alex', username: 'alex', role: 'admin' });
  insertTestAccount(t.db, { type: 'chequing', ownerUserId: null });
  user = { id: alex, name: 'Alex', username: 'alex', role: 'admin', visibility: 'household' };
  uploader.props = null;
});
afterEach(() => {
  cleanup();
  t.cleanup();
  vi.useRealTimers();
});

const receipt = (itemId: number, over: Partial<typeof warrantyReceipts.$inferInsert> = {}) =>
  t.db
    .insert(warrantyReceipts)
    .values({
      warrantyItemId: itemId,
      originalFilename: 'till.jpg',
      storedFilename: '11111111-2222-3333-4444-555555555555.jpg',
      mime: 'image/jpeg',
      sizeBytes: 2048,
      sha256: 'a'.repeat(64),
      ocrStatus: 'done',
      ocrText: 'SECRET WORDS',
      createdAt: '2026-08-16T00:00:00.000Z',
      ...over,
    })
    .run();

describe('a bill with due dates', () => {
  const water = () => addItem('bill', { name: 'Water', vendor: 'Riverside Water', ownerUserId: alex });

  it('leads with what is due next and what is left in all', async () => {
    const id = water();
    addInstallment({ itemId: id, dueDate: '2026-12-01', amountCents: 80_00 });
    addInstallment({ itemId: id, dueDate: '2027-01-12', amountCents: 312_44 });
    addInstallment({ itemId: id, dueDate: '2027-04-12', amountCents: 300_00 });
    markInstallmentPaid(listInstallments(id, TODAY, 30)[0]!.id, '2026-12-01T17:00:00.000Z');
    const { container } = await open(id);
    expect(textOf(container)).toContain('$312.44due Jan 12, 2027');
    expect(textOf(container)).toContain('2 due dates still to pay, $612.44 in all.');
    const rows = within(region('Due dates')).getAllByRole('listitem').map(textOf);
    expect(rows[0]).toContain('Marked paid');
    expect(rows[1]).toContain('Due soon');
  });

  it('adds a date typed from the bill', async () => {
    const id = water();
    await open(id);
    fireEvent.click(button('Add a due date'));
    fireEvent.change(inDialog('Due'), { target: { value: '2027-01-12' } });
    fireEvent.change(inDialog('Amount'), { target: { value: '312.44' } });
    press('Add due date');
    await screen.findByText('Jan 12, 2027 added.');
    expect(listInstallments(id, TODAY, 30)).toMatchObject([{ dueDate: '2027-01-12', amountCents: 312_44 }]);
  });

  it('fills the date and amount from a photo, but never over what was typed', async () => {
    await open(water());
    fireEvent.click(button('Add a due date'));
    let filled: unknown;
    act(() => {
      filled = uploader.props!.onSuggestions!({ priceCents: 312_44, dueDate: '2027-01-12', vendor: 'Riverside Water' });
    });
    // The store is not a field here, so it is not claimed as filled.
    expect(filled).toEqual(['amount', 'date']);
    expect(inDialog('Due').value).toBe('2027-01-12');
    expect(inDialog('Amount').value).toBe('312.44');
    expect(uploader.props!.inUse).toEqual({ amountCents: 312_44, date: '2027-01-12' });

    fireEvent.change(inDialog('Amount'), { target: { value: '300' } });
    act(() => {
      filled = uploader.props!.onSuggestions!({ priceCents: 999_99, dueDate: '2027-02-12' });
    });
    expect(filled).toEqual(['date']);
    expect(inDialog('Amount').value).toBe('300');

    act(() => uploader.props!.onPickAmount!(310_00));
    expect(inDialog('Amount').value).toBe('310.00');
  });

  it('changes a date, and deletes one only after asking', async () => {
    const id = water();
    addInstallment({ itemId: id, dueDate: '2027-01-12', amountCents: 312_44 });
    await open(id);
    fireEvent.click(button('Edit the due date Jan 12, 2027'));
    fireEvent.change(inDialog('Amount'), { target: { value: '300' } });
    press('Save');
    await screen.findByText('Due date changed.');
    expect(listInstallments(id, TODAY, 30)[0]!.amountCents).toBe(300_00);

    fireEvent.click(button('Edit the due date Jan 12, 2027'));
    press('Delete…');
    expect(textOf(dialog())).toContain('This cannot be undone.');
    expect(listInstallments(id, TODAY, 30)).toHaveLength(1);
    press('Delete');
    await screen.findByText('Due date deleted.');
    expect(listInstallments(id, TODAY, 30)).toEqual([]);
  });

  it('unmarks a paid date before it can be changed', async () => {
    const id = water();
    const due = addInstallment({ itemId: id, dueDate: '2027-01-12', amountCents: 312_44 });
    markInstallmentPaid(due, '2026-12-20T17:00:00.000Z');
    await open(id);
    expect(screen.queryByRole('button', { name: /^Mark paid/ })).toBeNull();
    fireEvent.click(button('Edit the due date Jan 12, 2027'));
    expect(within(dialog()).queryByRole('button', { name: 'Delete…' })).toBeNull();
    press('Mark as not paid');
    await screen.findByText('Marked as not paid.');
    expect(listInstallments(id, TODAY, 30)[0]!.paidAt).toBeNull();
  });

  it('keeps its own category, and offers no archived one it does not hold', async () => {
    const id = water();
    const groceries = categoryIdByName(t.db, 'Groceries');
    const { archivedId, name } = t.sqlite.prepare("select id as archivedId, name from categories where name <> 'Groceries' and is_income = 0 and parent_id is null limit 1").get() as { archivedId: number; name: string };
    t.sqlite.prepare('update categories set is_archived = 1 where id = ?').run(archivedId);
    await open(id);
    const select = screen.getByLabelText('Category') as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).not.toContain(String(archivedId));
    fireEvent.change(select, { target: { value: String(groceries) } });
    await vi.waitFor(() => expect(getWarrantyItem(id, user)!.budgetCategoryId).toBe(groceries));

    t.sqlite.prepare('update warranty_items set budget_category_id = ? where id = ?').run(archivedId, id);
    cleanup();
    await open(id);
    const held = screen.getByLabelText('Category') as HTMLSelectElement;
    expect(held.value).toBe(String(archivedId));
    expect(textOf(held.selectedOptions[0])).toContain(name);
  });

  it('can find its payments by name, without reaching back a year', async () => {
    await open(water());
    fireEvent.click(button('Add a name'));
    expect(within(dialog()).queryByRole('checkbox')).toBeNull();
  });
});

describe('a subscription', () => {
  it('leads with what it costs and when it is next, and says when to cancel by', async () => {
    const id = addItem('subscription', {
      name: 'Phone plan',
      vendor: 'Birch Mobile',
      ownerUserId: alex,
      purchaseDate: '2025-01-30',
      warrantyMonths: 24,
      billingCycle: 'monthly',
      billingAmountCents: 45_00,
    });
    const { container } = await open(id);
    expect(textOf(container)).toContain('$45.00a month');
    expect(textOf(container)).toContain('Next one Dec 30.');
    expect(textOf(region('About this bill'))).toContain('Cancel byJan 30, 2027');
    expect(screen.queryByRole('region', { name: 'Due dates' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Back to bills' }).getAttribute('href')).toBe('/bills');
  });

  it('does not call a day that has passed the next one', async () => {
    const id = addItem('subscription', { name: 'Phone plan', ownerUserId: alex, purchaseDate: '2026-12-09', billingCycle: 'monthly', billingAmountCents: 45_00 });
    const { container } = await open(id);
    expect(textOf(container)).toContain('Was due Dec 9, not paid yet.');
  });
});

describe('a warranty', () => {
  const kettle = (over = {}) =>
    addItem('warranty', { name: 'Kettle', vendor: 'Harbour Home', priceCents: 89_00, ownerUserId: alex, purchaseDate: '2026-06-01', warrantyMonths: 24, ...over });

  it('leads with when it ends, and says what it was in a sentence', async () => {
    const { container } = await open(kettle({ serial: 'SN-1' }));
    expect(textOf(container)).toContain('Ends Jun 1, 2028Bought Jun 1 at Harbour Home for $89.00.');
    expect(textOf(region('About it'))).toContain('Serial numberSN-1');
    // Nothing is asked of a blank: no row of dashes.
    expect(textOf(region('About it'))).not.toContain('Model');
    expect(screen.queryByRole('region', { name: 'Payments' })).toBeNull();
  });

  it('shows a photo, links a PDF, and never shows what the reader found', async () => {
    const id = kettle();
    receipt(id);
    receipt(id, { originalFilename: 'invoice.pdf', storedFilename: '21111111-2222-3333-4444-555555555555.pdf', mime: 'application/pdf', ocrStatus: 'failed', ocrError: 'No text in it.' });
    const { container } = await open(id);
    const receipts = region('Receipt');
    expect(textOf(receipts)).toContain('Could not be read. No text in it.');
    expect(textOf(container)).not.toContain('SECRET WORDS');
    expect(container.querySelector('iframe, embed, object')).toBeNull();
    // Neither file is on this disk.
    expect(within(receipts).getAllByText('The file is missing from the server.')).toHaveLength(2);
  });

  it('asks before deleting a receipt, and says how many go with the item', async () => {
    const id = kettle();
    receipt(id);
    await open(id);
    fireEvent.click(button('Delete till.jpg'));
    press('Delete');
    await screen.findByText('Document deleted.');
    expect(listWarrantyReceipts(id)).toEqual([]);

    receipt(id);
    receipt(id, { storedFilename: '31111111-2222-3333-4444-555555555555.jpg' });
    cleanup();
    await open(id);
    fireEvent.click(button('More for Kettle'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete warranty' }));
    expect(textOf(dialog())).toContain('Its 2 documents go too.');
  });

  it('is where a list row sends somebody to add a receipt', async () => {
    await open(kettle());
    expect(document.getElementById('documents')).not.toBeNull();
    fireEvent.click(within(region('Receipt')).getByRole('button', { name: 'Add a document' }));
    expect(within(dialog()).getByTestId('uploader')).toBeTruthy();
  });

  it('still says what an old item was filed as, and offers no way to change what it is', async () => {
    const id = kettle({ typeId: createItemType('Kitchen things', 'warranty').id });
    await open(id);
    expect(textOf(region('About it'))).toContain('Filed asKitchen things');
    fireEvent.click(button('Edit'));
    expect(dialog().querySelector('[name="typeId"]')).toBeNull();
    fireEvent.change(inDialog('Price'), { target: { value: '99' } });
    press('Save');
    await screen.findByText('Warranty updated.');
    expect(getWarrantyItem(id, user)).toMatchObject({ priceCents: 99_00, typeName: 'Kitchen things' });
  });

  it('keeps a value an old item holds that its kind has no field for', async () => {
    const id = addItem('subscription', { name: 'Club', ownerUserId: alex, model: 'Gold tier' });
    await open(id);
    fireEvent.click(button('Edit'));
    press('Save');
    await screen.findByText('Bill updated.');
    expect(getWarrantyItem(id, user)!.model).toBe('Gold tier');
  });
});
