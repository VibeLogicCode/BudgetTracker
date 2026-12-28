// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { archiveCategoryAction, createCategoryAction, updateCategoryAction } from '@/app/(app)/settings/categories/actions';
import { CategoriesClient } from '@/app/(app)/settings/categories/categories-client';
import type { CategoryRecord } from '@/lib/categories';

vi.mock('@/app/(app)/settings/categories/actions', () => ({
  createCategoryAction: vi.fn(async () => ({ message: 'Kites added.' })),
  updateCategoryAction: vi.fn(async () => ({ message: 'Medical saved.' })),
  archiveCategoryAction: vi.fn(async () => ({ message: 'Coffee archived.' })),
}));

const STORAGE_KEY = 'settings:categoryGroups';

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
});
afterEach(() => cleanup());

function category(over: Partial<CategoryRecord> = {}): CategoryRecord {
  return {
    id: 1,
    name: 'Groceries',
    parentId: null,
    icon: null,
    color: null,
    isIncome: false,
    isArchived: false,
    sortOrder: 0,
    taxRelevant: false,
    ...over,
  };
}

const FEES = [
  category({ id: 1, name: 'Fees', sortOrder: 0 }),
  category({ id: 2, name: 'Bank fees', parentId: 1, sortOrder: 1 }),
];

const show = (categories: CategoryRecord[]) => render(<CategoriesClient categories={categories} />);
const rowOf = (name: string) => screen.getByText(name).closest('li')!;
const sentTo = (action: unknown) => vi.mocked(action as (previous: object, formData: FormData) => unknown).mock.calls[0][1];

function choose(name: string, item: string) {
  fireEvent.click(screen.getByRole('button', { name: `More for ${name}` }));
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
}

describe('Categories: the list', () => {
  it('lists each category under its group, whenever it was made', () => {
    show([
      category({ id: 1, name: 'Kids', sortOrder: 0 }),
      category({ id: 2, name: 'Fees', sortOrder: 1 }),
      category({ id: 3, name: 'Bank fees', parentId: 2, sortOrder: 2 }),
      category({ id: 5, name: 'Education', parentId: 1, sortOrder: 4 }),
      category({ id: 6, name: 'Activities', parentId: 1, sortOrder: 5, isArchived: true }),
    ]);
    const rows = [...screen.getByRole('list', { name: 'Categories' }).querySelectorAll('li')];
    expect(rows.map((row) => row.querySelector('.font-semibold')?.textContent)).toEqual([
      'Kids',
      'Education',
      'Activities',
      'Fees',
      'Bank fees',
    ]);
  });

  it('says in words what sets a category apart', () => {
    show([
      category({ id: 1, name: 'Pay', isIncome: true }),
      category({ id: 2, name: 'Medical', taxRelevant: true, sortOrder: 1 }),
      category({ id: 3, name: 'Ferries', isArchived: true, sortOrder: 2 }),
      category({ id: 4, name: 'Coffee', sortOrder: 3 }),
    ]);
    expect(rowOf('Pay').textContent).toContain('Income');
    expect(rowOf('Medical').textContent).toContain('In the tax year report');
    expect(rowOf('Ferries').textContent).toContain('Archived');
    expect(rowOf('Coffee').textContent).toBe('CoffeeMore');
  });

  it('keeps a group closed until it is opened', () => {
    show(FEES);
    expect(rowOf('Bank fees').hidden).toBe(true);
    const toggle = screen.getByRole('button', { name: 'Show what is inside Fees' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe(rowOf('Bank fees').id);

    fireEvent.click(toggle);
    expect(rowOf('Bank fees').hidden).toBe(false);
    expect(screen.getByRole('button', { name: 'Hide what is inside Fees' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('gives a category with nothing inside no arrow', () => {
    show([category({ name: 'Insurance' })]);
    expect(screen.queryByRole('button', { name: /inside Insurance/ })).toBeNull();
  });

  it('remembers an open group in this browser', () => {
    const { unmount } = show(FEES);
    fireEvent.click(screen.getByRole('button', { name: 'Show what is inside Fees' }));
    unmount();
    show(FEES);
    expect(rowOf('Bank fees').hidden).toBe(false);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('[1]');
  });

  it.each(['not json', '{"1":true}'])('starts closed over a saved value of %s', (saved) => {
    window.localStorage.setItem(STORAGE_KEY, saved);
    show(FEES);
    expect(rowOf('Bank fees').hidden).toBe(true);
  });

  it('still opens and closes when the browser refuses storage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    show(FEES);
    fireEvent.click(screen.getByRole('button', { name: 'Show what is inside Fees' }));
    expect(rowOf('Bank fees').hidden).toBe(false);
  });
});

describe('Categories: the menu', () => {
  it('has Edit and Archive, and nothing that deletes', () => {
    show([category({ name: 'Coffee' })]);
    fireEvent.click(screen.getByRole('button', { name: 'More for Coffee' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Edit…', 'Archive']);
  });

  it('archives with one tap and says so', async () => {
    show([category({ id: 9, name: 'Coffee' })]);
    choose('Coffee', 'Archive');
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Coffee archived.'));
    expect(Object.fromEntries(sentTo(archiveCategoryAction))).toEqual({ categoryId: '9', archived: '1' });
  });

  it('brings an archived one back', async () => {
    show([category({ id: 9, name: 'Coffee', isArchived: true })]);
    choose('Coffee', 'Bring back');
    await waitFor(() => expect(archiveCategoryAction).toHaveBeenCalled());
    expect(Object.fromEntries(sentTo(archiveCategoryAction))).toEqual({ categoryId: '9', archived: '0' });
  });

  it('edits the name and the tax tick of that category, then closes', async () => {
    show([category({ id: 1, name: 'Coffee' }), category({ id: 7, name: 'Medical', sortOrder: 1 })]);
    choose('Medical', 'Edit…');
    const dialog = screen.getByRole('dialog', { name: 'Edit Medical' });
    const tax = within(dialog).getByLabelText('Show it in the tax year report') as HTMLInputElement;
    expect(tax.checked).toBe(false);
    fireEvent.click(tax);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(Object.fromEntries(sentTo(updateCategoryAction))).toEqual({ categoryId: '7', name: 'Medical', taxRelevant: 'on' });
    expect(screen.getByRole('status').textContent).toContain('Medical saved.');
  });

  it('stays open and says why when the save is refused', async () => {
    vi.mocked(updateCategoryAction).mockResolvedValueOnce({ error: 'A category with that name already exists here.' });
    show([category({ name: 'Coffee' })]);
    choose('Coffee', 'Edit…');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('already exists'));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('Categories: adding one', () => {
  it('offers only groups in use to put it inside', async () => {
    show([
      category({ id: 1, name: 'Hobbies', sortOrder: 0 }),
      category({ id: 2, name: 'Ferries', sortOrder: 1, isArchived: true }),
      category({ id: 3, name: 'Kites', parentId: 1, sortOrder: 2 }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Add category' }));
    const dialog = screen.getByRole('dialog', { name: 'Add category' });
    const inside = within(dialog).getByLabelText('Inside') as HTMLSelectElement;
    expect([...inside.options].map((option) => option.textContent)).toEqual(['Nothing, it is a group of its own', 'Hobbies']);

    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Kites' } });
    fireEvent.change(inside, { target: { value: '1' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add category' }));
    await waitFor(() => expect(createCategoryAction).toHaveBeenCalled());
    expect(Object.fromEntries(sentTo(createCategoryAction))).toEqual({ name: 'Kites', parentId: '1' });
  });
});
