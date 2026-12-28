import { describe, expect, it } from 'vitest';
import {
  FILES_AT_ONCE,
  arriving,
  commitEntry,
  countsLine,
  fileState,
  fromDetected,
  toReview,
  type ImportFile,
} from '@/app/(app)/import/files';
import { MAX_BATCH_FILES, type BatchDetectRow } from '@/app/api/import/batch/detect/route';
import { BUILTIN_PRESETS } from '@/lib/import/presets';
import type { PreviewResult } from '@/lib/import/preview';

/** What one chosen file is, and what the import is sent for it. */
const mapping = BUILTIN_PRESETS['TD Visa'].mapping;
const formats = [
  { id: 1, name: 'TD Visa', mapping },
  { id: 2, name: 'Corner Bank', mapping: { ...mapping, dateFormat: 'YYYY-MM-DD' } },
];
const accounts = [
  { id: 10, name: 'Visa', formatId: 2 },
  { id: 11, name: 'Chequing', formatId: null },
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

describe('a chosen file', () => {
  it('sends as many files at once as the routes take', () => {
    expect(FILES_AT_ONCE).toBe(MAX_BATCH_FILES);
  });

  it('is read with the format the detection found, else the one its account used last', () => {
    expect(file().formatId).toBe(1);
    expect(file({ profile: null, profileConfidence: 'none', counts: null })).toMatchObject({ formatId: 2, mapping: formats[1].mapping });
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

  it('names no format for an OFX file', () => {
    const ofx = file({ source: 'ofx', profile: null, profileConfidence: 'certain' });
    expect(fileState(ofx)).toBe('ready');
    expect(commitEntry(ofx)).toEqual({ stagingId: 'S1', filename: 'visa.csv', accountId: 10 });
  });
});
