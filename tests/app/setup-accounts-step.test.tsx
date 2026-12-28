// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLACES } from '@/lib/places';

/** Second step of the first run: the accounts, on the way to the first statements. */
vi.mock('@/app/(auth)/setup/accounts/actions', () => ({ saveSetupAccountsAction: vi.fn(async () => ({})) }));

import { AccountsStep } from '@/app/(auth)/setup/accounts/accounts-step';

afterEach(cleanup);
const posted = () => JSON.parse((document.querySelector('input[name="accounts"]') as HTMLInputElement).value) as unknown[];

describe('adding the first accounts', () => {
  it('posts the lines that were filled in, each Shared unless somebody is named', () => {
    render(<AccountsStep admin={{ id: 1, name: 'Alex' }} />);
    fireEvent.change(screen.getByLabelText('Account 1 name'), { target: { value: 'Main chequing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add another' }));
    fireEvent.change(screen.getByLabelText('Account 2 name'), { target: { value: 'Visa' } });
    fireEvent.change(screen.getByLabelText('Account 2 type'), { target: { value: 'credit' } });
    fireEvent.change(screen.getByLabelText('Account 2 person'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add another' }));

    expect((screen.getByLabelText('Account 1 person') as HTMLSelectElement).selectedOptions[0].textContent).toBe('Shared');
    expect(posted()).toEqual([
      { name: 'Main chequing', type: 'chequing', owner: '' },
      { name: 'Visa', type: 'credit', owner: '1' },
    ]);
    expect(screen.getByRole('button', { name: 'Add 2 accounts' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove account 2' }));
    expect(screen.getByRole('button', { name: 'Add 1 account' })).toBeTruthy();
  });

  it('can be skipped, to Home', () => {
    render(<AccountsStep admin={{ id: 1, name: 'Alex' }} />);
    expect(screen.getByRole('link', { name: 'Skip for now' }).getAttribute('href')).toBe(PLACES.home.href);
  });
});
