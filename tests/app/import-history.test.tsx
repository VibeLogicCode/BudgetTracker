// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportHistoryRow } from '@/lib/import/commit';

/** Past imports, and taking one back out. */
const loadMore = vi.hoisted(() => vi.fn());
vi.mock('@/app/(app)/import/actions', () => ({ loadImportHistoryAction: loadMore }));

import { ImportHistory } from '@/app/(app)/import/history';

const row = (over: Partial<ImportHistoryRow> = {}): ImportHistoryRow => ({
  id: 40,
  accountId: 1,
  accountName: 'Visa',
  profileId: 1,
  filename: 'visa-nov.csv',
  importedBy: 1,
  importedByName: 'Alex',
  rowsAdded: 62,
  rowsDuplicate: 3,
  rowsError: 0,
  createdAt: '2026-12-02T02:30:00.000Z',
  ...over,
});
const update = (id: number, over: Partial<ImportHistoryRow> = {}) =>
  row({ id, filename: `simplefin 2026-12-02 0${id % 10}:00`, rowsAdded: 0, rowsDuplicate: 4, ...over });

const undone = vi.fn();
let answers: { status?: number; body: unknown }[];
let sent: unknown[];
beforeEach(() => {
  answers = [];
  sent = [];
  undone.mockClear();
  loadMore.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(init.body as string));
      const { status = 200, body } = answers.shift()!;
      return { ok: status < 400, status, json: async () => body } as Response;
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = (rows: ImportHistoryRow[], hasMore = false) =>
  render(<ImportHistory rows={rows} hasMore={hasMore} tz="America/Toronto" onUndone={undone} />);
const click = async (name: string | RegExp) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
};

describe('import history', () => {
  it('says what each import brought, when, and by whom, in the household’s own time', () => {
    show([row({ rowsError: 1 })]);
    expect(screen.getByText('Visa, 62 added, 3 already here, 1 could not be read')).toBeTruthy();
    // 02:30 UTC on Dec 2 is still the evening of Dec 1 at home.
    expect(screen.getByText(/2026-12-01 21:30.*, Alex/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'See them from visa-nov.csv' }).getAttribute('href')).toContain('import=40');
  });

  it('shows no link for an import that added nothing', () => {
    show([row({ rowsAdded: 0 })]);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('says so when there is none yet', () => {
    show([]);
    expect(screen.getByText('Nothing has been imported yet.')).toBeTruthy();
  });

  it('folds bank updates that brought nothing, and only those', async () => {
    show([update(39), update(38), row({ id: 37 }), update(36), update(35, { rowsError: 2 }), update(34, { rowsAdded: 1 })]);
    // The lone quiet one, the one with errors and the one with news stay in sight.
    expect(screen.getAllByRole('button', { name: /^Undo/ })).toHaveLength(4);
    await click('2 bank updates with nothing new');
    expect(screen.getAllByRole('button', { name: /^Undo/ })).toHaveLength(6);
  });

  it('loads older ones after the oldest on screen, and keeps them in order', async () => {
    loadMore.mockResolvedValue({ rows: [row({ id: 12, filename: 'old.csv' })], hasMore: false });
    show([row({ id: 40 }), row({ id: 39, filename: 'visa-oct.csv' })], true);
    await click('Show more');
    expect(loadMore).toHaveBeenCalledWith(39);
    expect(screen.getAllByRole('listitem').map((item) => within(item).getByText(/\.csv$/, { selector: 'p' }).textContent)).toEqual([
      'visa-nov.csv',
      'visa-oct.csv',
      'old.csv',
    ]);
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('says so when older ones cannot be loaded, and can be asked again', async () => {
    loadMore.mockRejectedValue(new Error('offline'));
    show([row()], true);
    await click('Show more');
    expect(screen.getByRole('alert')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Show more' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows an import made since the page was opened', () => {
    const { rerender } = show([row()]);
    rerender(<ImportHistory rows={[row({ id: 41, filename: 'new.csv' }), row()]} hasMore={false} tz="America/Toronto" onUndone={undone} />);
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });
});

describe('undoing an import', () => {
  const NOTHING = { splitRows: 0, notedRows: 0, manualCategories: 0, renamedRows: 0, itemLinks: 0, loanPayments: 0, installments: 0, snapshots: 0, heldRows: 0 };

  it('says everything that goes with it, and changes nothing until it is confirmed', async () => {
    show([row()]);
    answers = [
      {
        body: {
          willDelete: 60,
          willKeep: 2,
          alsoRemoved: { splitRows: 1, notedRows: 2, manualCategories: 3, renamedRows: 1, itemLinks: 1, loanPayments: 1, installments: 2, snapshots: 1, heldRows: 1 },
        },
      },
    ];
    await click(/^Undo the import/);
    expect(sent).toEqual([{ importId: 40 }]);
    expect(screen.getByText('Take 60 transactions out again? 2 stay because another import has them too.')).toBeTruthy();
    for (const line of [
      '1 split goes too',
      '2 notes go too',
      '3 categories set by hand go too',
      '1 renamed transaction goes too',
      '1 receipt or warranty loses its purchase',
      '1 loan payment is taken back',
      '2 bills are unpaid again',
      '1 account balance goes too',
      '1 possible duplicate leaves Review',
    ]) {
      expect(screen.getByText(line)).toBeTruthy();
    }
    expect(document.activeElement?.textContent).toBe('Keep them');

    await click('Keep them');
    expect(sent).toHaveLength(1);
    expect(document.activeElement?.textContent).toMatch(/^Undo/);
  });

  it('takes it out, says so, and tells the page', async () => {
    show([row(), row({ id: 39, filename: 'visa-oct.csv' })]);
    answers = [{ body: { willDelete: 62, willKeep: 0, alsoRemoved: NOTHING } }, { body: { deleted: 62, kept: 0 } }];
    await click('Undo the import of visa-nov.csv');
    await click('Undo this import');
    expect(sent.at(-1)).toEqual({ importId: 40, confirm: true });
    expect(screen.getByRole('status').textContent).toBe('62 transactions taken out.');
    expect(screen.queryByText('visa-nov.csv')).toBeNull();
    expect(undone).toHaveBeenCalledWith(40);
  });

  it('keeps the import on the list when the undo fails', async () => {
    show([row()]);
    answers = [{ body: { willDelete: 62, willKeep: 0, alsoRemoved: NOTHING } }, { status: 404, body: { error: 'That import no longer exists.' } }];
    await click(/^Undo the import/);
    await click('Undo this import');
    expect(screen.getByRole('alert').textContent).toBe('That import no longer exists.');
    expect(screen.getByText('visa-nov.csv')).toBeTruthy();
    expect(undone).not.toHaveBeenCalled();
  });
});
