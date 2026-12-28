// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { deleteProfileAction, saveProfileMappingAction, setProfileActiveAction } from '@/app/(app)/settings/formats/actions';
import { FormatsClient, type BankFormat } from '@/app/(app)/settings/formats/formats-client';
import { getBuiltinPreset } from '@/lib/import/presets';
import { PLACES } from '@/lib/places';

vi.mock('@/app/(app)/settings/formats/actions', () => ({
  saveProfileMappingAction: vi.fn(async () => ({ message: 'Saved.' })),
  deleteProfileAction: vi.fn(async () => ({ message: 'Format deleted.' })),
  setProfileActiveAction: vi.fn(async () => ({ message: 'Done.' })),
}));

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

function format(over: Partial<BankFormat> = {}): BankFormat {
  return {
    id: 1,
    name: 'Corner Bank Chequing',
    institution: 'Corner Bank',
    isBuiltin: false,
    mapping: getBuiltinPreset('TD Visa'),
    mappingError: null,
    isActive: true,
    usage: { accounts: 0, imports: 0 },
    ...over,
  };
}

const sentTo = (action: unknown) =>
  Object.fromEntries(vi.mocked(action as (previous: object, formData: FormData) => unknown).mock.calls[0][1]);

function openMenu() {
  fireEvent.click(screen.getByRole('button', { name: 'More for Corner Bank Chequing' }));
  return screen.getAllByRole('menuitem').map((item) => item.textContent);
}

const pick = (item: string) => fireEvent.click(screen.getByRole('menuitem', { name: item }));

describe('Bank file formats', () => {
  it('says where the first one comes from when there is none', () => {
    render(<FormatsClient formats={[]} />);
    expect(screen.getByText('No formats yet')).toBeTruthy();
    expect(screen.getByText('One is saved the first time you add a file from a bank.')).toBeTruthy();
    expect(screen.getByRole('link', { name: PLACES.import.label }).getAttribute('href')).toBe(PLACES.import.href);
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('says whether a format is off, whose it is and who uses it', () => {
    render(<FormatsClient formats={[format({ isActive: false, isBuiltin: true, usage: { accounts: 2, imports: 5 } })]} />);
    expect(screen.getByText('Off · Corner Bank · Came with the app · Used by 2 accounts')).toBeTruthy();
  });

  it('puts Delete last, and only on a format of your own', () => {
    const { unmount } = render(<FormatsClient formats={[format()]} />);
    expect(openMenu()).toEqual(['Edit…', 'Turn off', 'Delete…']);
    unmount();
    render(<FormatsClient formats={[format({ isBuiltin: true })]} />);
    expect(openMenu()).toEqual(['Edit…', 'Turn off']);
  });

  it('turns an unused format off, or one back on, with one tap', async () => {
    const { unmount } = render(<FormatsClient formats={[format({ id: 3, isBuiltin: true })]} />);
    openMenu();
    pick('Turn off');
    await waitFor(() => expect(setProfileActiveAction).toHaveBeenCalled());
    expect(sentTo(setProfileActiveAction)).toEqual({ profileId: '3', isActive: '0' });
    unmount();

    vi.mocked(setProfileActiveAction).mockClear();
    render(<FormatsClient formats={[format({ id: 7, isActive: false })]} />);
    openMenu();
    pick('Turn on');
    await waitFor(() => expect(setProfileActiveAction).toHaveBeenCalled());
    expect(sentTo(setProfileActiveAction)).toEqual({ profileId: '7', isActive: '1' });
  });

  it('asks first, with the real count, when accounts use the format', async () => {
    render(<FormatsClient formats={[format({ id: 4, usage: { accounts: 2, imports: 0 } })]} />);
    openMenu();
    pick('Turn off…');
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('2 accounts use it');
    expect(setProfileActiveAction).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(setProfileActiveAction).toHaveBeenCalled());
    expect(sentTo(setProfileActiveAction)).toEqual({ profileId: '4', isActive: '0' });
  });

  it('changes nothing when the question is cancelled', () => {
    render(<FormatsClient formats={[format({ usage: { accounts: 1, imports: 0 } })]} />);
    openMenu();
    pick('Turn off…');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(setProfileActiveAction).not.toHaveBeenCalled();
  });

  it('says what deleting would do before it is done', async () => {
    render(<FormatsClient formats={[format({ id: 5, usage: { accounts: 1, imports: 3 } })]} />);
    openMenu();
    pick('Delete…');
    const dialog = screen.getByRole('dialog', { name: /Delete Corner Bank Chequing\?/ });
    expect(dialog.textContent).toContain('1 account will need another format, and 3 past imports');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(sentTo(deleteProfileAction)).toEqual({ profileId: '5' }));
  });

  it('offers no Edit for a format whose columns cannot be read, and says what to do', () => {
    render(<FormatsClient formats={[format({ mapping: null, mappingError: 'bad date column' })]} />);
    expect(screen.getByText(/can no longer be read \(bad date column\)/).textContent).toContain('Delete it and set the bank up again.');
    expect(openMenu()).toEqual(['Turn off', 'Delete…']);
  });

  it('saves the edited columns, and says a format of the app becomes a copy', async () => {
    render(<FormatsClient formats={[format({ id: 8, isBuiltin: true })]} />);
    openMenu();
    pick('Edit…');
    const dialog = screen.getByRole('dialog', { name: /Edit Corner Bank Chequing/ });
    expect(dialog.textContent).toContain('saved as a copy');
    fireEvent.change(within(dialog).getByLabelText('Date column'), { target: { value: '4' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveProfileMappingAction).toHaveBeenCalled());
    const sent = sentTo(saveProfileMappingAction);
    expect(sent.profileId).toBe('8');
    expect(JSON.parse(String(sent.mapping))).toEqual({ ...getBuiltinPreset('TD Visa'), dateCol: 4 });
  });
});
