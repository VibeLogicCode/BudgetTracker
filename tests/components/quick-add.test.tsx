// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QuickAddTransaction, type QuickAddProps } from '@/components/QuickAddTransaction';
import { manualEntryAction } from '@/app/(app)/transactions/actions';

vi.mock('@/app/(app)/transactions/actions', () => ({ manualEntryAction: vi.fn() }));
const answer = vi.mocked(manualEntryAction);

beforeEach(() => {
  answer.mockReset().mockResolvedValue({ message: 'Transaction added.', rowId: 7 });
});
afterEach(cleanup);

const category = (id: number, name: string, parentId: number | null = null) => ({ id, name, parentId, sortOrder: id, isArchived: false });
const props: QuickAddProps = {
  accounts: [
    { id: 1, name: 'Chequing' },
    { id: 2, name: 'Pocket money' },
  ],
  categories: [category(1, 'Fees'), category(2, 'Bank Fees', 1), category(3, 'Groceries')],
  people: [{ id: 4, name: 'Alex' }],
  today: '2026-03-10',
  defaultAccountId: 2,
};

const field = (name: string | RegExp) => screen.getByLabelText<HTMLInputElement>(name);
const type = (name: string | RegExp, value: string) => fireEvent.change(field(name), { target: { value } });
const add = () => fireEvent.click(screen.getByRole('button', { name: 'Add' }));
const sent = (call = 0) => Object.fromEntries((answer.mock.calls[call]?.[1] as FormData).entries());

describe('QuickAddTransaction', () => {
  it('starts on the account used last, or cash the first time, and on today', () => {
    const { unmount } = render(<QuickAddTransaction {...props} />);
    expect(field('Account').value).toBe('2');
    expect(field('Date').value).toBe('2026-03-10');
    expect(within(field('Account')).getAllByRole('option').map((one) => one.textContent)).toEqual(['My cash', 'Chequing', 'Pocket money']);
    unmount();
    render(<QuickAddTransaction {...props} defaultAccountId={null} />);
    expect(field('Account').value).toBe('cash');
  });

  it('sends everything, and a plus in front of the amount is money in', async () => {
    const onAdded = vi.fn();
    render(<QuickAddTransaction {...props} onAdded={onAdded} />);
    expect(within(field('Category')).getByRole('group', { name: 'Fees' }).textContent).toContain('Bank Fees');
    type('Store or name', 'Farm stand');
    type(/^Amount/, '12.50');
    type('Category', '3');
    type('Person', '4');
    type('Note', 'plums');
    add();
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith({ name: 'Farm stand', rowId: 7 }));
    expect(sent()).toEqual({
      description: 'Farm stand',
      amount: '12.50',
      date: '2026-03-10',
      accountId: '2',
      categoryId: '3',
      attributedUserId: '4',
      notes: 'plums',
      direction: 'spend',
    });
    type(/^Amount/, '+12.50');
    add();
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
    expect(sent(1).direction).toBe('income');
  });

  it('a refusal keeps what was typed', async () => {
    answer.mockResolvedValue({ error: 'Amount is not a number.' });
    render(<QuickAddTransaction {...props} />);
    type('Store or name', 'Farm stand');
    type(/^Amount/, 'twelve');
    type('Category', '3');
    add();
    await screen.findByText('Amount is not a number.');
    expect([field('Store or name').value, field(/^Amount/).value, field('Category').value]).toEqual(['Farm stand', 'twelve', '3']);
  });

  it('on its own it says what was added and is ready for the next one', async () => {
    render(<QuickAddTransaction {...props} />);
    type('Store or name', 'Farm stand');
    type(/^Amount/, '12.50');
    type('Category', '3');
    add();
    await screen.findByText('Farm stand added.');
    await waitFor(() =>
      expect([field('Store or name').value, field(/^Amount/).value, field('Category').value]).toEqual(['', '', '']),
    );
  });

  it('has a Cancel only where there is something to go back to', () => {
    const onCancel = vi.fn();
    const { rerender } = render(<QuickAddTransaction {...props} />);
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    rerender(<QuickAddTransaction {...props} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalled();
  });
});
