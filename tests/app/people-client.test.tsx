// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  createPersonAction,
  createUserAction,
  renamePersonAction,
  resetMfaAction,
  resetPasswordAction,
  setActiveAction,
  setCanSignInAction,
  setVisibilityAction,
} from '@/app/(app)/settings/users/actions';
import { PeopleClient } from '@/app/(app)/settings/users/people-client';
import type { UserRecord } from '@/lib/auth/users';

vi.mock('@/app/(app)/settings/users/actions', () => ({
  createUserAction: vi.fn(async () => ({ message: 'Riley added.' })),
  createPersonAction: vi.fn(async () => ({ message: 'Riley added.' })),
  renamePersonAction: vi.fn(async () => ({ message: 'Saved.' })),
  setActiveAction: vi.fn(async () => ({ message: 'Sam is deactivated and signed out.' })),
  setVisibilityAction: vi.fn(async () => ({})),
  resetPasswordAction: vi.fn(async () => ({ message: 'Password changed.' })),
  resetMfaAction: vi.fn(async () => ({ message: 'Two-step sign-in is off for them.' })),
  setCanSignInAction: vi.fn(async () => ({})),
}));

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

function person(over: Partial<UserRecord> = {}): UserRecord {
  return {
    id: 7,
    name: 'Sam',
    username: 'sam',
    role: 'member',
    totpEnabled: false,
    isActive: true,
    mustChangePassword: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    visibility: 'household',
    canSignIn: true,
    lastAccountId: null,
    ...over,
  };
}

const show = (...people: UserRecord[]) => render(<PeopleClient people={people} />);
const sentTo = (action: unknown) =>
  Object.fromEntries(vi.mocked(action as (previous: object, formData: FormData) => unknown).mock.calls[0][1]);

function choose(item: string) {
  fireEvent.click(screen.getByRole('button', { name: 'More for Sam' }));
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
}

describe('People: the list', () => {
  it('says in one line what each person is and may see', () => {
    show(
      person({ id: 1, name: 'Alex', role: 'admin', totpEnabled: true }),
      person({ id: 2, name: 'Sam', visibility: 'self' }),
      person({ id: 3, name: 'Riley', canSignIn: false }),
      person({ id: 4, name: 'Jo', isActive: false }),
    );
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      'AlexAdmin · Sees everything · Two-step sign-in onMore',
      'SamMember · Sees only their own transactionsMore',
      'RileyDoes not sign inMore',
      'JoDeactivatedMore',
    ]);
  });
});

describe('People: the menu', () => {
  it('is Edit, then Deactivate', () => {
    show(person());
    fireEvent.click(screen.getByRole('button', { name: 'More for Sam' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Edit…', 'Deactivate…']);
  });

  it('asks before it signs somebody out, naming them, and does it once told', async () => {
    show(person());
    choose('Deactivate…');
    const dialog = screen.getByRole('dialog', { name: /Deactivate Sam\?/ });
    expect(dialog.textContent).toContain('signed out everywhere and cannot sign in');
    expect(setActiveAction).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sentTo(setActiveAction)).toEqual({ userId: '7', active: '0' });
    expect(screen.getByRole('status').textContent).toContain('Sam is deactivated');
  });

  it('Cancel changes nothing', () => {
    show(person());
    choose('Deactivate…');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(setActiveAction).not.toHaveBeenCalled();
  });

  it('brings a deactivated person back with one tap', async () => {
    show(person({ isActive: false }));
    choose('Activate again');
    await waitFor(() => expect(setActiveAction).toHaveBeenCalled());
    expect(sentTo(setActiveAction)).toEqual({ userId: '7', active: '1' });
  });
});

describe('People: Edit', () => {
  it('saves each control on its own, for that person', async () => {
    show(person());
    choose('Edit…');
    const name = screen.getByLabelText('Name');
    fireEvent.change(name, { target: { value: 'Samuel' } });
    fireEvent.blur(name);
    await waitFor(() => expect(sentTo(renamePersonAction)).toEqual({ userId: '7', name: 'Samuel' }));

    fireEvent.change(screen.getByLabelText('Sees'), { target: { value: 'self' } });
    await waitFor(() => expect(sentTo(setVisibilityAction)).toEqual({ userId: '7', visibility: 'self' }));

    fireEvent.click(screen.getByLabelText('Can sign in'));
    await waitFor(() => expect(sentTo(setCanSignInAction)).toEqual({ userId: '7' }));
  });

  it('shows the server’s refusal beside the control', async () => {
    vi.mocked(setVisibilityAction).mockResolvedValueOnce({ error: 'Make them a member first.' });
    show(person({ role: 'admin' }));
    choose('Edit…');
    fireEvent.change(screen.getByLabelText('Sees'), { target: { value: 'self' } });
    expect((await screen.findByRole('alert')).textContent).toContain('Make them a member first.');
    expect((screen.getByLabelText('Sees') as HTMLSelectElement).value).toBe('household');
  });

  it('sets a new password, and says they are signed out', async () => {
    show(person());
    choose('Edit…');
    fireEvent.click(screen.getByText('They forgot their password'));
    expect(screen.getByText(/signed out everywhere, and choose their own/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'a long enough one' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    await waitFor(() => expect(sentTo(resetPasswordAction)).toEqual({ userId: '7', password: 'a long enough one' }));
    expect(await screen.findByText('Password changed.')).toBeTruthy();
  });

  it('turns off two-step sign-in, offered only to somebody who has it', async () => {
    const { unmount } = show(person());
    choose('Edit…');
    expect(screen.queryByText('They lost the phone with their codes')).toBeNull();
    unmount();

    show(person({ totpEnabled: true }));
    choose('Edit…');
    fireEvent.click(screen.getByText('They lost the phone with their codes'));
    expect(screen.getByText(/with only a password until they set it up again/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Turn off two-step sign-in' }));
    await waitFor(() => expect(sentTo(resetMfaAction)).toEqual({ userId: '7' }));
  });
});

describe('People: adding someone', () => {
  const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

  it('asks for a first password and a role when they will sign in', async () => {
    show(person());
    fireEvent.click(screen.getByRole('button', { name: 'Add someone' }));
    fill('Name', 'Riley');
    fill('Username', 'riley');
    fill('First password', 'a long enough one');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(createUserAction).toHaveBeenCalled());
    expect(sentTo(createUserAction)).toMatchObject({ name: 'Riley', username: 'riley', password: 'a long enough one', role: 'member' });
    expect(createPersonAction).not.toHaveBeenCalled();
  });

  it('asks for neither when they will not', async () => {
    show(person());
    fireEvent.click(screen.getByRole('button', { name: 'Add someone' }));
    fill('Name', 'Riley');
    fill('Username', 'riley');
    fireEvent.click(screen.getByLabelText('They will sign in'));
    expect(screen.queryByLabelText('First password')).toBeNull();
    expect(screen.queryByLabelText('Role')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(createPersonAction).toHaveBeenCalled());
    expect(sentTo(createPersonAction)).toEqual({ name: 'Riley', username: 'riley' });
    expect(createUserAction).not.toHaveBeenCalled();
  });
});
