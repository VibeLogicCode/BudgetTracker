import { describe, expect, it } from 'vitest';
import {
  FILES_AT_ONCE,
  arriving,
  commitEntry,
  countsLine,
  fileState,
  fromDetected,
  sameShape,
  settleColumns,
  toReview,
  type FoundColumns,
  type ImportFile,
} from '@/app/(app)/import/files';
import { MAX_BATCH_FILES, type BatchDetectRow } from '@/app/api/import/batch/detect/route';
import { guessMapping } from '@/lib/import/guess-mapping';
import { BUILTIN_PRESETS } from '@/lib/import/presets';
import type { PreviewResult } from '@/lib/import/preview';

/** What one chosen file is, and what the import is sent for it. */
const mapping = BUILTIN_PRESETS['TD Visa'].mapping;
const formats = [
  { id: 1, name: 'TD Visa', mapping },
  { id: 2, name: 'Corner Bank', mapping: { ...mapping, dateFormat: 'YYYY-MM-DD' } },
];
const accounts = [
  { id: 10, name: 'Visa', bank: 'Corner Bank', card: true, formatId: 2 },
  { id: 11, name: 'Chequing', bank: 'Chequing', card: false, formatId: null },
];
const counts = (over: Partial<NonNullable<ImportFile['counts']>> = {}) => ({
  totalRows: 5,
  duplicateCount: 0,
  errorCount: 0,
  setAsideCount: 0,
  possibleCount: 0,
  willImport: 5,
  ...over,
});
const row = (over: Partial<BatchDetectRow> = {}): BatchDetectRow => ({
  status: 'ready',
  filename: 'visa.csv',
  reason: null,
  stagingId: 'S1',
  rowCount: 5,
  account: { id: 10, name: 'Visa' },
  accountConfidence: 'certain',
  profile: { id: 1, name: 'TD Visa' },
  profileConfidence: 'certain',
  source: 'csv',
  counts: counts(),
  readBy: [{ id: 1, all: true }],
  guess: null,
  ...over,
});
const file = (over: Partial<BatchDetectRow> = {}, more: Partial<ImportFile> = {}): ImportFile => ({
  ...fromDetected(row(over), 'k', accounts, formats),
  ...more,
});

/** A file nobody saved a format for, as the server hands its lines' reading over. */
const found = (lines: string[][], over: Partial<FoundColumns> = {}): FoundColumns => ({
  formatId: null,
  certain: false,
  readBy: [],
  guess: { card: guessMapping(lines, { card: true }), other: guessMapping(lines) },
  ...over,
});
const HEAD = ['Date', 'Description', 'Amount'];
const [card, chequing] = accounts;
const newCard = { ...card, formatId: null };

describe('which columns a file is read with', () => {
  const plain = [HEAD, ['2026-12-28', 'LANTERN BOOKS', '-34.10'], ['2026-12-27', 'NORTHSIDE GROCER', '-88.15']];
  const signed = { ...mapping, hasHeader: true, headerRows: 1, dateFormat: 'YYYY-MM-DD', amountMode: 'signed', amountCol: 2, debitCol: null, creditCol: null } as const;

  it('its own headings, when no saved format reads it', () => {
    expect(settleColumns(found(plain), chequing, formats)).toEqual({ formatId: null, guessed: false, mapping: signed });
  });

  it('nothing before the account is known, because a card may be the other way round', () => {
    expect(settleColumns(found(plain), undefined, formats).mapping).toBeNull();
    const plus = [HEAD, ['2026-12-28', 'BLUE DOOR CAFE', '12.40'], ['2026-12-27', 'PINE HARDWARE', '51.20'], ['2026-12-20', 'PAYMENT THANK YOU', '-300.00']];
    expect(settleColumns(found(plus), newCard, formats).mapping).toMatchObject({ signConvention: 'positive_is_spend' });
    expect(settleColumns(found(plus), chequing, formats).mapping).toBeNull();
  });

  it('a saved format that says the same, rather than a second one like it', () => {
    const saved = [...formats, { id: 3, name: 'Harbour Bank', mapping: signed }];
    expect(settleColumns(found(plain, { readBy: [{ id: 3, all: true }] }), chequing, saved)).toMatchObject({ formatId: 3 });
  });

  it('never a format that reads every line and turns the money round', () => {
    // Money out in the third column: the headings call it Amount, and purchases there are minus.
    const wrong = { formatId: 1, certain: true, readBy: [{ id: 1, all: true }] };
    expect(settleColumns(found(plain, wrong), chequing, formats)).toMatchObject({ formatId: null, mapping: signed });
    // Nor when the file cannot settle the rest: then somebody is asked.
    const twoWays = [HEAD, ['03/04/2026', 'LANTERN BOOKS', '-34.10'], ['05/04/2026', 'PINE HARDWARE', '-5.00']];
    expect(settleColumns(found(twoWays, wrong), chequing, formats).mapping).toBeNull();
  });

  it("not another account's format on a card that shows purchases as plus", () => {
    const plus = [HEAD, ['2026-12-28', 'BLUE DOOR CAFE', '12.40'], ['2026-12-27', 'PINE HARDWARE', '51.20']];
    const saved = [{ id: 3, name: 'Harbour Bank', mapping: signed }];
    const reads = { formatId: 3, certain: true, readBy: [{ id: 3, all: true }] };
    expect(settleColumns(found(plus, reads), newCard, saved).mapping).toBeNull();
    expect(settleColumns(found(plus, reads), chequing, saved).formatId).toBe(3);
    // Its own format is what somebody already settled.
    expect(settleColumns(found(plus, reads), { ...card, formatId: 3 }, saved).formatId).toBe(3);
  });

  it('the likely format, shown to be checked, when the file says nothing against it', () => {
    const bare = [['12/28/2026', 'PINE HARDWARE', '51.20', ''], ['12/24/2026', 'DEPOSIT', '', '300.00']];
    expect(settleColumns(found(bare, { formatId: 1, readBy: [{ id: 1, all: false }] }), chequing, formats)).toMatchObject({ formatId: 1, guessed: true });
  });

  it('what somebody said about another file laid out alike', () => {
    const one = file({ guess: found(plain).guess });
    const december = found([HEAD, ['2026-11-28', 'PINE HARDWARE', '-3.00']]).guess;
    const reordered = found([['Amount', 'Date', 'Description'], ['-3.00', '2026-11-28', 'PINE HARDWARE']]).guess;
    expect(sameShape(one, file({ guess: december }))).toBe(true);
    expect(sameShape(one, file({ guess: reordered }))).toBe(false);
    expect(sameShape(file(), file())).toBe(false);
  });
});

describe('a chosen file', () => {
  it('sends as many files at once as the routes take', () => {
    expect(FILES_AT_ONCE).toBe(MAX_BATCH_FILES);
  });

  it('is read with the format the detection found, else the one its account used last', () => {
    expect(file().formatId).toBe(1);
    const both = [{ id: 1, all: true }, { id: 2, all: true }];
    expect(file({ profile: null, profileConfidence: 'none', readBy: both, counts: null })).toMatchObject({ formatId: 2, mapping: formats[1].mapping });
    // Two formats of one bank read the same file: this account's own is the one that knows its signs.
    expect(file({ readBy: both })).toMatchObject({ formatId: 2, counts: null });
    expect(file({ profile: null, account: { id: 11, name: 'Chequing' }, counts: null })).toMatchObject({ formatId: null, mapping: null });
  });

  it('needs an answer only for what nobody could tell', () => {
    expect(fileState(file())).toBe('ready');
    expect(fileState(file({ stagingId: null, reason: 'This file could not be read.' }))).toBe('skipped');
    expect(fileState(file({ account: null, counts: null }))).toBe('account');
    expect(fileState(file({ account: { id: 11, name: 'Chequing' }, profile: null, counts: null }))).toBe('columns');
    expect(fileState(file({}, { busy: true }))).toBe('reading');
    expect(fileState(file({ counts: null }))).toBe('unread');
    // Every row failed, so the columns are wrong.
    expect(fileState(file({ counts: counts({ errorCount: 5, willImport: 0 }) }))).toBe('columns');
    expect(fileState(file({ counts: counts({ duplicateCount: 5, willImport: 0 }) }))).toBe('nothing');
    // Only possible duplicates: importing it is how they reach Review.
    expect(fileState(file({ counts: counts({ totalRows: 1, setAsideCount: 1, possibleCount: 1, willImport: 0 }) }))).toBe('ready');
  });

  it('says what will happen to its rows, and leaves out what will not', () => {
    expect(countsLine(file({ counts: counts({ willImport: 62 }) }))).toBe('62 new');
    expect(countsLine(file({ counts: counts({ willImport: 62, duplicateCount: 3, setAsideCount: 3, possibleCount: 2, errorCount: 1 }) }))).toBe(
      '62 new, 3 already here, 2 may already be here, 1 left out before, 1 could not be read',
    );
  });

  it('counts a possible duplicate somebody decided, and no longer sends it to Review', () => {
    const setAside = ['a', 'b', 'c'].map((key) => ({ key, kind: key === 'c' ? 'deleted_before' : 'possible_duplicate' }));
    const some = file(
      { counts: counts({ setAsideCount: 3, possibleCount: 2, willImport: 2 }) },
      { preview: { setAside } as unknown as PreviewResult, choices: { a: 'import', c: 'import' } },
    );
    expect(arriving(some)).toBe(4);
    expect(toReview(some)).toBe(1);
    expect(toReview({ ...some, choices: { a: 'import', b: 'skip' } })).toBe(0);
  });

  it('posts only the choices somebody made', () => {
    expect(commitEntry(file())).toEqual({ stagingId: 'S1', filename: 'visa.csv', accountId: 10, profileId: 1, mapping });
    expect(commitEntry(file({}, { choices: { a: 'skip' } }))).toMatchObject({ rowDecisions: [{ key: 'a', action: 'skip' }] });
  });

  it('posts columns no format holds yet by themselves, with the bank only when somebody typed one', () => {
    const fresh = file({}, { formatId: null });
    expect(commitEntry(fresh)).toEqual({ stagingId: 'S1', filename: 'visa.csv', accountId: 10, mapping });
    expect(commitEntry({ ...fresh, bank: 'Harbour Bank' })).toMatchObject({ mapping, bank: 'Harbour Bank' });
  });

  it('names no format for an OFX file', () => {
    const ofx = file({ source: 'ofx', profile: null, profileConfidence: 'certain' });
    expect(fileState(ofx)).toBe('ready');
    expect(commitEntry(ofx)).toEqual({ stagingId: 'S1', filename: 'visa.csv', accountId: 10 });
  });
});
