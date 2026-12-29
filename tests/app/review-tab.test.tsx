// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { UNDO_STALE_ERROR } from '@/lib/changes';
import type { ReviewRow } from '@/lib/review';
import type { TransferPair } from '@/lib/transfer-pairs';
import type { HeldRow, RecentChange, ReviewData, ReviewLine } from '@/app/(app)/transactions/review/types';

const actions = vi.hoisted(() => ({
  file: vi.fn(),
  undo: vi.fn(),
  person: vi.fn(),
  next: vi.fn(),
  answers: vi.fn(),
  recent: vi.fn(),
  confirmPair: vi.fn(),
  dismissPair: vi.fn(),
  keepBoth: vi.fn(),
  dropOne: vi.fn(),
  undoNo: vi.fn(),
  undoKeep: vi.fn(),
  undoDrop: vi.fn(),
  loadPanel: vi.fn(),
  saved: vi.fn(),
}));
vi.mock('@/app/(app)/transactions/review/review-actions', () => ({
  fileReviewAction: actions.file,
  undoReviewAction: actions.undo,
  setReviewPersonAction: actions.person,
  setReviewNextTimeAction: actions.next,
  storeAnswersAction: actions.answers,
  recentChangesAction: actions.recent,
  undoNotATransferAction: actions.undoNo,
  undoKeepBothAction: actions.undoKeep,
  undoDeleteOneAction: actions.undoDrop,
}));
vi.mock('@/app/(app)/transactions/transfer-pair-actions', () => ({
  confirmTransferPairAction: actions.confirmPair,
  dismissTransferPairAction: actions.dismissPair,
}));
vi.mock('@/app/(app)/transactions/actions', () => ({
  keepPossibleDuplicateAction: actions.keepBoth,
  dismissPossibleDuplicateAction: actions.dropOne,
}));
vi.mock('@/app/(app)/transactions/row-actions', () => ({ loadPanelAction: actions.loadPanel }));
vi.mock('@/app/(app)/transactions/transaction-panel', () => ({
  TransactionPanel: ({ rowId, onChanged, onClose }: { rowId: number; onChanged: (...saved: unknown[]) => void; onClose: () => void }) => (
    <aside aria-label="Panel">
      Purchase {rowId}
      <button type="button" onClick={() => onChanged(...(actions.saved() ?? []))}>
        Panel saved
      </button>
      <button type="button" onClick={onClose}>
        Close panel
      </button>
    </aside>
  ),
}));

import { ReviewTab } from '@/app/(app)/transactions/review/review-tab';

const ALEX = 1;
const SAM = 2;
const people = [
  { id: ALEX, name: 'Alex' },
  { id: SAM, name: 'Sam' },
];
const [GROCERIES, RESTAURANTS, SHOPPING, COFFEE] = [10, 11, 12, 13];
const categories = [
  { id: GROCERIES, name: 'Groceries', parentId: null, sortOrder: 1, isArchived: false },
  { id: RESTAURANTS, name: 'Restaurants', parentId: null, sortOrder: 2, isArchived: false },
  { id: COFFEE, name: 'Coffee', parentId: RESTAURANTS, sortOrder: 3, isArchived: false },
  { id: SHOPPING, name: 'Shopping', parentId: null, sortOrder: 4, isArchived: false },
];
const READ_AT = '2026-03-10T14:00:00.000Z';
const FILED_AT = '2026-03-10T14:01:00.000Z';
const READ_AGAIN_AT = '2026-03-10T14:01:01.000Z';
const UNDONE_AT = '2026-03-10T14:02:00.000Z';
const READ_LAST_AT = '2026-03-10T14:02:01.000Z';

let nextId = 1;
const row = (over: Partial<ReviewRow> = {}): ReviewRow => ({
  id: nextId++,
  date: '2026-03-09',
  amountCents: -1250,
  account: 'Chequing',
  bankText: 'BANK TEXT',
  personId: null,
  categoryId: null,
  ...over,
});
function line(name: string, over: Partial<ReviewLine> = {}, rows: ReviewRow[] = [row()]): ReviewLine {
  return {
    key: name,
    name,
    why: 'new',
    rows,
    totalCents: rows.reduce((sum, one) => sum + one.amountCents, 0),
    categoryId: RESTAURANTS,
    matchedText: null,
    memory: { key: name, name, nextTime: { mode: 'unset' }, usual: [], switchedFrom: null },
    ...over,
  };
}
const asking = (name: string, rows: ReviewRow[], usual = [GROCERIES, SHOPPING]): ReviewLine =>
  line(
    name,
    {
      why: 'asks',
      categoryId: null,
      memory: { key: name, name, nextTime: { mode: 'ask' }, usual: usual.map((categoryId) => ({ categoryId, count: 3 })), switchedFrom: null },
    },
    rows,
  );
const data = (over: Partial<ReviewData> = {}): ReviewData => ({ at: READ_AT, today: '2026-03-10', check: [], ask: [], pairs: [], held: [], ...over });

const show = (over: Partial<ReviewData>) => {
  const view = render(<ReviewTab data={data(over)} people={people} categories={categories} />);
  return { ...view, reread: (again: Partial<ReviewData>) => view.rerender(<ReviewTab data={data({ at: READ_AGAIN_AT, ...again })} people={people} categories={categories} />) };
};
const press = async (name: string | RegExp) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));
const pick = async (name: string | RegExp, value: string | number) =>
  act(async () => void fireEvent.change(screen.getByRole('combobox', { name }), { target: { value: String(value) } }));
const chosen = (name: string | RegExp) => {
  const select = screen.getByRole('combobox', { name }) as HTMLSelectElement;
  return select.options[select.selectedIndex]?.text;
};
const tick = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
const spoken = () =>
  screen
    .getAllByRole('status')
    .map((region) => region.textContent)
    .filter(Boolean);
/** What was sent, once: the items of the one filing request. */
const sent = () => {
  expect(actions.file).toHaveBeenCalledTimes(1);
  return actions.file.mock.calls[0]?.[0].items;
};

/** The server files everything it is given, one change for each item. */
function filesAll() {
  let changeId = 100;
  actions.file.mockImplementation(async ({ items }: { items: { rowIds: number[] }[] }) => ({
    at: FILED_AT,
    changes: items.map((item) => ({ changeId: changeId++, rowIds: item.rowIds })).reverse(),
    filed: items.reduce((sum, item) => sum + item.rowIds.length, 0),
    stores: items.length,
    skipped: 0,
  }));
}

beforeEach(() => {
  nextId = 1;
  filesAll();
  actions.answers.mockReset().mockResolvedValue({ nextTimes: {} });
  // Every change asked for is taken back, one purchase each, and nothing else with it.
  actions.undo.mockReset().mockImplementation(async ({ changeIds }: { changeIds: number[] }) => ({ at: FILED_AT, undone: changeIds, back: changeIds.length }));
  for (const action of [actions.person, actions.next, actions.confirmPair, actions.dismissPair, actions.keepBoth, actions.dropOne]) {
    action.mockReset().mockResolvedValue({ at: FILED_AT });
  }
  actions.saved.mockReset();
  for (const action of [actions.undoNo, actions.undoKeep, actions.undoDrop]) action.mockReset().mockResolvedValue({ at: UNDONE_AT });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('the list to check', () => {
  it('has one line per store with its reason, total and three answers', () => {
    show({
      check: [
        line('Corner Bistro', { matchedText: 'BISTRO' }, [row({ amountCents: -3100, personId: SAM }), row({ amountCents: -1900, personId: SAM })]),
        line('Bean Barn', { why: 'suggested', categoryId: COFFEE }),
        line('North Kiosk', { why: 'none', categoryId: null }),
        line('Lake Outfitters', { why: 'none', categoryId: SHOPPING, byAi: true }),
      ],
    });
    expect(screen.getByRole('heading', { name: 'Check and accept' })).toBeDefined();
    expect(screen.getByText(/^5 purchases from 4 stores\..* 1 still needs a category\.$/)).toBeDefined();
    const [first, second, third, fourth] = screen.getAllByRole('listitem');
    expect(first?.textContent).toContain('New store, 2 purchases, matched “BISTRO”');
    expect(first?.textContent).toContain('−$50.00');
    expect(second?.textContent).toContain('Seen before, Mar 9');
    expect(third?.textContent).toContain('No suggestion');
    expect(fourth?.textContent).toContain('Suggested by local AI');
    expect([chosen('Category for Corner Bistro'), chosen('Person for Corner Bistro'), chosen('Next time for Corner Bistro')]).toEqual([
      'Restaurants',
      'Sam',
      'File as Restaurants',
    ]);
    expect([chosen('Category for North Kiosk'), tick('Include North Kiosk').checked, tick('Include North Kiosk').disabled]).toEqual(['Choose category', false, true]);
    expect(tick('Include Lake Outfitters').checked).toBe(true);
  });

  it('counts the purchases of ticked stores, and picking a category ticks the store', async () => {
    show({ check: [line('Corner Bistro', {}, [row(), row(), row()]), line('Bean Barn'), line('North Kiosk', { categoryId: null })] });
    expect(screen.getByRole('button', { name: 'Accept 4' })).toBeDefined();
    fireEvent.click(tick('Include Corner Bistro'));
    expect(screen.getByRole('button', { name: 'Accept 1' })).toBeDefined();
    await pick('Category for North Kiosk', GROCERIES);
    expect(tick('Include North Kiosk').checked).toBe(true);
    expect(screen.getByRole('button', { name: 'Accept 2' })).toBeDefined();
    expect(actions.file).not.toHaveBeenCalled();
  });

  it('ticks and unticks everything that can be, and leaves the rest alone', async () => {
    show({ check: [line('Corner Bistro'), line('Bean Barn'), line('North Kiosk', { categoryId: null })] });
    const all = tick('Include all');
    expect(all.checked).toBe(true);
    fireEvent.click(all);
    expect([tick('Include Corner Bistro').checked, tick('Include Bean Barn').checked]).toEqual([false, false]);
    expect(screen.getByRole('button', { name: 'Accept' }).getAttribute('aria-disabled')).toBe('true');
    await press('Accept');
    expect(actions.file).not.toHaveBeenCalled();
    fireEvent.click(tick('Include Bean Barn'));
    expect(all.indeterminate).toBe(true);
    fireEvent.click(all);
    expect([tick('Include Corner Bistro').checked, tick('Include North Kiosk').checked]).toEqual([true, false]);
  });

  it('sends one request with every store’s own answers', async () => {
    const nameless = row({ bankText: 'NO NAME' });
    show({
      check: [
        line('Corner Bistro', {}, [row({ personId: ALEX }), row({ personId: SAM })]),
        line('Bean Barn'),
        line('North Kiosk', { categoryId: null }),
        line('Lake Outfitters'),
        line('NO NAME', { key: `row:${nameless.id}`, categoryId: SHOPPING }, [nameless]),
      ],
    });
    expect(chosen('Person for Corner Bistro')).toBe('Different people');
    expect(screen.queryByRole('combobox', { name: 'Next time for NO NAME' })).toBeNull();
    await pick('Category for Bean Barn', COFFEE);
    await pick('Person for Bean Barn', SAM);
    await pick('Next time for Bean Barn', 'ask');
    await pick('Person for Lake Outfitters', '');
    await press('Accept 5');
    expect(sent()).toEqual([
      { rowIds: [2, 3], categoryId: RESTAURANTS, nextTime: 'file' },
      { rowIds: [4], categoryId: COFFEE, personId: SAM, nextTime: 'ask' },
      { rowIds: [6], categoryId: RESTAURANTS, personId: null, nextTime: 'file' },
      { rowIds: [nameless.id], categoryId: SHOPPING, nextTime: 'keep' },
    ]);
  });

  it('opens a store to show its purchases, and a purchase beside the list', async () => {
    show({ check: [line('Corner Bistro', {}, [row({ amountCents: -3100 }), row({ amountCents: -1900, date: '2026-03-02' })])] });
    const store = screen.getByRole('button', { name: /^Corner Bistro/ });
    expect(store.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(store);
    expect(store.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Mar 2 −$19.00 Edit' }));
    expect(screen.getByRole('complementary', { name: 'Panel' }).textContent).toContain('Purchase 2');
  });

  it('keeps every choice when the request fails or is refused', async () => {
    show({ check: [line('Corner Bistro'), line('Bean Barn')] });
    await pick('Category for Corner Bistro', SHOPPING);
    fireEvent.click(tick('Include Bean Barn'));
    actions.file.mockRejectedValueOnce(new Error('offline'));
    await press('Accept 1');
    expect(screen.getByRole('alert').textContent).toContain('That was not saved.');
    actions.file.mockResolvedValueOnce({ error: 'That category is archived.' });
    await press('Accept 1');
    expect(screen.getByRole('alert').textContent).toContain('That category is archived.');
    expect([chosen('Category for Corner Bistro'), tick('Include Bean Barn').checked]).toEqual(['Shopping', false]);
    await press('Accept 1');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/as Shopping/, { selector: 'p' })).toBeDefined();
  });

  it('files once when Accept is pressed twice', async () => {
    show({ check: [line('Corner Bistro')] });
    const accept = screen.getByRole('button', { name: 'Accept 1' });
    await act(async () => {
      fireEvent.click(accept);
      fireEvent.click(accept);
    });
    expect(actions.file).toHaveBeenCalledTimes(1);
  });
});

describe('after Accept', () => {
  const three = () => [line('Corner Bistro', {}, [row(), row()]), line('Bean Barn'), line('Lake Outfitters', { categoryId: SHOPPING })];

  it('folds what was filed into one line, says it once and moves the focus there', async () => {
    show({ check: three() });
    await press('Accept 4');
    expect(screen.queryByRole('heading', { name: 'Check and accept' })).toBeNull();
    const summary = screen.getByRole('button', { name: /^Filed just now: 4 purchases from 3 stores$/ });
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Undo Bean Barn' })).toBeNull();
    fireEvent.click(summary);
    expect(screen.getByRole('button', { name: 'Undo Bean Barn' })).toBeDefined();
    // One sentence, in the region of each screen size; only one of the two is ever displayed.
    expect(spoken().map((text) => text?.replace(/Undo$/, ''))).toEqual(['Filed 4 purchases from 3 stores.', 'Filed 4 purchases from 3 stores.']);
    expect(document.activeElement?.textContent).toBe('Undo all');
  });

  it('takes all of it back with one press, choices included', async () => {
    show({ check: three() });
    await pick('Category for Bean Barn', COFFEE);
    await press('Accept 4');
    await press('Undo all');
    expect(actions.undo).toHaveBeenCalledExactlyOnceWith({ changeIds: [100, 101, 102], withLater: true });
    expect(screen.queryByText(/Filed just now/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Accept 4' })).toBeDefined();
    expect(chosen('Category for Bean Barn')).toBe('Coffee');
  });

  it('takes one store back, and the others stay filed', async () => {
    show({ check: three() });
    await press('Accept 4');
    await press(/^Filed just now/);
    await press('Undo Lake Outfitters');
    expect(actions.undo).toHaveBeenCalledExactlyOnceWith({ changeIds: [102], withLater: true });
    expect(tick('Include Lake Outfitters').checked).toBe(true);
    expect(screen.queryByRole('checkbox', { name: 'Include Bean Barn' })).toBeNull();
    expect(document.activeElement?.textContent).toContain('Lake Outfitters');
  });

  it('shows why an undo was refused and changes nothing', async () => {
    show({ check: [line('Corner Bistro')] });
    await press('Accept 1');
    actions.undo.mockResolvedValueOnce({ error: UNDO_STALE_ERROR });
    await press('Undo Corner Bistro');
    expect(screen.getByRole('alert').textContent).toContain(UNDO_STALE_ERROR);
    expect(screen.getByRole('button', { name: 'Undo Corner Bistro' })).toBeDefined();
  });

  it('still sets the person and what happens next time, and puts them back when refused', async () => {
    show({ check: [line('Corner Bistro', {}, [row(), row()])] });
    await press('Accept 2');
    await pick('Person for Corner Bistro, filed', SAM);
    expect(actions.person).toHaveBeenCalledExactlyOnceWith({ rowIds: [1, 2], personId: SAM });
    expect(chosen('Person for Corner Bistro, filed')).toBe('Sam');
    await pick('Next time for Corner Bistro, filed', 'ask');
    expect(actions.next).toHaveBeenCalledExactlyOnceWith({ storeKey: 'Corner Bistro', nextTime: { mode: 'ask' } });
    expect(chosen('Next time for Corner Bistro, filed')).toBe('Ask me');

    actions.person.mockResolvedValueOnce({ error: 'No.' });
    await pick('Person for Corner Bistro, filed', ALEX);
    expect(chosen('Person for Corner Bistro, filed')).toBe('Sam');
    actions.next.mockRejectedValueOnce(new Error('offline'));
    await pick('Next time for Corner Bistro, filed', RESTAURANTS);
    expect(chosen('Next time for Corner Bistro, filed')).toBe('Ask me');
    expect(screen.getByRole('alert').textContent).toContain('That was not saved.');
  });

  it('takes back from the note at the foot of a phone only what still stands', async () => {
    show({ check: three() });
    await press('Accept 4');
    await press(/^Filed just now/);
    await press('Undo Bean Barn');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    await press('Accept 1');
    await press('Undo');
    expect(actions.undo.mock.calls.map(([input]) => input.changeIds)).toEqual([[101], [103]]);
    expect(spoken()).toEqual(['Undone. It is back in Review.', 'Undone. It is back in Review.']);

    await press('Accept 1');
    actions.undo.mockResolvedValueOnce({ error: UNDO_STALE_ERROR });
    await press('Undo');
    expect(spoken()).toEqual([UNDO_STALE_ERROR, UNDO_STALE_ERROR]);
  });

  it('clears the lines without undoing anything', async () => {
    show({ check: three() });
    await press('Accept 4');
    await press('Clear');
    expect(screen.queryByText(/Filed just now/)).toBeNull();
    expect(screen.getByText('All caught up')).toBeDefined();
    expect(actions.undo).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Review' }));
  });

  it('offers Edit once Undo has run out', async () => {
    vi.useFakeTimers({ now: new Date(READ_AT) });
    show({ check: [line('Corner Bistro')] });
    await press('Accept 1');
    act(() => void vi.advanceTimersByTime(14 * 60_000));
    expect(screen.getByRole('button', { name: 'Undo Corner Bistro' })).toBeDefined();
    act(() => void vi.advanceTimersByTime(2 * 60_000));
    expect(screen.queryByRole('button', { name: 'Undo Corner Bistro' })).toBeNull();
    await press('Edit Corner Bistro');
    expect(screen.getByRole('complementary', { name: 'Panel' }).textContent).toContain('Purchase 1');
  });

  it('says what is true after a filed purchase was changed beside the list', async () => {
    vi.useFakeTimers({ now: new Date(READ_AT) });
    show({ check: [line('Corner Bistro')] });
    await press('Accept 1');
    act(() => void vi.advanceTimersByTime(16 * 60_000));
    await press('Edit Corner Bistro');
    const now = { transfer: false, parts: [], paysLoan: null, waiting: false, categoryId: SHOPPING, personId: ALEX, store: { key: 'Corner Bistro', nextTime: { mode: 'ask' } } };
    actions.loadPanel.mockResolvedValueOnce({ row: now });
    actions.answers.mockResolvedValue({ nextTimes: { 1: 'ask' } });
    await press('Panel saved');
    expect(screen.getByText(/as Shopping/, { selector: 'p' })).toBeDefined();
    expect([chosen('Person for Corner Bistro, filed'), chosen('Next time for Corner Bistro, filed')]).toEqual(['Alex', 'Ask me']);
    actions.loadPanel.mockResolvedValueOnce({ error: 'That transaction no longer exists.' });
    await press('Panel saved');
    expect(screen.queryByRole('region', { name: 'Filed just now' })).toBeNull();
  });
});

describe('a page that is behind', () => {
  it('says how many were filed already, and follows the next read of the page', async () => {
    const [bistro, barn] = [line('Corner Bistro', {}, [row(), row(), row()]), line('Bean Barn', { categoryId: null })];
    const { reread } = show({ check: [bistro, barn] });
    actions.file.mockResolvedValueOnce({ at: FILED_AT, changes: [{ changeId: 7, rowIds: [3] }], filed: 1, stores: 1, skipped: 2 });
    await press('Accept 3');
    expect(screen.getAllByText(/2 were already filed/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Undo Corner Bistro' })).toBeDefined();
    expect(screen.queryByRole('checkbox', { name: 'Include Corner Bistro' })).toBeNull();
    reread({ check: [barn] });
    expect(screen.getAllByRole('checkbox', { name: /^Include (?!all)/ })).toHaveLength(1);
  });

  it('lists a purchase again when it was undone somewhere else', async () => {
    const bistro = line('Corner Bistro', {}, [row(), row()]);
    const { reread } = show({ check: [bistro] });
    await press('Accept 2');
    expect(screen.queryByRole('checkbox', { name: 'Include Corner Bistro' })).toBeNull();
    reread({ check: [bistro] });
    expect(tick('Include Corner Bistro').checked).toBe(true);
    expect(screen.queryByRole('button', { name: 'Undo Corner Bistro' })).toBeNull();
  });

  it('keeps the drafts of the stores that are still there', async () => {
    const [bistro, barn] = [line('Corner Bistro'), line('Bean Barn')];
    const { reread } = show({ check: [bistro, barn] });
    await pick('Category for Corner Bistro', SHOPPING);
    reread({ check: [bistro] });
    expect(chosen('Category for Corner Bistro')).toBe('Shopping');
  });
});

describe('stores that ask', () => {
  const amazon = () => asking('Amazon', [row({ amountCents: -2500 }), row({ amountCents: -4100, date: '2026-03-05' }), row({ amountCents: -900, date: '2026-03-01' })]);
  const block = () => screen.getByRole('group', { name: 'Amazon' });

  it('is one block per store with its purchases, their usual categories and Other', () => {
    show({ ask: [amazon()] });
    expect(screen.getByRole('heading', { name: 'Pick one by one' })).toBeDefined();
    expect(block().textContent).toContain('3 purchases');
    expect(block().textContent).toContain('−$75.00');
    expect(within(block()).getByRole('button', { name: 'Groceries: −$25.00 on Mar 9' }).textContent).toBe('Groceries');
    expect(within(block()).getByRole('button', { name: 'Shopping: −$41.00 on Mar 5' })).toBeDefined();
    expect(within(block()).getAllByRole('combobox', { name: /^Other category/ })).toHaveLength(3);
  });

  it('files one purchase in place, with the person picked for it, and the store goes on asking', async () => {
    show({ ask: [amazon()] });
    await pick('Person for −$25.00 on Mar 9', SAM);
    expect(actions.file).not.toHaveBeenCalled();
    await press('Groceries: −$25.00 on Mar 9');
    expect(sent()).toEqual([{ rowIds: [1], categoryId: GROCERIES, personId: SAM, nextTime: 'keep' }]);
    expect(block().textContent).toContain('1 of 3 filed');
    expect(block().textContent).toContain('Filed as Groceries');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Undo −$25.00 on Mar 9');
    await pick('Person for −$25.00 on Mar 9', ALEX);
    expect(actions.person).toHaveBeenCalledExactlyOnceWith({ rowIds: [1], personId: ALEX });

    await press('Undo −$25.00 on Mar 9');
    expect(actions.undo).toHaveBeenCalledExactlyOnceWith({ changeIds: [100], withLater: true });
    expect(block().textContent).toContain('3 purchases');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Groceries: −$25.00 on Mar 9');
  });

  it('files the rest together as one change, and the block stays until it is cleared', async () => {
    const { reread } = show({ ask: [amazon()] });
    await press('Shopping: −$41.00 on Mar 5');
    await pick('File all from Amazon', COFFEE);
    expect(actions.file.mock.calls[1]?.[0].items).toEqual([{ rowIds: [1, 3], categoryId: COFFEE, nextTime: 'keep' }]);
    reread({ ask: [] });
    expect(block().textContent).toContain('All 3 filed');
    expect(screen.getAllByRole('button', { name: /^Undo all 2 filed together/ })).toHaveLength(2);
    expect(screen.getByText('All caught up')).toBeDefined();
    await press('Clear');
    expect(screen.queryByRole('group', { name: 'Amazon' })).toBeNull();
  });

  it('files from Other, and by keyboard only on Enter or on moving on', async () => {
    show({ ask: [amazon()] });
    await pick('Other category for −$25.00 on Mar 9', COFFEE);
    expect(sent()).toEqual([{ rowIds: [1], categoryId: COFFEE, nextTime: 'keep' }]);

    const other = screen.getByRole('combobox', { name: 'Other category for −$41.00 on Mar 5' });
    fireEvent.keyDown(other, { key: 'ArrowDown' });
    fireEvent.change(other, { target: { value: String(GROCERIES) } });
    fireEvent.keyDown(other, { key: 'ArrowDown' });
    fireEvent.change(other, { target: { value: String(SHOPPING) } });
    expect(actions.file).toHaveBeenCalledTimes(1);
    await act(async () => void fireEvent.keyDown(other, { key: 'Enter' }));
    expect(actions.file.mock.calls[1]?.[0].items).toEqual([{ rowIds: [2], categoryId: SHOPPING, nextTime: 'keep' }]);
  });

  it('sets what the store does next time, and keeps the block and its buttons where they are', async () => {
    const store = amazon();
    const { reread } = show({ ask: [store] });
    await pick('Next time for Amazon', GROCERIES);
    expect(actions.next).toHaveBeenCalledExactlyOnceWith({ storeKey: 'Amazon', nextTime: { mode: 'file', categoryId: GROCERIES } });
    // The server now counts it among the stores with one answer.
    reread({ check: [{ ...store, why: 'none', memory: { ...store.memory, nextTime: { mode: 'file', categoryId: GROCERIES } } }] });
    expect(chosen('Next time for Amazon')).toBe('Next time: Groceries');
    expect(screen.queryByRole('heading', { name: 'Check and accept' })).toBeNull();
    expect(within(block()).getByRole('button', { name: 'Shopping: −$25.00 on Mar 9' })).toBeDefined();
  });

  it('keeps the row and says why when it could not be filed', async () => {
    show({ ask: [amazon()] });
    actions.file.mockRejectedValueOnce(new Error('offline'));
    await press('Groceries: −$25.00 on Mar 9');
    expect(within(block()).getByRole('alert').textContent).toContain('That was not saved.');
    expect(within(block()).getByRole('button', { name: 'Groceries: −$25.00 on Mar 9' })).toBeDefined();
  });

  it('has only a list to choose from while a store has no usual category', () => {
    show({ ask: [asking('Farm Stand', [row()], [])] });
    expect(chosen('Category for −$12.50 on Mar 9')).toBe('Choose category');
  });

  it('shows 25 purchases at a time', () => {
    show({ ask: [asking('Amazon', Array.from({ length: 60 }, () => row()))] });
    expect(within(block()).getAllByRole('combobox', { name: /^Person for/ })).toHaveLength(25);
    fireEvent.click(screen.getByRole('button', { name: 'Show 25 more' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show 10 more' }));
    expect(within(block()).getAllByRole('combobox', { name: /^Person for/ })).toHaveLength(60);
    expect(chosen('File all from Amazon')).toBe('File all 60 as…');
  });
});

describe('Edit, and what is answered beside the list', () => {
  const store = () => asking('Amazon', [row({ amountCents: -2500 }), row({ amountCents: -4100, date: '2026-03-05' }), row({ amountCents: -900, date: '2026-03-01' })]);
  const block = () => screen.getByRole('group', { name: 'Amazon' });
  const now = (over: object = {}) => ({ transfer: false, parts: [], paysLoan: null, waiting: false, categoryId: null, personId: null, store: null, ...over });
  /** The panel saved something: the change, and the purchase before and after it. */
  const saves = (over: object, changeId = 205, before: object = { waiting: true }) =>
    actions.saved.mockReturnValueOnce([{ ok: true, message: 'Saved', changeIds: [changeId], at: FILED_AT, row: now(over) }, before]);

  it('is on every purchase of a store that asks, filed or not, and the date is only a date', async () => {
    vi.useFakeTimers({ now: new Date(READ_AT) });
    show({ ask: [store()] });
    const edits = () => within(block()).getAllByRole('button', { name: /^Edit / }).map((one) => one.getAttribute('aria-label'));
    const all = ['Edit −$25.00 on Mar 9', 'Edit −$41.00 on Mar 5', 'Edit −$9.00 on Mar 1'];
    expect(edits()).toEqual(all);
    expect(screen.getByText('Mar 5').tagName).toBe('SPAN');
    await press('Groceries: −$25.00 on Mar 9');
    expect(edits()).toEqual(all);
    // Once Undo has run out, the same one Edit is still there.
    act(() => void vi.advanceTimersByTime(16 * 60_000));
    expect(within(block()).queryByRole('button', { name: /^Undo/ })).toBeNull();
    expect(edits()).toEqual(all);
    await press('Edit −$41.00 on Mar 5');
    expect(screen.getByRole('complementary', { name: 'Panel' }).textContent).toContain('Purchase 2');
  });

  it('keeps the line whether the page or the answer arrives first', async () => {
    const asks = store();
    const bistro = line('Corner Bistro', {}, [row({ amountCents: -6998 }), row()]);
    const { reread } = show({ ask: [asks], check: [bistro] });
    await press(/^Corner Bistro/);
    await press('Mar 9 −$69.98 Edit');
    // The page was read again, without the purchase, before the panel had its answer.
    reread({ ask: [asks], check: [{ ...bistro, rows: bistro.rows.slice(1), totalCents: -1250 }] });
    saves({ paysLoan: 'Car loan' });
    await press('Panel saved');
    expect(screen.getByRole('region', { name: 'Filed just now' }).querySelector('p')?.textContent).toBe('Filed Corner Bistro, −$69.98 as part of Car loan');
    expect(screen.queryByRole('combobox', { name: /^Next time for Corner Bistro, filed/ })).toBeNull();
    expect(spoken()[0]).toBe('Filed −$69.98 from Corner Bistro as part of Car loan.');
    expect(tick('Include Corner Bistro').checked).toBe(true);
    await press('Undo Corner Bistro');
    expect(actions.undo).toHaveBeenCalledExactlyOnceWith({ changeIds: [205], withLater: true });
  });

  it('makes no line of a note, a payment of a bill, or a purchase that was not waiting', async () => {
    show({ ask: [store()] });
    await press('Edit −$25.00 on Mar 9');
    saves({ waiting: true });
    await press('Panel saved');
    saves({ categoryId: SHOPPING }, 206, { waiting: false });
    await press('Panel saved');
    await press('Panel saved');
    expect(block().textContent).toContain('3 purchases');
    expect(actions.loadPanel).not.toHaveBeenCalled();
  });

  it('is counted with the ones filed here, and two of one store have a line each', async () => {
    const [first, second] = [row({ amountCents: -6998 }), row({ amountCents: -1250 })];
    show({ ask: [store()], check: [line('Corner Bistro', {}, [first, second])] });
    await press('Groceries: −$25.00 on Mar 9');
    await press('Edit −$41.00 on Mar 5');
    saves({ parts: [{}, {}], divided: true });
    await press('Panel saved');
    expect(block().textContent).toContain('2 of 3 filed');
    expect(block().textContent).toContain('Filed as a split');

    await press(/^Corner Bistro/);
    await press('Mar 9 −$69.98 Edit');
    saves({ transfer: true }, 206);
    await press('Panel saved');
    await press('Mar 9 −$12.50 Edit');
    saves({ categoryId: SHOPPING, store: { key: 'Corner Bistro', nextTime: { mode: 'file', categoryId: SHOPPING } } }, 207);
    await press('Panel saved');
    expect(screen.getAllByRole('button', { name: /^Undo Corner Bistro/ }).map((one) => one.getAttribute('aria-label'))).toEqual([
      'Undo Corner Bistro, −$12.50',
      'Undo Corner Bistro, −$69.98',
    ]);
    expect(chosen('Next time for Corner Bistro, −$12.50, filed')).toBe('File as Shopping');
  });
});

describe('what is decided first', () => {
  const side = (over: Partial<TransferPair['out']>): TransferPair['out'] => ({
    id: 40,
    date: '2026-03-08',
    accountName: 'Chequing',
    description: 'ONLINE BANKING',
    amountCents: -50000,
    isTransfer: false,
    personName: null,
    ...over,
  });
  const pair: TransferPair = { out: side({}), in: side({ id: 41, accountName: 'Savings', date: '2026-03-09', amountCents: 50000 }) };
  const held = (over: Partial<HeldRow> = {}): HeldRow => ({
    id: 5,
    date: '2026-03-09',
    amountCents: -4217,
    description: 'MAPLE GROCER 12',
    accountName: 'Chequing',
    origin: 'csv',
    twin: { id: 60, date: '2026-03-08', description: 'MAPLE GROCER', amountCents: -4217, origin: 'manual', personName: null },
    heldAt: '2026-03-09T09:00:00.000Z',
    mayDelete: true,
    ...over,
  });
  const form = (action: typeof actions.keepBoth) => Object.fromEntries((action.mock.calls[0]?.[1] as FormData).entries());

  it('asks above the list, and a transfer stays in place with its Undo', async () => {
    show({ pairs: [pair], check: [line('Corner Bistro')] });
    const block = screen.getByRole('group', { name: 'Decide first' });
    expect(block.compareDocumentPosition(screen.getByRole('heading', { name: 'Check and accept' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(block.textContent).toContain('Chequing to Savings');
    actions.confirmPair.mockResolvedValueOnce({ message: 'Marked.', changeId: 9 });
    await press('Yes, a transfer: $500.00 from Chequing to Savings');
    expect(form(actions.confirmPair)).toEqual({ outId: '40', inId: '41' });
    expect(block.textContent).toContain('Marked as a transfer');
    await press('Undo: $500.00 from Chequing to Savings');
    expect(actions.undo).toHaveBeenCalledExactlyOnceWith({ changeIds: [9], withLater: true });
    expect(screen.getByRole('button', { name: /^Yes, a transfer/ })).toBeDefined();
  });

  const names = () => [...screen.getByRole('group', { name: 'Decide first' }).querySelectorAll('p.font-semibold')].map((name) => name.textContent);
  const second: TransferPair = { out: side({ id: 44, date: '2026-03-07' }), in: side({ id: 45, accountName: 'Holiday fund', date: '2026-03-07', amountCents: 50000 }) };
  const waiting = { pairs: [pair, second], held: [held(), held({ id: 6, description: 'LAKE OUTFITTERS', mayDelete: false, twin: null })] };
  const inOrder = ['Chequing to Savings', 'Chequing to Holiday fund', 'MAPLE GROCER 12', 'LAKE OUTFITTERS'];

  it('says what each two entries look like, and offers Delete only to whoever may', () => {
    show(waiting);
    expect(names()).toEqual(inOrder);
    expect(screen.getByRole('group', { name: 'Decide first' }).textContent).toContain('Looks like MAPLE GROCER on Mar 8, added by hand');
    expect(screen.queryByRole('button', { name: /^Delete this one: LAKE/ })).toBeNull();
  });

  it.each([
    { press: /^No: .*Savings$/, action: actions.dismissPair, sent: { outId: '40', inId: '41' }, said: 'Not a move between your accounts. Both stay as they are.', undo: actions.undoNo, back: { outId: 40, inId: 41 } },
    { press: /^Keep both: MAPLE/, action: actions.keepBoth, sent: { setAsideId: '5' }, said: 'Kept both, so this one is counted too.', undo: actions.undoKeep, back: { setAsideId: 5 } },
    { press: /^Keep it: LAKE/, action: actions.keepBoth, sent: { setAsideId: '6' }, said: 'Kept, so it is counted now.', undo: actions.undoKeep, back: { setAsideId: 6 } },
    { press: /^Delete this one: MAPLE/, action: actions.dropOne, sent: { setAsideId: '5' }, said: 'Deleted. Later imports leave it out too.', undo: actions.undoDrop, back: { setAsideId: 5 } },
  ])('$said It stays in place, and Undo asks again', async ({ press: answer, action, sent: fields, said, undo, back }) => {
    const confirm = vi.spyOn(window, 'confirm');
    const { reread, rerender } = show(waiting);
    await press(answer);
    expect(confirm).not.toHaveBeenCalled();
    expect(form(action)).toEqual(fields);
    const gone = 'outId' in back ? { ...waiting, pairs: [second] } : { ...waiting, held: waiting.held.filter((row) => row.id !== back.setAsideId) };
    reread(gone);
    expect(names()).toEqual(inOrder);
    expect(screen.getByRole('group', { name: 'Decide first' }).textContent).toContain(said);
    expect(spoken()[0]).toBe(said);
    expect(screen.queryByRole('button', { name: answer })).toBeNull();
    expect(document.activeElement?.textContent).toBe('Undo');

    await press(/^Undo: /);
    expect(undo).toHaveBeenCalledExactlyOnceWith(back);
    expect(names()).toEqual(inOrder);
    expect(screen.getByRole('button', { name: answer })).toBeDefined();
    rerender(<ReviewTab data={data({ ...waiting, at: READ_LAST_AT })} people={people} categories={categories} />);
    expect(names()).toEqual(inOrder);
    expect(screen.queryByRole('button', { name: /^Undo: / })).toBeNull();
  });

  it('shows a refusal beside its question or its answer, and keeps both', async () => {
    show({ pairs: [pair] });
    actions.dismissPair.mockResolvedValueOnce({ error: 'That pair has changed.' });
    await press(/^No: /);
    expect(screen.getByRole('alert').textContent).toContain('That pair has changed.');
    await press(/^No: /);
    actions.undoNo.mockResolvedValueOnce({ error: UNDO_STALE_ERROR });
    await press(/^Undo: /);
    expect(screen.getByRole('alert').textContent).toContain(UNDO_STALE_ERROR);
    expect(screen.getByRole('button', { name: /^Undo: / })).toBeDefined();
  });

  it('Clear puts the answers away and leaves the questions', async () => {
    const { reread } = show({ held: waiting.held });
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
    await press(/^Delete this one: MAPLE/);
    await press('Clear');
    expect(names()).toEqual(['LAKE OUTFITTERS']);
    await press(/^Keep it: LAKE/);
    expect(screen.getByText('All caught up')).toBeDefined();
    await press('Clear');
    expect(screen.queryByRole('group', { name: 'Decide first' })).toBeNull();
    // Somebody else undid it: the newest read is what is true.
    reread({ held: [held()] });
    expect(names()).toEqual(['MAPLE GROCER 12']);
  });
});

describe('recent changes', () => {
  const change = (over: Partial<RecentChange>): RecentChange => ({
    id: 1,
    batchId: null,
    at: '2026-03-09T14:00:00.000Z',
    label: 'Corner Bistro: filed as Restaurants',
    detail: 'Next time: File as Restaurants',
    rowIds: [21],
    undoable: false,
    undone: false,
    ...over,
  });

  it('opens over the page with what changed, Undo while it can be undone and Edit after', async () => {
    actions.recent.mockResolvedValue({
      changes: [change({ id: 3, label: 'Bean Barn: person set to Sam', undoable: true }), change({ id: 2, label: 'Lake Outfitters: note changed', undone: true }), change({})],
    });
    show({ check: [line('Corner Bistro')] });
    await pick('Category for Corner Bistro', SHOPPING);
    await press('See changes');
    const sheet = screen.getByRole('dialog', { name: 'Recent changes' });
    expect(within(sheet).getAllByRole('listitem').map((item) => within(item).queryByRole('button')?.textContent ?? 'none')).toEqual(['Undo', 'none', 'Edit']);
    expect(sheet.textContent).toContain('Next time: File as Restaurants');
    await press('Undo Bean Barn: person set to Sam');
    expect(actions.undo).toHaveBeenCalledExactlyOnceWith({ changeIds: [3], withLater: false });
    expect(actions.recent).toHaveBeenCalledTimes(2);
    await press('Edit Corner Bistro: filed as Restaurants');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('complementary', { name: 'Panel' }).textContent).toContain('Purchase 21');
    expect(chosen('Category for Corner Bistro')).toBe('Shopping');
  });

  it('shows a refusal, an empty list and a failed load', async () => {
    actions.recent.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ changes: [change({ undoable: true })] }).mockResolvedValue({ changes: [] });
    show({});
    await press('See changes');
    expect(screen.getByRole('alert').textContent).toContain('Could not load your changes.');
    await press('Try again');
    actions.undo.mockResolvedValueOnce({ error: UNDO_STALE_ERROR });
    await press(/^Undo Corner Bistro/);
    expect(screen.getByRole('alert').textContent).toContain(UNDO_STALE_ERROR);
    expect(screen.getByText('You have not changed anything in the last 30 days.')).toBeDefined();
  });
});

describe('the whole tab', () => {
  it('says so when nothing waits, with the way to everything else', () => {
    show({});
    expect(screen.getByText('All caught up')).toBeDefined();
    expect(screen.getByRole('link', { name: 'See all transactions' }).getAttribute('href')).toBe('/transactions?tab=all');
    expect(screen.queryByRole('button', { name: /^Accept/ })).toBeNull();
  });

  it('draws 150 stores with 1,000 purchases, and files and undoes them with one request each', async () => {
    const check = Array.from({ length: 150 }, (_, index) => line(`STORE ${index}`, {}, Array.from({ length: index < 100 ? 7 : 6 }, () => row())));
    show({ check });
    await press('Accept 1,000');
    expect(sent()).toHaveLength(150);
    expect(screen.getByRole('button', { name: 'Filed just now: 1,000 purchases from 150 stores' })).toBeDefined();
    await press('Undo all');
    expect(actions.undo).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Accept 1,000' })).toBeDefined();
  }, 30_000);
});
