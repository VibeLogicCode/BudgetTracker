// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BatchCommitResult } from '@/app/api/import/batch/commit/route';
import type { BatchDetectRow } from '@/app/api/import/batch/detect/route';
import type { AddPageProps } from '@/app/(app)/import/add-page';
import { completeMapping } from '@/lib/import/columns';
import { guessMapping } from '@/lib/import/guess-mapping';
import { STAGED_FILE_GONE_SENTENCE, STAGED_FILE_MISSING } from '@/lib/import/held-file';
import type { ImportMapping } from '@/lib/import/mapping';
import type { PreviewResult, PreviewRow, PreviewSetAsideRow } from '@/lib/import/preview';
import { PLACES } from '@/lib/places';

/** One screen: choose files, answer what nobody could tell, import, and see what is left. */
const refresh = vi.hoisted(() => vi.fn());
const actions = vi.hoisted(() => ({
  saveColumnsAction: vi.fn(),
  setCardPersonAction: vi.fn(),
  loadImportHistoryAction: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/app/(app)/import/actions', () => actions);
vi.mock('@/app/(app)/transactions/actions', () => ({ manualEntryAction: vi.fn(async () => ({})) }));

import { AddPage } from '@/app/(app)/import/add-page';

const MAPPING: ImportMapping = {
  hasHeader: false,
  headerRows: 0,
  dateCol: 0,
  dateFormat: 'MM/DD/YYYY',
  descCols: [1],
  amountMode: 'signed',
  amountCol: 2,
  debitCol: null,
  creditCol: null,
  signConvention: 'negative_is_spend',
  encoding: 'auto',
  skipRules: null,
  cardCol: null,
  balanceCol: null,
};
const OTHER: ImportMapping = { ...MAPPING, dateFormat: 'YYYY-MM-DD' };

const props = (over: Partial<AddPageProps> = {}): AddPageProps => ({
  accounts: [
    { id: 10, name: 'Visa', bank: 'Maple Bank', card: true, formatId: 1 },
    { id: 11, name: 'Mastercard', bank: 'Birch Bank', card: true, formatId: null },
    { id: 12, name: 'Savings', bank: 'Birch Bank', card: false, formatId: null },
  ],
  synced: [],
  isAdmin: true,
  formats: [
    { id: 1, name: 'Maple Visa', mapping: MAPPING },
    { id: 2, name: 'Corner Bank', mapping: OTHER },
  ],
  people: [
    { id: 1, name: 'Alex' },
    { id: 2, name: 'Sam' },
  ],
  history: { rows: [], hasMore: false },
  tz: 'America/Toronto',
  typing: { accounts: [{ id: 10, name: 'Visa' }], categories: [], people: [], today: '2026-12-28', defaultAccountId: null },
  ...over,
});

const counts = (willImport: number, over: Partial<NonNullable<BatchDetectRow['counts']>> = {}) => ({
  totalRows: willImport,
  duplicateCount: 0,
  errorCount: 0,
  setAsideCount: 0,
  possibleCount: 0,
  willImport,
  ...over,
});
const detected = (over: Partial<BatchDetectRow> = {}): BatchDetectRow => ({
  status: 'ready',
  filename: 'visa-nov.csv',
  reason: null,
  stagingId: 'S1',
  rowCount: 62,
  account: { id: 10, name: 'Visa' },
  accountConfidence: 'certain',
  profile: { id: 1, name: 'Maple Visa' },
  profileConfidence: 'certain',
  source: 'csv',
  counts: counts(62, { totalRows: 65, duplicateCount: 3 }),
  readBy: [{ id: 1, all: true }],
  guess: null,
  ...over,
});
const previewRow = (over: Partial<PreviewRow> = {}): PreviewRow => ({
  rowIndex: 0,
  rawDate: '11/03/2026',
  date: '2026-11-03',
  rawDescription: 'MAPLE GROCER',
  normalizedMerchant: 'MAPLE GROCER',
  amountCents: -4217,
  occurrenceIndex: 0,
  dedupHash: 'h0',
  externalId: null,
  isDuplicate: false,
  duplicateTransactionId: null,
  predictedCategoryId: 5,
  predictedCategoryName: 'Groceries',
  predictedSource: 'rule',
  isTransfer: false,
  setAsideKind: null,
  ...over,
});
const preview = (over: Partial<PreviewResult> = {}): PreviewResult => ({
  stagingId: 'S1',
  filename: 'visa-nov.csv',
  accountId: 10,
  profileId: 1,
  encoding: 'utf-8',
  mapping: MAPPING,
  rows: [previewRow()],
  errors: [],
  totalRows: 1,
  duplicateCount: 0,
  errorCount: 0,
  skipped: 0,
  truncated: false,
  setAside: [],
  source: 'csv',
  ...over,
});
const imported = (over: Partial<BatchCommitResult> = {}): BatchCommitResult => ({
  filename: 'visa-nov.csv',
  stagingId: 'S1',
  ok: true,
  importId: 77,
  rowsAdded: 62,
  rowsDuplicate: 3,
  rowsError: 0,
  rowsSetAside: 0,
  rowsHeld: 0,
  needsReview: 0,
  attributionSummary: null,
  unlinkedCardSummary: null,
  balanceNote: null,
  engineFailed: false,
  loanMatchFailed: false,
  ...over,
});
const NONE = { new: 0, asks: 0, suggested: 0, none: 0 };

/** The app's import routes. Each answers from a queue, and the last answer repeats. */
type Answer = { status?: number; body: unknown } | (() => Promise<{ status?: number; body: unknown }>);
let answers: Record<string, Answer[]>;
let sent: { url: string; body: Record<string, unknown> | FormData }[];
const on = (url: string, ...queue: Answer[]) => {
  answers[url] = queue;
};
const sentTo = (url: string) => sent.filter((one) => one.url === url).map((one) => one.body as Record<string, unknown>);
const DETECT = '/api/import/batch/detect';
const COMMIT = '/api/import/batch/commit';
const PREVIEW = '/api/import/preview';
const RAW = '/api/import/raw-preview';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T17:00:00.000Z') });
  answers = {};
  sent = [];
  refresh.mockClear();
  for (const action of Object.values(actions)) action.mockReset().mockResolvedValue({});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      sent.push({ url, body: typeof init.body === 'string' ? JSON.parse(init.body) : (init.body as FormData) });
      const queue = answers[url] ?? [];
      const next = queue.length > 1 ? queue.shift()! : queue[0];
      if (next === undefined) throw new Error(`nothing answers ${url}`);
      const { status = 200, body } = typeof next === 'function' ? await next() : next;
      return { ok: status < 400, status, json: async () => body } as Response;
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function choose(...names: string[]) {
  const input = screen.getByLabelText(/^Choose (more )?files$/);
  await act(async () => {
    fireEvent.change(input, { target: { files: names.map((name) => new File(['x'], name, { type: 'text/csv' })) } });
  });
}
const click = async (name: string | RegExp) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
};
/** Renders the screen with these files already read. */
async function withFiles(rows: BatchDetectRow[], over: Partial<AddPageProps> = {}) {
  on(DETECT, { body: { rows } });
  render(<AddPage {...props(over)} />);
  await choose(...rows.map((row) => row.filename));
}

describe('choosing files', () => {
  it('takes several at once and says what each holds, with one button for all of it', async () => {
    await withFiles([
      detected(),
      detected({ stagingId: 'S2', filename: 'mastercard-nov.csv', account: { id: 11, name: 'Mastercard' }, counts: counts(38) }),
    ]);

    expect((sent[0].body as FormData).getAll('files')).toHaveLength(2);
    expect(screen.getByText('62 new, 3 already here')).toBeTruthy();
    expect(screen.getByText('38 new')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Import 100 transactions' })).toBeTruthy();
    // What was asked for is above where it was asked, so focus goes to it.
    expect(document.activeElement?.textContent).toBe('2 files');
    // It is a heading, not a control, so it draws no ring.
    expect(document.activeElement?.className).toContain('outline-none');
  });

  it('adds a second choice to the first, and lets the same file be chosen again', async () => {
    await withFiles([detected()]);
    on(DETECT, { body: { rows: [detected({ stagingId: 'S2', filename: 'visa-dec.csv' })] } });
    await choose('visa-dec.csv');
    expect(screen.getByRole('heading', { name: '2 files' })).toBeTruthy();
  });

  it('sends more than 25 in turns', async () => {
    on(DETECT, { body: { rows: [detected()] } });
    render(<AddPage {...props()} />);
    await choose(...Array.from({ length: 26 }, (_, n) => `file-${n}.csv`));
    expect(sentTo(DETECT).map((form) => (form as unknown as FormData).getAll('files').length)).toEqual([25, 1]);
  });

  it('lists a file it cannot use with the reason, and still imports the rest', async () => {
    await withFiles([detected(), detected({ stagingId: null, status: 'unsupported', filename: 'notes.csv', reason: 'This file could not be read.', account: null, profile: null, counts: null })]);
    expect(screen.getByText('This file could not be read.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Import 62 transactions' })).toBeTruthy();
  });

  it('says so when the files could not be sent at all', async () => {
    on(DETECT, { status: 413, body: { error: 'The files in this drop are larger than 25 MB in total. Drop fewer at once.' } });
    render(<AddPage {...props()} />);
    await choose('big.csv');
    expect(screen.getByRole('alert').textContent).toMatch(/larger than 25 MB/);
  });

  it('offers no import for a file that is already here', async () => {
    await withFiles([detected({ counts: counts(0, { totalRows: 62, duplicateCount: 62 }) })]);
    expect(screen.getByText('Nothing to add')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Import/ })).toBeNull();
  });
});

describe('the account', () => {
  it('is only a name when there is one', async () => {
    await withFiles([detected()], { accounts: [{ id: 10, name: 'Visa', bank: 'Maple Bank', card: true, formatId: 1 }] });
    expect(screen.queryByRole('combobox', { name: /Account for/ })).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Import statements' })).getByText('Visa')).toBeTruthy();
  });

  it('is asked for when nothing in the file says, and the file is ready once it is known', async () => {
    await withFiles([detected(), detected({ stagingId: 'S2', filename: 'mastercard-nov.csv', account: null, counts: null })]);
    const select = screen.getByRole('combobox', { name: 'Account for mastercard-nov.csv' });
    expect((select as HTMLSelectElement).selectedOptions[0].textContent).toBe('Which account?');
    expect(screen.getByText('1 file stays here until you answer it.')).toBeTruthy();

    on(PREVIEW, { body: preview({ stagingId: 'S2', totalRows: 38 }) });
    await act(async () => {
      fireEvent.change(select, { target: { value: '11' } });
    });

    expect(sentTo(PREVIEW)).toEqual([{ stagingId: 'S2', filename: 'mastercard-nov.csv', accountId: 11, profileId: 1, mapping: MAPPING }]);
    expect(screen.getByRole('button', { name: 'Import 100 transactions' })).toBeTruthy();
  });

  it('goes back to what it was when the file cannot be read for the new one', async () => {
    await withFiles([detected()]);
    on(PREVIEW, { status: 500, body: {} });
    const select = screen.getByRole('combobox', { name: 'Account for visa-nov.csv' }) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(select, { target: { value: '11' } });
    });
    expect(select.value).toBe('10');
    expect(screen.getByRole('alert').textContent).toBe('The app did not answer. Try again.');
    expect(screen.getByRole('button', { name: 'Import 62 transactions' })).toBeTruthy();
  });

  it('keeps only the last of two quick changes', async () => {
    await withFiles([detected()]);
    let slow: (value: { body: unknown }) => void = () => {};
    on(PREVIEW, () => new Promise((resolve) => (slow = resolve)), { body: preview({ accountId: 12, totalRows: 7 }) });
    const select = screen.getByRole('combobox', { name: 'Account for visa-nov.csv' }) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(select, { target: { value: '11' } });
    });
    await act(async () => {
      fireEvent.change(select, { target: { value: '12' } });
    });
    await act(async () => slow({ body: preview({ accountId: 11, totalRows: 99 }) }));
    expect(select.value).toBe('12');
    expect(screen.getByRole('button', { name: 'Import 7 transactions' })).toBeTruthy();
  });

  it('says when the server let the file go, and asks for it again', async () => {
    await withFiles([detected()]);
    on(PREVIEW, { status: 410, body: { error: 'gone', code: STAGED_FILE_MISSING } });
    await act(async () => {
      fireEvent.change(screen.getByRole('combobox', { name: 'Account for visa-nov.csv' }), { target: { value: '11' } });
    });
    expect(screen.getByText(STAGED_FILE_GONE_SENTENCE)).toBeTruthy();
    expect(screen.getByLabelText('Choose more files')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Import/ })).toBeNull();
  });
});

describe('the columns', () => {
  const columns = /Columns look wrong\?/;
  const chooser = (name: string) => screen.getByRole('combobox', { name }) as HTMLSelectElement;
  const PLAIN = [
    ['Date', 'Description', 'Amount'],
    ['2026-12-27', 'BIRCH PAYROLL', '900.00'],
    ['2026-12-28', 'BLUE DOOR CAFE', '-12.40'],
  ];
  /** The first of March, or the third of January. */
  const TWO_WAYS = [
    ['Date', 'Description', 'Amount'],
    ['01/03/2026', 'BIRCH PAYROLL', '900.00'],
    ['01/04/2026', 'BLUE DOOR CAFE', '-12.40'],
  ];
  /** A file from a bank nobody has imported from, as the server describes it. */
  const newBank = (rows: string[][], over: Partial<BatchDetectRow> = {}) =>
    detected({
      filename: 'birch-dec.csv',
      account: { id: 12, name: 'Savings' },
      profile: null,
      profileConfidence: 'none',
      counts: null,
      readBy: [],
      guess: { card: guessMapping(rows, { card: true }), other: guessMapping(rows, { card: false }) },
      ...over,
    });

  it('stay out of the way until somebody says they look wrong', async () => {
    await withFiles([detected()]);
    expect(screen.queryByRole('table')).toBeNull();
    on(RAW, { body: { rows: [['11/03/2026', 'MAPLE GROCER', '-42.17']] } });
    await click(columns);
    expect(sentTo(RAW)).toEqual([{ stagingId: 'S1', encoding: 'auto', limit: 500 }]);
    expect(chooser('What Column 1 holds').selectedOptions[0].textContent).toBe('Date');
    expect(screen.getByRole('cell', { name: 'MAPLE GROCER' })).toBeTruthy();
    // A format in use has its name already.
    expect(screen.queryByLabelText('Name of the bank')).toBeNull();
  });

  it('of a plain file are read without asking, and show one purchase to check', async () => {
    const row = previewRow({ rawDescription: 'BLUE DOOR CAFE', amountCents: -1240, date: '2026-12-28' });
    on(PREVIEW, { body: preview({ profileId: null, mapping: completeMapping(guessMapping(PLAIN, { card: false }).mapping)!, rows: [row], totalRows: 2 }) });
    await withFiles([newBank(PLAIN)]);
    expect(sentTo(PREVIEW)).toEqual([
      { stagingId: 'S1', filename: 'birch-dec.csv', accountId: 12, mapping: expect.objectContaining({ dateCol: 0, descCols: [1], amountCol: 2, dateFormat: 'YYYY-MM-DD' }) },
    ]);
    expect(screen.getByText('First purchase: BLUE DOOR CAFE, −$12.40, Dec 28')).toBeTruthy();
    expect(screen.getByRole('button', { name: columns })).toBeTruthy();

    on(COMMIT, { body: { results: [imported()], waiting: NONE } });
    await click('Import 2 transactions');
    const [file] = sentTo(COMMIT)[0].files as Record<string, unknown>[];
    expect(file).toMatchObject({ accountId: 12, mapping: { dateFormat: 'YYYY-MM-DD' } });
    expect(file).not.toHaveProperty('profileId');
    expect(file).not.toHaveProperty('bank');
  });

  it('of a new bank ask only what is unclear, and then the file can be imported', async () => {
    await withFiles([newBank(TWO_WAYS)]);
    expect(screen.queryByRole('button', { name: /^Import/ })).toBeNull();
    on(RAW, { body: { rows: TWO_WAYS } });
    await click(/^Choose the columns/);
    expect((screen.getByLabelText('Name of the bank') as HTMLInputElement).value).toBe('Birch Bank');
    expect(screen.queryByRole('group', { name: 'Purchases are shown as' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Use these columns' }).className).toContain('btn--primary');

    await click('Use these columns');
    expect(screen.getByRole('alert').textContent).toBe('Say which day 01/03/2026 is.');
    expect(sentTo(PREVIEW)).toEqual([]);

    await click('January 3');
    on(PREVIEW, { body: preview({ profileId: null, totalRows: 2 }) });
    await click('Use these columns');
    expect(sentTo(PREVIEW)).toEqual([
      { stagingId: 'S1', filename: 'birch-dec.csv', accountId: 12, mapping: expect.objectContaining({ dateFormat: 'MM/DD/YYYY', signConvention: 'negative_is_spend' }) },
    ]);
    expect(screen.queryByRole('table')).toBeNull();
    expect((screen.getByRole('button', { name: 'Import 2 transactions' }) as HTMLButtonElement).disabled).toBe(false);
    expect(document.querySelectorAll('.btn--primary:not([hidden] *)')).toHaveLength(1);
  });

  it('need the name of the bank, and say so', async () => {
    await withFiles([newBank(TWO_WAYS)]);
    on(RAW, { body: { rows: TWO_WAYS } });
    await click(/^Choose the columns/);
    await click('January 3');
    const bank = screen.getByLabelText('Name of the bank');
    fireEvent.change(bank, { target: { value: ' ' } });
    await click('Use these columns');
    expect(screen.getByRole('alert').textContent).toBe('Type the name of the bank.');
    expect(document.activeElement).toBe(bank);

    fireEvent.change(bank, { target: { value: 'Cedar Bank' } });
    on(PREVIEW, { body: preview({ profileId: null, totalRows: 2 }) });
    await click('Use these columns');
    on(COMMIT, { body: { results: [imported()], waiting: NONE } });
    await click('Import 2 transactions');
    expect(sentTo(COMMIT)[0]).toMatchObject({ files: [{ bank: 'Cedar Bank' }] });
  });

  it('answered for one file hold for the others of the same account and layout', async () => {
    await withFiles([newBank(TWO_WAYS), newBank(TWO_WAYS, { stagingId: 'S2', filename: 'birch-nov.csv' }), newBank(TWO_WAYS, { stagingId: 'S3', filename: 'visa-nov.csv', account: null })]);
    on(RAW, { body: { rows: TWO_WAYS } });
    await click('Choose the columns birch-dec.csv');
    await click('January 3');
    on(PREVIEW, { body: preview({ profileId: null, totalRows: 2 }) });
    await click('Use these columns');
    expect(sentTo(PREVIEW).map((body) => body.stagingId)).toEqual(['S1', 'S2']);
    expect(screen.getByRole('button', { name: 'Import 4 transactions' })).toBeTruthy();

    // The third joins them once its account is known.
    await act(async () => {
      fireEvent.change(screen.getByRole('combobox', { name: 'Account for visa-nov.csv' }), { target: { value: '12' } });
    });
    expect(sentTo(PREVIEW)[2]).toMatchObject({ stagingId: 'S3', accountId: 12, mapping: { dateFormat: 'MM/DD/YYYY' } });
  });

  it('can be taken from a format that is already saved', async () => {
    await withFiles([newBank(TWO_WAYS)]);
    on(RAW, { body: { rows: TWO_WAYS } });
    await click(/^Choose the columns/);
    const saved = screen.getByLabelText('Use a saved format');
    fireEvent.change(saved, { target: { value: '1' } });
    expect(screen.queryByLabelText('Name of the bank')).toBeNull();
    // The same control still stands there, so focus and More stay as they were.
    expect(screen.getByLabelText('Use a saved format')).toBe(saved);
    on(PREVIEW, { body: preview({ totalRows: 2 }) });
    await click('Use these columns');
    expect(sentTo(PREVIEW)).toEqual([{ stagingId: 'S1', filename: 'birch-dec.csv', accountId: 12, profileId: 1, mapping: MAPPING }]);
  });

  it('read the file again when somebody changes its text encoding', async () => {
    await withFiles([detected()]);
    on(RAW, { body: { rows: [['11/03/2026', 'CAF?', '-4.00']] } }, { body: { rows: [['11/03/2026', 'CAFÉ', '-4.00']] } });
    await click(columns);
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Text encoding'), { target: { value: 'windows-1252' } });
    });
    expect(sentTo(RAW)[1]).toMatchObject({ encoding: 'windows-1252' });
    expect(screen.getByRole('cell', { name: 'CAFÉ' })).toBeTruthy();
  });

  it('are used for this file and sent with the import, which is what remembers them', async () => {
    await withFiles([detected()]);
    on(RAW, { body: { rows: [['11/03/2026', 'MAPLE GROCER', '-42.17', 'CARD 1001']] } });
    await click(columns);
    const edited = { ...MAPPING, cardCol: 3 };
    fireEvent.change(chooser('What Column 4 holds'), { target: { value: 'person' } });
    on(PREVIEW, { body: preview({ mapping: edited, totalRows: 62 }) });
    await click('Use these columns');

    expect(sentTo(PREVIEW)).toEqual([{ stagingId: 'S1', filename: 'visa-nov.csv', accountId: 10, profileId: 1, mapping: edited }]);
    expect(screen.queryByRole('table')).toBeNull();
    expect(document.activeElement?.textContent).toMatch(columns);
    expect(actions.saveColumnsAction).not.toHaveBeenCalled();

    on(COMMIT, { body: { results: [imported()], waiting: NONE } });
    await click('Import 62 transactions');
    expect(sentTo(COMMIT)[0]).toMatchObject({ files: [{ profileId: 1, mapping: edited }] });
  });

  it('stay open, with the last good reading kept, when no row reads with them', async () => {
    await withFiles([detected()]);
    on(RAW, { body: { rows: [['11/03/2026', 'MAPLE GROCER', '-42.17']] } });
    await click(columns);
    on(PREVIEW, { body: preview({ rows: [], totalRows: 62, errorCount: 62 }) });
    await click('Use these columns');
    expect(screen.getByRole('alert').textContent).toBe('No row could be read with these columns.');
    expect(chooser('What Column 1 holds')).toBeTruthy();
  });

  it('say so when the file cannot be opened', async () => {
    await withFiles([detected()]);
    on(RAW, { status: 410, body: { error: 'gone', code: STAGED_FILE_MISSING } });
    await click(columns);
    expect(screen.getByRole('alert').textContent).toBe(STAGED_FILE_GONE_SENTENCE);
    expect(screen.queryByRole('button', { name: 'Use these columns' })).toBeNull();
    await click('Close');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('are kept for the account at once when the file has nothing left to import', async () => {
    await withFiles([detected()]);
    on(RAW, { body: { rows: [['11/03/2026', 'MAPLE GROCER', '-42.17']] } });
    await click(columns);
    on(PREVIEW, { body: preview({ totalRows: 62, duplicateCount: 62 }) });
    await click('Use these columns');
    const form = actions.saveColumnsAction.mock.calls[0][1] as FormData;
    expect(Object.fromEntries(form)).toEqual({ profileId: '1', accountId: '10', mapping: JSON.stringify(MAPPING) });
  });

  it('are never asked about for an OFX file, which names its own', async () => {
    await withFiles([detected({ filename: 'visa.ofx', source: 'ofx', profile: null })]);
    expect(screen.queryByRole('button', { name: columns })).toBeNull();
    on(COMMIT, { body: { results: [imported()], waiting: NONE } });
    await click('Import 62 transactions');
    expect(sentTo(COMMIT)[0]).toEqual({ files: [{ stagingId: 'S1', filename: 'visa.ofx', accountId: 10 }] });
  });
});

describe('a file opened up', () => {
  const possible = (over: Partial<PreviewSetAsideRow> = {}): PreviewSetAsideRow => ({
    key: 'k1',
    rowIndex: 3,
    date: '2026-11-10',
    rawDescription: 'MAPLE GROCER',
    amountCents: -4217,
    kind: 'possible_duplicate',
    candidates: [{ id: 5, date: '2026-11-09', description: 'Maple Grocer', amountCents: -4217, origin: 'manual', personName: 'Alex' }],
    defaultSkip: true,
    decidable: true,
    ...over,
  });

  it('shows its rows with where each would be filed', async () => {
    await withFiles([detected()]);
    on(PREVIEW, {
      body: preview({
        rows: [previewRow(), previewRow({ rowIndex: 1, dedupHash: 'h1', rawDescription: 'E-TRANSFER', isDuplicate: true })],
        errors: [{ rowIndex: 4, cells: ['??', 'BIRCH'], reason: 'unparseable date' }],
        errorCount: 1,
        totalRows: 3,
        duplicateCount: 1,
      }),
    });
    await click('visa-nov.csv');
    expect(screen.getByText('Groceries')).toBeTruthy();
    expect(screen.getByText('Already here')).toBeTruthy();
    expect(screen.getByText('Line 5: the date could not be read. ?? | BIRCH')).toBeTruthy();
  });

  it('opens by itself when the format was a guess', async () => {
    on(PREVIEW, { body: preview() });
    await withFiles([detected({ status: 'needs-you', account: { id: 11, name: 'Mastercard' }, profileConfidence: 'likely' })]);
    expect(screen.getByText('Read as Maple Visa. Check the rows before you import.')).toBeTruthy();
    expect(screen.getByText('MAPLE GROCER')).toBeTruthy();
  });

  it('leaves a possible duplicate to Review unless somebody decides it here', async () => {
    await withFiles([detected({ counts: counts(1, { totalRows: 3, setAsideCount: 2, possibleCount: 1 }) })]);
    expect(screen.getByText('1 new, 1 may already be here, 1 left out before')).toBeTruthy();
    on(PREVIEW, {
      body: preview({ totalRows: 3, setAside: [possible(), possible({ key: 'k2', kind: 'deleted_before', candidates: [], rawDescription: 'BIRCH CAFE' })] }),
    });
    await click('visa-nov.csv');
    expect(screen.getByText('Looks like Maple Grocer −$42.17 on Nov 9, added by hand, Alex')).toBeTruthy();
    const select = screen.getByRole('combobox', { name: 'What to do with MAPLE GROCER on Nov 10' }) as HTMLSelectElement;
    expect(select.selectedOptions[0].textContent).toBe('Decide in Review');
    const deleted = screen.getByRole('combobox', { name: 'What to do with BIRCH CAFE on Nov 10' }) as HTMLSelectElement;
    expect(deleted.selectedOptions[0].textContent).toBe('Leave it out');

    fireEvent.change(select, { target: { value: 'import' } });
    on(COMMIT, { body: { results: [imported({ rowsAdded: 2 })], waiting: NONE } });
    await click('Import 2 transactions');
    expect(sentTo(COMMIT)[0]).toMatchObject({ files: [{ rowDecisions: [{ key: 'k1', action: 'import' }] }] });
  });

  it('says who uses a card, and keeps a person who has been deactivated', async () => {
    await withFiles([detected()]);
    on(PREVIEW, {
      body: preview({
        cardValues: [
          { value: 'CARD 1001', rowCount: 4, assignedUserId: null, assignedUserName: null },
          { value: 'CARD 2002', rowCount: 1, assignedUserId: 8, assignedUserName: 'Morgan' },
        ],
      }),
    });
    await click('visa-nov.csv');
    const former = screen.getByRole('combobox', { name: 'Who uses CARD 2002' }) as HTMLSelectElement;
    expect(former.selectedOptions[0].textContent).toBe('Morgan (deactivated)');

    actions.setCardPersonAction.mockResolvedValueOnce({ message: 'Saved.' });
    const select = screen.getByRole('combobox', { name: 'Who uses CARD 1001' }) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(select, { target: { value: '2' } });
    });
    expect(Object.fromEntries(actions.setCardPersonAction.mock.calls[0][1] as FormData)).toEqual({ accountId: '10', cardValue: 'CARD 1001', person: '2' });
    expect(sentTo(PREVIEW)).toHaveLength(1);

    actions.setCardPersonAction.mockResolvedValueOnce({ error: 'That person no longer exists.' });
    await act(async () => {
      fireEvent.change(select, { target: { value: '1' } });
    });
    await waitFor(() => expect(select.value).toBe('2'));
  });

  it('can be left out', async () => {
    await withFiles([detected()]);
    on(PREVIEW, { body: preview() });
    await click('visa-nov.csv');
    await click('Leave this file out');
    expect(screen.queryByText('visa-nov.csv')).toBeNull();
    expect(document.activeElement?.textContent).toBe(PLACES.import.label);
  });
});

describe('importing', () => {
  it('says what was filed, what is left by kind, and sends you to Review', async () => {
    await withFiles([
      detected(),
      detected({ stagingId: 'S2', filename: 'mastercard-nov.csv', account: { id: 11, name: 'Mastercard' }, counts: counts(38) }),
    ]);
    on(COMMIT, {
      body: {
        results: [imported({ rowsHeld: 2 }), imported({ stagingId: 'S2', filename: 'mastercard-nov.csv', importId: 78, rowsAdded: 38, rowsDuplicate: 0 })],
        waiting: { new: 12, asks: 4, suggested: 3, none: 2 },
      },
    });
    await click('Import 100 transactions');

    const result = screen.getByRole('region', { name: '100 added, 79 filed for you' });
    expect(document.activeElement).toBe(within(result).getByRole('heading'));
    expect(within(result).getByText('21 are left for Review:')).toBeTruthy();
    for (const line of ['12 from new stores', '4 from stores that ask every time', '3 with a suggested category', '2 with no category']) {
      expect(within(result).getByText(line)).toBeTruthy();
    }
    expect(within(result).getByText('2 may already be here. Say which in Review.')).toBeTruthy();
    const review = within(result).getByRole('link', { name: 'Review them' });
    expect(review.getAttribute('href')).toBe(PLACES.review.href);
    expect(review.className).toContain('btn--primary');
    // The files are done with; the rows each brought are one click away.
    expect(screen.queryByRole('heading', { name: /files$/ })).toBeNull();
    const seen = new URL(within(result).getByRole('link', { name: 'See them from visa-nov.csv' }).getAttribute('href')!, 'http://nas.local');
    expect(seen.pathname).toBe('/transactions');
    expect(seen.searchParams.get('import')).toBe('77');
    expect(seen.searchParams.get('review')).toBeNull();
    expect(refresh).toHaveBeenCalled();
  });

  it('has nothing to review when everything was filed', async () => {
    await withFiles([detected()]);
    on(COMMIT, { body: { results: [imported()], waiting: NONE } });
    await click('Import 62 transactions');
    expect(screen.getByRole('heading', { name: '62 added, 62 filed for you' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Review them' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Done' }).getAttribute('href')).toBe(PLACES.home.href);
  });

  it('keeps a file nobody has answered for, and adds its import to the same result', async () => {
    await withFiles([detected(), detected({ stagingId: 'S2', filename: 'mastercard-nov.csv', account: null, counts: null })]);
    on(COMMIT, { body: { results: [imported()], waiting: { ...NONE, new: 2 } } });
    await click('Import 62 transactions');
    expect(screen.getByRole('heading', { name: '1 file' })).toBeTruthy();

    on(PREVIEW, { body: preview({ stagingId: 'S2', totalRows: 38 }) });
    await act(async () => {
      fireEvent.change(screen.getByRole('combobox', { name: 'Account for mastercard-nov.csv' }), { target: { value: '11' } });
    });
    // One filled button on the screen: the file still to import has it.
    expect(document.querySelectorAll('.btn--primary:not([hidden] *)')).toHaveLength(1);
    on(COMMIT, { body: { results: [imported({ stagingId: 'S2', importId: 78, rowsAdded: 38 })], waiting: { ...NONE, asks: 1 } } });
    await click('Import 38 transactions');
    expect(screen.getByRole('heading', { name: '100 added, 97 filed for you' })).toBeTruthy();
  });

  it('says why a file did not go in, beside the ones that did', async () => {
    await withFiles([detected(), detected({ stagingId: 'S2', filename: 'mastercard-nov.csv', counts: counts(38) })]);
    on(COMMIT, {
      body: { results: [imported(), { filename: 'mastercard-nov.csv', stagingId: 'S2', ok: false, error: 'That account no longer exists.' }], waiting: NONE },
    });
    await click('Import 100 transactions');
    expect(screen.getByRole('heading', { name: '62 added, 62 filed for you' })).toBeTruthy();
    expect(screen.getByText('That account no longer exists.')).toBeTruthy();
  });

  it('passes on what only the import could know', async () => {
    await withFiles([detected()]);
    on(COMMIT, {
      body: {
        results: [
          imported({ engineFailed: true, loanMatchFailed: true, attributionSummary: '2 rows to Alex', unlinkedCardSummary: 'No person is set for CARD 2002 (2 rows).', balanceNote: 'Your statement balance is $12.00 lower.' }),
        ],
        waiting: { ...NONE, none: 62 },
      },
    });
    await click('Import 62 transactions');
    expect(screen.getByRole('heading', { name: '62 added, 0 filed for you' })).toBeTruthy();
    for (const note of [
      'These could not be filed for you, so they are all in Review.',
      'Loan payments in it were not matched.',
      '2 rows to Alex.',
      'No person is set for CARD 2002 (2 rows).',
      'Your statement balance is $12.00 lower.',
    ]) {
      expect(screen.getByText(note)).toBeTruthy();
    }
  });

  it('keeps the files and the button when the app does not answer', async () => {
    await withFiles([detected()]);
    on(COMMIT, () => Promise.reject(new Error('offline')));
    await click('Import 62 transactions');
    expect(screen.getByRole('alert').textContent).toBe('The app did not answer. Try again.');
    expect((screen.getByRole('button', { name: 'Import 62 transactions' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('cannot be pressed twice', async () => {
    await withFiles([detected()]);
    on(COMMIT, () => new Promise(() => {}));
    await click('Import 62 transactions');
    const button = screen.getByRole('button', { name: 'Importing…' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});

describe('the rest of the screen', () => {
  it('types one in from the same place, and keeps past imports out of the way', async () => {
    render(<AddPage {...props()} />);
    for (const name of ['Type one in', 'History']) expect(screen.getByRole('button', { name }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('textbox')).toBeNull();
    await click('Type one in');
    expect(screen.getByRole('textbox', { name: /Amount/ })).toBeTruthy();
  });

  it('asks for an account before a file, and only an admin gets the button', () => {
    render(<AddPage {...props({ accounts: [] })} />);
    expect(screen.queryByLabelText('Choose files')).toBeNull();
    expect(screen.getByRole('link', { name: 'Add an account' }).getAttribute('href')).toBe(PLACES.accounts.href);
    cleanup();
    render(<AddPage {...props({ accounts: [], isAdmin: false })} />);
    expect(screen.queryByRole('link', { name: 'Add an account' })).toBeNull();
    expect(screen.getByText(/Ask whoever runs this app/)).toBeTruthy();
  });

  it('says which accounts the bank fills', () => {
    render(<AddPage {...props({ synced: ['Savings', 'Chequing'] })} />);
    expect(screen.getByText('Savings and Chequing fill themselves from the bank, so there is nothing to import for them.')).toBeTruthy();
    cleanup();
    render(<AddPage {...props({ accounts: [], synced: ['Savings'] })} />);
    expect(screen.getByText('Your bank sends these by itself')).toBeTruthy();
  });

  it('has no month to close', async () => {
    render(<AddPage {...props()} />);
    expect(screen.queryByText(/close/i)).toBeNull();
  });
});
