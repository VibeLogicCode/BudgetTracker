// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { SplitDialog } from '@/components/transactions/SplitDialog';
import type { SplitRow } from '@/lib/splits';

afterEach(cleanup);

const CATEGORIES = [
  { id: 1, name: 'Groceries', parentId: null, sortOrder: 0, isArchived: false },
  { id: 2, name: 'Phone', parentId: null, sortOrder: 1, isArchived: false },
  { id: 3, name: 'Lanterns', parentId: null, sortOrder: 2, isArchived: true },
];
const PEOPLE = [
  { id: 4, name: 'Alex' },
  { id: 5, name: 'Sam' },
];
const STORED: SplitRow[] = [
  { id: 1, txnId: 9, categoryId: 1, amountCents: -8000, note: null, personSet: false, attributedUserId: null },
  { id: 2, txnId: 9, categoryId: 2, amountCents: -4000, note: 'the case', personSet: true, attributedUserId: 5 },
  { id: 3, txnId: 9, categoryId: 3, amountCents: -3000, note: null, personSet: true, attributedUserId: null },
];

function open(existing: SplitRow[] = STORED) {
  const [action, onClose] = [vi.fn(), vi.fn()];
  render(
    <SplitDialog
      target={{ id: 9, merchant: 'MAPLE GROCER', date: 'Mar 9', amountCents: -15000, personName: 'Alex' }}
      existing={existing}
      categories={CATEGORIES}
      people={PEOPLE}
      action={action}
      onClose={onClose}
    />,
  );
  const sent = () => {
    const form = action.mock.lastCall?.[0] as FormData;
    return { txnId: form.get('txnId'), parts: JSON.parse(String(form.get('parts'))) as unknown };
  };
  return { action, onClose, sent };
}

const field = (name: string) => screen.getByRole<HTMLSelectElement>('combobox', { name });
const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save split' });

describe('SplitDialog', () => {
  it('opens on the stored parts and sends them as they stand, with each part’s person', () => {
    const { onClose, sent } = open();
    expect(screen.getByRole('dialog', { name: /^Split MAPLE GROCER/ }).textContent).toContain('Mar 9, −$150.00.');
    expect(['1', '2', '3'].map((n) => field(`Person for part ${n}`).value)).toEqual(['follow', '5', 'household']);
    expect(within(field('Person for part 1')).getAllByRole('option').map((one) => one.textContent)).toEqual([
      'Same person (Alex)',
      'Shared',
      'Alex',
      'Sam',
    ]);
    fireEvent.click(save());
    expect(onClose).toHaveBeenCalled();
    expect(sent()).toEqual({
      txnId: '9',
      parts: [
        { categoryId: 1, amountCents: -8000, note: null, person: 'follow' },
        { categoryId: 2, amountCents: -4000, note: 'the case', person: 5 },
        { categoryId: 3, amountCents: -3000, note: null, person: 'household' },
      ],
    });
  });

  it('starts with two blank parts, says what is left, and saves once they add up', () => {
    const { sent } = open([]);
    expect(screen.queryByRole('button', { name: 'Delete split' })).toBeNull();
    expect(save().disabled).toBe(true);
    fireEvent.change(field('Category for part 1'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Amount for part 1'), { target: { value: '100' } });
    expect(screen.getByText('$50.00 left to divide')).toBeTruthy();
    fireEvent.change(field('Category for part 2'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Amount for part 2'), { target: { value: '60' } });
    expect(screen.getByText('$10.00 too much')).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Amount for part 2'), { target: { value: '50.00' } });
    expect(screen.getByText('Adds up')).toBeTruthy();
    fireEvent.click(save());
    expect(sent().parts).toMatchObject([{ amountCents: -10000 }, { amountCents: -5000 }]);
  });

  it('adds and removes parts, never below two, and can take the whole split away', () => {
    const { sent } = open(STORED.slice(0, 2));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete part 1' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add a part' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete part 3' }));
    expect(screen.queryByLabelText('Amount for part 3')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete split' }));
    expect(sent().parts).toEqual([]);
  });

  it('shows an archived category only on the part that holds it, and it cannot be picked again', () => {
    open();
    const archived = (name: string) =>
      within(field(name)).getAllByRole<HTMLOptionElement>('option').filter((one) => one.textContent?.includes('(archived)'));
    expect(archived('Category for part 3').map((one) => [one.textContent, one.disabled])).toEqual([['Lanterns (archived)', true]]);
    expect(archived('Category for part 1')).toEqual([]);
  });
});
