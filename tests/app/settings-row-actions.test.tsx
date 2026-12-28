// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FormDialog, useRowActions, type FormAction } from '@/app/(app)/settings/row-actions';

afterEach(() => cleanup());

function Page({ change, undo }: { change: FormAction; undo?: FormAction }) {
  const actions = useRowActions(undo);
  return (
    <>
      {actions.errorLine}
      <button type="button" onClick={() => actions.run(change, { rowId: 4 })}>
        Hide
      </button>
      {actions.note}
    </>
  );
}

describe('useRowActions', () => {
  it('offers Undo when the change can be taken back, and sends back what it answered with', async () => {
    const change = vi.fn<FormAction>().mockResolvedValue({ message: 'Hidden.', undo: '31' });
    const undo = vi.fn<FormAction>().mockResolvedValue({ message: 'Undone.' });
    render(<Page change={change} undo={undo} />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await screen.findByText('Undone.');
    expect(Object.fromEntries(change.mock.calls[0]![1])).toEqual({ rowId: '4' });
    expect(Object.fromEntries(undo.mock.calls[0]![1])).toEqual({ undo: '31' });
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('offers OK when there is nothing to take back', async () => {
    render(<Page change={vi.fn<FormAction>().mockResolvedValue({ message: 'Hidden.' })} undo={vi.fn<FormAction>()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    await waitFor(() => expect(screen.queryByText('Hidden.')).toBeNull());
  });

  it('says why a change was refused, and that a lost one was not saved', async () => {
    const change = vi.fn<FormAction>().mockResolvedValueOnce({ error: 'Not allowed.' }).mockRejectedValueOnce(new Error('offline'));
    render(<Page change={change} />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    await screen.findByText('Not allowed.');
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    await waitFor(() => expect(screen.queryByText('Not allowed.')).toBeNull());
    expect(screen.getByRole('alert').textContent).not.toBe('');
  });
});

describe('FormDialog', () => {
  it('stays open with everything typed when it is refused, and closes once it goes through', async () => {
    const action = vi.fn<FormAction>().mockResolvedValueOnce({ error: 'That name is taken.' }).mockResolvedValueOnce({ message: 'Saved.', undo: '8' });
    const onClose = vi.fn();
    const onDone = vi.fn();
    render(
      <FormDialog dialogId="name" title="Edit name" action={action} fields={{ rowId: 4 }} onClose={onClose} onDone={onDone}>
        <input aria-label="Name" name="name" defaultValue="Chequing" />
        <input aria-label="Also past" name="past" type="checkbox" value="1" />
      </FormDialog>,
    );
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Joint' } });
    fireEvent.click(screen.getByLabelText('Also past'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('That name is taken.');
    expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('Joint');
    expect(screen.getByLabelText<HTMLInputElement>('Also past').checked).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onDone).toHaveBeenCalledWith('Saved.', '8');
    expect(Object.fromEntries(action.mock.calls[1]![1])).toEqual({ rowId: '4', name: 'Joint', past: '1' });
  });
});
