import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSeededTestDb, categoryIdByName, insertTestUser, type TestDb } from '../helpers/db';
import { createAccount } from '@/lib/accounts';
import { buildPreview } from '@/lib/import/preview';
import { fileCounts } from '@/lib/import/batch';
import { commitStagedImport } from '@/lib/import/flow';
import { stagedFilePath, writeStagedFile } from '@/lib/import/staging';
import { BUILTIN_PRESET_NAMES, getBuiltinPreset, getProfileByName, listProfiles } from '@/lib/import/presets';
import { listImportHistory, previewUndoImport, undoImport } from '@/lib/import/commit';
import { confirmCategory, reviewQueueCount } from '@/lib/categorize/engine';
import { getVocabSize } from '@/lib/categorize/bayes';
import { createManualTransaction } from '@/lib/transactions';

const fixture = (name: string) => fs.readFileSync(path.join(process.cwd(), 'fixtures', name));

let current: TestDb | null = null;
let tempDir: string;
let originalDataDir: string | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-flow-'));
  originalDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tempDir;
});

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
  current?.cleanup();
  current = null;
});

function setup() {
  current = createSeededTestDb();
  const userId = insertTestUser(current.db, { name: 'Alice', username: 'alice' });
  const accountId = createAccount({ name: 'Joint Chequing', institution: 'TD Canada Trust', type: 'chequing', ownerUserId: null });
  const profileId = getProfileByName('TD Chequing/Debit')!.id;
  return { db: current.db, sqlite: current.sqlite, userId, accountId, profileId };
}

describe('upload → preview → commit', () => {
  it('runs the whole pipeline and reports the summary counts', () => {
    const { sqlite, userId, accountId, profileId } = setup();
    const stagingId = writeStagedFile(fixture('td-chequing.csv'), userId);
    const mapping = getBuiltinPreset('TD Chequing/Debit');

    const preview = buildPreview({ userId, stagingId, filename: 'td.csv', accountId, profileId, mapping });
    expect(preview.totalRows).toBe(9);
    expect(preview.duplicateCount).toBe(0);

    const result = commitStagedImport({ stagingId, filename: 'td.csv', accountId, profileId, mapping, userId });
    expect(result).toMatchObject({ rowsAdded: 9, rowsDuplicate: 0, rowsError: 0, profileId });
    expect(result.engine.processed).toBe(9);
    expect(result.engine.transfers).toBe(1); // TFR-TO C/C
    expect(result.needsReview).toBe(8);
    expect(reviewQueueCount()).toBe(8);
    expect((sqlite.prepare('select count(*) as c from transactions').get() as { c: number }).c).toBe(9);
  });

  it('deletes the staged file after a successful commit', () => {
    const { userId, accountId, profileId } = setup();
    const stagingId = writeStagedFile(fixture('td-chequing.csv'), userId);
    commitStagedImport({ stagingId, filename: 'td.csv', accountId, profileId, mapping: getBuiltinPreset('TD Chequing/Debit'), userId });
    expect(fs.existsSync(stagedFilePath(stagingId))).toBe(false);
  });

  it('remembers the profile on the account and forks a built-in that was edited', () => {
    const { sqlite, userId, accountId, profileId } = setup();
    const stagingId = writeStagedFile(fixture('td-chequing.csv'), userId);
    const edited = { ...getBuiltinPreset('TD Chequing/Debit'), encoding: 'utf-8' as const };

    const result = commitStagedImport({ stagingId, filename: 'td.csv', accountId, profileId, mapping: edited, userId });
    expect(result.profileId).not.toBe(profileId);
    // Every built-in (v1.13.0 Task 9 grew this from 4 to 7) plus the one fork this edit just
    // created -- derived from BUILTIN_PRESET_NAMES rather than a literal, since the intent here
    // is "one new profile exists", not a specific magic number.
    expect(listProfiles()).toHaveLength(BUILTIN_PRESET_NAMES.length + 1);
    const account = sqlite.prepare('select import_profile_id from accounts where id = ?').get(accountId) as { import_profile_id: number };
    expect(account.import_profile_id).toBe(result.profileId);
    // The shared built-in is untouched.
    expect(getProfileByName('TD Chequing/Debit')!.mapping!.encoding).toBe('auto');
  });
});

describe('overlapping second import then undo of the first', () => {
  it('keeps the shared rows and deletes only the exclusive ones', () => {
    const { sqlite, userId, accountId, profileId } = setup();
    const mapping = getBuiltinPreset('TD Chequing/Debit');

    const firstStaging = writeStagedFile(fixture('td-chequing.csv'), userId);
    const first = commitStagedImport({ stagingId: firstStaging, filename: 'march-1-7.csv', accountId, profileId, mapping, userId });

    // A second export that repeats the whole file plus one new row. The new
    // row uses the preset's ISO date format (dateFormat 'YYYY-MM-DD' — see
    // src/lib/import/presets.ts) to actually parse instead of erroring out.
    const overlapping = Buffer.concat([fixture('td-chequing.csv'), Buffer.from('2026-03-10,NEW ROW ONLY IN SECOND FILE,15.00,,3576.53\n', 'utf8')]);
    const secondStaging = writeStagedFile(overlapping, userId);
    const second = commitStagedImport({ stagingId: secondStaging, filename: 'march-1-10.csv', accountId, profileId: first.profileId, mapping, userId });

    expect(second).toMatchObject({ rowsAdded: 1, rowsDuplicate: 9 });
    expect((sqlite.prepare('select count(*) as c from transactions').get() as { c: number }).c).toBe(10);

    expect(previewUndoImport(first.importId)).toMatchObject({ willDelete: 0, willKeep: 9 });
    // Every one of the first import's rows is shared with the second, so nothing is sole and
    // the snapshot-delete block never runs.
    expect(undoImport(first.importId)).toEqual({ deleted: 0, kept: 9, loanLinksReversed: 0, snapshotsDeleted: 0 });
    expect((sqlite.prepare('select count(*) as c from transactions').get() as { c: number }).c).toBe(10);

    expect(listImportHistory()).toHaveLength(1);
    // The second commit re-wrote a csv snapshot for every one of its own 8 unique statement
    // dates (the original 7 plus the new row's 2026-03-10) -- undoing it, now the sole owner
    // of all 10 transactions, removes all 8.
    expect(undoImport(second.importId)).toEqual({ deleted: 10, kept: 0, loanLinksReversed: 0, snapshotsDeleted: 8 });
    expect((sqlite.prepare('select count(*) as c from transactions').get() as { c: number }).c).toBe(0);
  });

  it('reverses Bayes training for the rows undo actually deletes', () => {
    const { db, userId, accountId, profileId } = setup();
    const mapping = getBuiltinPreset('TD Chequing/Debit');
    const stagingId = writeStagedFile(fixture('td-chequing.csv'), userId);
    const result = commitStagedImport({ stagingId, filename: 'td.csv', accountId, profileId, mapping, userId });

    const groceries = categoryIdByName(db, 'Groceries');
    const ids = (current!.sqlite.prepare('select id from transactions order by id').all() as { id: number }[]).map((r) => r.id);
    confirmCategory({ transactionId: ids[0], categoryId: groceries, userId, actorRole: 'admin' });
    expect(getVocabSize()).toBeGreaterThan(0);

    undoImport(result.importId);
    expect(getVocabSize()).toBe(0);
    expect((current!.sqlite.prepare('select count(*) as c from bayes_tokens').get() as { c: number }).c).toBe(0);
  });
});

describe('the Amex fixture end to end', () => {
  it('imports quoted multi-line rows with the right signs', () => {
    const { sqlite, userId } = setup();
    const amexAccount = createAccount({ name: 'Amex Cobalt', institution: 'American Express Canada', type: 'credit', ownerUserId: null });
    const amexProfile = getProfileByName('Amex Canada')!.id;
    const stagingId = writeStagedFile(fixture('amex.csv'), userId);

    const result = commitStagedImport({
      stagingId,
      filename: 'amex.csv',
      accountId: amexAccount,
      profileId: amexProfile,
      mapping: getBuiltinPreset('Amex Canada'),
      userId,
    });
    // The fixture has 6 data rows, all of which parse cleanly under the
    // corrected Amex preset (17-col layout, descCols [2], amountCol 5).
    expect(result.rowsAdded).toBe(6);
    const rows = sqlite.prepare('select amount_cents, is_transfer from transactions where account_id = ? order by id').all(amexAccount) as {
      amount_cents: number;
      is_transfer: number;
    }[];
    expect(rows.map((r) => r.amount_cents)).toEqual([-1875, -4420, 35000, -660, 5999, -2745]);
    expect(rows[2].is_transfer).toBe(1); // AMEX PAYMENT RECEIVED - THANK YOU
  });
});

/**
 * v1.61.0 item 1e. The same purchase arriving by two roads is counted once: the preview lists the
 * overlap with Leave out ticked, the commit honours it, and undoing the second import never takes
 * a row the first one brought in.
 */
describe('the same purchase by two roads (v1.61.0)', () => {
  const TD = () => getBuiltinPreset('TD Chequing/Debit');
  /** What the import screen posts when nobody touches a box. */
  const defaults = (preview: ReturnType<typeof buildPreview>) =>
    preview.setAside
      .filter((row) => row.decidable)
      .map((row) => ({ key: row.key, action: row.defaultSkip ? ('skip' as const) : ('import' as const) }));
  const amounts = (sqlite: TestDb['sqlite'], accountId: number) =>
    (sqlite.prepare('select date, amount_cents as a from transactions where account_id = ? order by date, id').all(accountId) as {
      date: string;
      a: number;
    }[]).map((row) => `${row.date} ${row.a}`);

  it('a quick-added purchase and the statement row for it end as one row', () => {
    const { sqlite, accountId, profileId } = setup();
    const alex = insertTestUser(current!.db, { name: 'Alex', username: 'alex' });
    createManualTransaction({
      accountId,
      date: '2026-03-09',
      description: 'MAPLE GROCER',
      amountCents: -4217,
      categoryId: null,
      attributedUserId: alex,
      userId: alex,
      actorRole: 'admin',
    });
    const csv = Buffer.from('2026-03-10,MAPLE GROCER #12,42.17,,\n2026-03-11,CORNER BAKERY,8.25,,\n', 'utf8');
    const stagingId = writeStagedFile(csv, alex);

    const preview = buildPreview({ userId: alex, stagingId, filename: 'march.csv', accountId, profileId, mapping: TD() });
    expect(preview.setAside).toEqual([
      expect.objectContaining({
        date: '2026-03-10',
        kind: 'possible_duplicate',
        defaultSkip: true,
        candidates: [expect.objectContaining({ date: '2026-03-09', amountCents: -4217, origin: 'manual', personName: 'Alex' })],
      }),
    ]);

    const result = commitStagedImport({ stagingId, filename: 'march.csv', accountId, profileId, mapping: TD(), userId: alex, rowDecisions: defaults(preview) });

    expect(result).toMatchObject({ rowsAdded: 1, rowsDuplicate: 0, rowsSetAside: 1, rowsHeld: 0 });
    expect(amounts(sqlite, accountId)).toEqual(['2026-03-09 -4217', '2026-03-11 -825']);
  });

  /**
   * Fix round. The batch screen's "will import" is fileCounts over this very preview, and "Import
   * all ready" posts no choices, so a possible duplicate is held: the count has to say so.
   */
  it('the batch count leaves out a held row, and matches what a batch commit adds', () => {
    const { accountId, profileId } = setup();
    const alex = insertTestUser(current!.db, { name: 'Alex', username: 'alex' });
    createManualTransaction({
      accountId,
      date: '2026-03-09',
      description: 'CORNER COFFEE',
      amountCents: -450,
      categoryId: null,
      attributedUserId: alex,
      userId: alex,
      actorRole: 'admin',
    });
    const csv = Buffer.from('2026-03-09,CORNER COFFEE,4.50,,\n2026-03-11,CORNER BAKERY,8.25,,\n', 'utf8');
    const stagingId = writeStagedFile(csv, alex);

    const counts = fileCounts(buildPreview({ userId: alex, stagingId, filename: 'march.csv', accountId, profileId, mapping: TD() }));
    expect(counts).toEqual({ totalRows: 2, duplicateCount: 0, errorCount: 0, setAsideCount: 1, possibleCount: 1, willImport: 1 });

    const result = commitStagedImport({ stagingId, filename: 'march.csv', accountId, profileId, mapping: TD(), userId: alex });
    expect(result).toMatchObject({ rowsAdded: counts.willImport, rowsHeld: 1 });
  });

  it('a QFX overlapping a March CSV adds only April, and undoing it keeps every March row', () => {
    const { sqlite, userId, accountId, profileId } = setup();
    const march = Buffer.from(
      [
        '2026-03-03,MAPLE GROCER,42.17,,',
        '2026-03-16,FUEL STOP 12,61.30,,',
        '2026-03-22,CORNER BAKERY,8.25,,',
        '2026-03-28,MAPLE GROCER,55.10,,',
      ].join('\n'),
      'utf8',
    );
    commitStagedImport({ stagingId: writeStagedFile(march, userId), filename: 'march.csv', accountId, profileId, mapping: TD(), userId });
    const marchRows = amounts(sqlite, accountId);
    expect(marchRows).toHaveLength(4);

    const qfx = [
      'OFXHEADER:100',
      'DATA:OFXSGML',
      '',
      '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>CAD<BANKTRANLIST>',
      '<DTSTART>20260315<DTEND>20260415',
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260316120000<TRNAMT>-61.30<FITID>FIT-0316<NAME>FUEL STOP 12</STMTTRN>',
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260322120000<TRNAMT>-8.25<FITID>FIT-0322<NAME>CORNER BAKERY</STMTTRN>',
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260328120000<TRNAMT>-55.10<FITID>FIT-0328<NAME>MAPLE GROCER</STMTTRN>',
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260404120000<TRNAMT>-38.90<FITID>FIT-0404<NAME>MAPLE GROCER</STMTTRN>',
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260412120000<TRNAMT>-58.75<FITID>FIT-0412<NAME>FUEL STOP 12</STMTTRN>',
      '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
    ].join('\n');
    const stagingId = writeStagedFile(Buffer.from(qfx, 'utf8'), userId);

    const preview = buildPreview({ userId, stagingId, filename: 'march-april.qfx', accountId, profileId: null, mapping: TD() });
    expect(preview.setAside.map((row) => [row.key, row.kind, row.defaultSkip, row.candidates.map((c) => c.origin)])).toEqual([
      ['FIT-0316', 'possible_duplicate', true, ['csv']],
      ['FIT-0322', 'possible_duplicate', true, ['csv']],
      ['FIT-0328', 'possible_duplicate', true, ['csv']],
    ]);

    const qfxImport = commitStagedImport({
      stagingId,
      filename: 'march-april.qfx',
      accountId,
      profileId: null,
      mapping: null,
      userId,
      rowDecisions: defaults(preview),
    });
    expect(qfxImport).toMatchObject({ rowsAdded: 2, rowsSetAside: 3, rowsHeld: 0 });
    expect(amounts(sqlite, accountId)).toEqual([...marchRows, '2026-04-04 -3890', '2026-04-12 -5875']);

    expect(undoImport(qfxImport.importId)).toMatchObject({ deleted: 2, kept: 3 });
    expect(amounts(sqlite, accountId)).toEqual(marchRows);
  });
});
