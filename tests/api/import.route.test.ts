import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../helpers/db';
import { POST as previewRoute } from '@/app/api/import/preview/route';
import { POST as batchCommitRoute, type BatchCommitAnswer } from '@/app/api/import/batch/commit/route';
import { POST as undoRoute } from '@/app/api/import/undo/route';
import { createSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { createAccount, getAccount } from '@/lib/accounts';
import { setUserVisibility } from '@/lib/auth/users';
import { listAudit } from '@/lib/audit';
import { getBuiltinPreset, getProfileByName, listProfiles } from '@/lib/import/presets';
import { MAX_FILE_BYTES, MAX_ROWS } from '@/lib/import/parse';
import { MAX_STAGED_IMPORT_BYTES, stagedFilePath, writeStagedFile } from '@/lib/import/staging';

const fixture = (name: string) => fs.readFileSync(path.join(process.cwd(), 'fixtures', name));

let current: TestDb | null = null;
let tempDir: string;
let originalDataDir: string | undefined;
let token: string;
/** The signed-in member behind `token`. */
let aliceId: number;
let accountId: number;
let profileId: number;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-api-'));
  originalDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tempDir;
  current = createSeededTestDb();
  aliceId = insertTestUser(current.db, { name: 'Alice', username: 'alice' });
  token = createSession(aliceId).token;
  accountId = createAccount({ name: 'Joint Chequing', institution: 'TD Canada Trust', type: 'chequing', ownerUserId: null });
  profileId = getProfileByName('TD Chequing/Debit')!.id;
});

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
  current?.cleanup();
  current = null;
});

function headers(withAuth = true): Record<string, string> {
  return {
    origin: 'http://nas.local:3000',
    host: 'nas.local:3000',
    ...(withAuth ? { cookie: `${SESSION_COOKIE_NAME}=${token}` } : {}),
  };
}

function uploadRequest(withAuth = true, origin = 'http://nas.local:3000') {
  const form = new FormData();
  form.append('file', new File([fixture('td-chequing.csv')], 'td-chequing.csv', { type: 'text/csv' }));
  form.append('accountId', String(accountId));
  form.append('profileId', String(profileId));
  return new Request('http://nas.local:3000/api/import/preview', {
    method: 'POST',
    headers: { ...headers(withAuth), origin },
    body: form,
  });
}

function jsonRequest(url: string, body: unknown, withAuth = true) {
  return new Request(url, {
    method: 'POST',
    headers: { ...headers(withAuth), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Same as uploadRequest()/jsonRequest() above, but signed in as an arbitrary session token --
 * v1.13.0 ruling R3's tests need a request from someone OTHER than the outer beforeEach's `token`. */
function uploadRequestAs(sessionToken: string) {
  const form = new FormData();
  form.append('file', new File([fixture('td-chequing.csv')], 'td-chequing.csv', { type: 'text/csv' }));
  form.append('accountId', String(accountId));
  form.append('profileId', String(profileId));
  return new Request('http://nas.local:3000/api/import/preview', {
    method: 'POST',
    headers: { origin: 'http://nas.local:3000', host: 'nas.local:3000', cookie: `${SESSION_COOKIE_NAME}=${sessionToken}` },
    body: form,
  });
}

function jsonRequestAs(sessionToken: string, url: string, body: unknown) {
  return new Request(url, {
    method: 'POST',
    headers: {
      origin: 'http://nas.local:3000',
      host: 'nas.local:3000',
      'content-type': 'application/json',
      cookie: `${SESSION_COOKIE_NAME}=${sessionToken}`,
    },
    body: JSON.stringify(body),
  });
}

/**
 * The commit route takes a list. A case about one file sends a list of one and reads that file's
 * result; a refusal of the file itself is answered 422 with the sentence the person is shown.
 */
async function commitRoute(request: Request): Promise<Response> {
  const { url, method, headers: sent } = request;
  const response = await batchCommitRoute(new Request(url, { method, headers: sent, body: JSON.stringify({ files: [await request.json()] }) }));
  if (!response.ok) return response;
  const [result] = ((await response.json()) as { results: { ok: boolean }[] }).results;
  return Response.json(result, { status: result!.ok ? 200 : 422 });
}

describe('POST /api/import/preview', () => {
  it('stages the upload and returns the preview', async () => {
    const response = await previewRoute(uploadRequest());
    expect(response.status).toBe(200);
    const body = (await response.json()) as { stagingId: string; totalRows: number; rows: unknown[]; encoding: string };
    expect(body.totalRows).toBe(9);
    expect(body.rows).toHaveLength(9);
    expect(body.encoding).toBe('utf-8');
    expect(fs.existsSync(path.join(tempDir, 'tmp', `${body.stagingId}.csv`))).toBe(true);
  });

  it('rejects an unauthenticated request', async () => {
    expect((await previewRoute(uploadRequest(false))).status).toBe(401);
  });

  it('rejects a cross-origin request', async () => {
    expect((await previewRoute(uploadRequest(true, 'http://evil.local'))).status).toBe(403);
  });

  it('404s on an unknown account', async () => {
    const response = await previewRoute(
      jsonRequest('http://nas.local:3000/api/import/preview', {
        stagingId: '00000000-0000-4000-8000-000000000000',
        filename: 'x.csv',
        accountId: 9999,
        profileId,
      }),
    );
    expect(response.status).toBe(404);
  });

  it('410s when the staged file is gone', async () => {
    const response = await previewRoute(
      jsonRequest('http://nas.local:3000/api/import/preview', {
        stagingId: '00000000-0000-4000-8000-000000000000',
        filename: 'x.csv',
        accountId,
        profileId,
      }),
    );
    expect(response.status).toBe(410);
    // v1.55.2: the code is what lets the client offer to re-choose the file instead of showing
    // a bare error on a screen that has no file control.
    expect(((await response.json()) as { code?: string }).code).toBe('staged_file_missing');
  });

  it('413s an oversized upload and leaves the staging directory empty (review finding 4)', async () => {
    const form = new FormData();
    form.append('file', new File([new Uint8Array(MAX_FILE_BYTES + 1)], 'huge.csv', { type: 'text/csv' }));
    form.append('accountId', String(accountId));
    form.append('profileId', String(profileId));
    const request = new Request('http://nas.local:3000/api/import/preview', {
      method: 'POST',
      headers: headers(),
      body: form,
    });
    const response = await previewRoute(request);
    expect(response.status).toBe(413);
    // file.size is checked before the buffer is ever staged to disk.
    const tmp = path.join(tempDir, 'tmp');
    expect(fs.existsSync(tmp) ? fs.readdirSync(tmp) : []).toHaveLength(0);
  });

  it('removes the staged file when the preview cannot be built from it', async () => {
    const rows = Array.from({ length: MAX_ROWS + 5 }, () => '03/02/2026,COFFEE,4.85,,0.00').join(String.fromCharCode(10));
    const form = new FormData();
    form.append('file', new File([rows], 'many.csv', { type: 'text/csv' }));
    form.append('accountId', String(accountId));
    form.append('profileId', String(profileId));
    const response = await previewRoute(
      new Request('http://nas.local:3000/api/import/preview', { method: 'POST', headers: headers(), body: form }),
    );
    expect(response.status).toBe(413);
    const tmp = path.join(tempDir, 'tmp');
    expect(fs.existsSync(tmp) ? fs.readdirSync(tmp) : []).toHaveLength(0);
  });

  it('rejects on the declared content-length alone, before formData/json is ever called (review finding 1)', async () => {
    const formDataSpy = vi.fn(async () => {
      throw new Error('formData() must not be called once content-length already exceeds the cap');
    });
    const jsonSpy = vi.fn(async () => {
      throw new Error('json() must not be called once content-length already exceeds the cap');
    });
    const fakeRequest = {
      method: 'POST',
      headers: new Headers({ ...headers(), 'content-length': String(MAX_FILE_BYTES + 1) }),
      formData: formDataSpy,
      json: jsonSpy,
    } as unknown as Request;

    const response = await previewRoute(fakeRequest);
    expect(response.status).toBe(413);
    expect(formDataSpy).not.toHaveBeenCalled();
    expect(jsonSpy).not.toHaveBeenCalled();
  });

  // Task 14 fix round 1 (controller ruling): the import UI refuses a self viewer, but this
  // route was reachable directly.
  it('403s a self-scoped viewer, staging nothing', async () => {
    const kidId = insertTestUser(current!.db, { name: 'Kid', username: 'kid', role: 'member' });
    setUserVisibility(kidId, 'self');
    const kidToken = createSession(kidId).token;

    const response = await previewRoute(uploadRequestAs(kidToken));
    expect(response.status).toBe(403);
    const tmp = path.join(tempDir, 'tmp');
    expect(fs.existsSync(tmp) ? fs.readdirSync(tmp) : []).toHaveLength(0);
  });

  it('400s an asset account, the same refusal commit already makes (item BQ)', async () => {
    const assetId = insertTestAccount(current!.db, { name: 'House', type: 'asset', ownerUserId: null });
    const form = new FormData();
    form.append('file', new File([fixture('td-chequing.csv')], 'td-chequing.csv', { type: 'text/csv' }));
    form.append('accountId', String(assetId));
    form.append('profileId', String(profileId));
    const response = await previewRoute(
      new Request('http://nas.local:3000/api/import/preview', { method: 'POST', headers: headers(), body: form }),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe('That account only holds a balance you type in.');
    // Nothing staged: the refusal lands before the file is written.
    const tmp = path.join(tempDir, 'tmp');
    expect(fs.existsSync(tmp) ? fs.readdirSync(tmp) : []).toHaveLength(0);
  });

  // v1.13.1 fix round (item 3): the early multipart asset-account check used /^\d+$/, while
  // bodySchema uses z.coerce.number().int().positive() -- "+<id>" passes Number() coercion but
  // fails /^\d+$/, so it slipped past the early refusal, got staged anyway, and was only caught
  // by the canonical check afterwards. This asserts the early check now matches the coercion:
  // 400, and nothing staged.
  it('400s a "+<id>" asset accountId on the early multipart check too, staging nothing (item 3)', async () => {
    const assetId = insertTestAccount(current!.db, { name: 'House', type: 'asset', ownerUserId: null });
    const form = new FormData();
    form.append('file', new File([fixture('td-chequing.csv')], 'td-chequing.csv', { type: 'text/csv' }));
    form.append('accountId', `+${assetId}`);
    form.append('profileId', String(profileId));
    const response = await previewRoute(
      new Request('http://nas.local:3000/api/import/preview', { method: 'POST', headers: headers(), body: form }),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe('That account only holds a balance you type in.');
    const tmp = path.join(tempDir, 'tmp');
    expect(fs.existsSync(tmp) ? fs.readdirSync(tmp) : []).toHaveLength(0);
  });

  // v1.13.1 fix round (item 4): the JSON-body re-preview path (a saved stagingId + a changed
  // accountId, no file re-upload) only ever hits the canonical check at ~89-91 -- there is no
  // multipart form here for the early check to run against. Asserts that path independently.
  it('400s a JSON-body re-preview naming an asset account, the same refusal (item 4)', async () => {
    const assetId = insertTestAccount(current!.db, { name: 'House', type: 'asset', ownerUserId: null });
    const previewResponse = await previewRoute(uploadRequest());
    const preview = (await previewResponse.json()) as { stagingId: string };

    const response = await previewRoute(
      jsonRequest('http://nas.local:3000/api/import/preview', {
        stagingId: preview.stagingId,
        filename: 'td-chequing.csv',
        accountId: assetId,
        profileId,
      }),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe('That account only holds a balance you type in.');
  });
});

describe('POST /api/import/batch/commit and /api/import/undo', () => {
  it('commits the staged import and then undoes it', async () => {
    const previewResponse = await previewRoute(uploadRequest());
    const preview = (await previewResponse.json()) as { stagingId: string };

    const commitResponse = await commitRoute(
      jsonRequest('http://nas.local:3000/api/import/commit', {
        stagingId: preview.stagingId,
        filename: 'td-chequing.csv',
        accountId,
        profileId,
        mapping: getBuiltinPreset('TD Chequing/Debit'),
      }),
    );
    expect(commitResponse.status).toBe(200);
    const committed = (await commitResponse.json()) as { importId: number; rowsAdded: number; needsReview: number };
    expect(committed.rowsAdded).toBe(9);
    expect(committed.needsReview).toBe(8);

    const dialog = await undoRoute(jsonRequest('http://nas.local:3000/api/import/undo', { importId: committed.importId }));
    expect(await dialog.json()).toMatchObject({ willDelete: 9, willKeep: 0 });

    const undone = await undoRoute(jsonRequest('http://nas.local:3000/api/import/undo', { importId: committed.importId, confirm: true }));
    // v1.12.1 (item AE / MON-5): td-chequing.csv's 9 rows span 7 unique statement dates, all
    // written as 'csv' snapshots on commit -- undoing the whole import removes all 7.
    expect(await undone.json()).toEqual({ deleted: 9, kept: 0, loanLinksReversed: 0, snapshotsDeleted: 7 });
    expect((current!.sqlite.prepare('select count(*) as c from transactions').get() as { c: number }).c).toBe(0);
  });

  it('rejects a commit with a malformed mapping', async () => {
    const response = await commitRoute(
      jsonRequest('http://nas.local:3000/api/import/commit', {
        stagingId: '00000000-0000-4000-8000-000000000000',
        filename: 'x.csv',
        accountId,
        profileId,
        mapping: { ...getBuiltinPreset('TD Chequing/Debit'), descCols: [] },
      }),
    );
    expect(response.status).toBe(400);
  });

  it('refuses a commit against an unknown (foreign) account id', async () => {
    const response = await commitRoute(
      jsonRequest('http://nas.local:3000/api/import/commit', {
        stagingId: '00000000-0000-4000-8000-000000000000',
        filename: 'x.csv',
        accountId: 999999,
        profileId,
        mapping: getBuiltinPreset('TD Chequing/Debit'),
      }),
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: 'That account no longer exists.' });
  });

  it('refuses a commit against an unknown (foreign) profile id', async () => {
    const response = await commitRoute(
      jsonRequest('http://nas.local:3000/api/import/commit', {
        stagingId: '00000000-0000-4000-8000-000000000000',
        filename: 'x.csv',
        accountId,
        profileId: 999999,
        mapping: getBuiltinPreset('TD Chequing/Debit'),
      }),
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: 'That format no longer exists.' });
  });

  it('commit route rejects on the declared content-length alone, before json() is ever called (review finding 1)', async () => {
    const jsonSpy = vi.fn(async () => {
      throw new Error('json() must not be called once content-length already exceeds the cap');
    });
    const fakeRequest = {
      method: 'POST',
      headers: new Headers({ ...headers(), 'content-length': String(MAX_FILE_BYTES + 1) }),
      json: jsonSpy,
    } as unknown as Request;

    const response = await batchCommitRoute(fakeRequest);
    expect(response.status).toBe(413);
    expect(jsonSpy).not.toHaveBeenCalled();
  });

  it('404s an undo of an unknown importId instead of silently no-opping (review finding 6)', async () => {
    const dialog = await undoRoute(jsonRequest('http://nas.local:3000/api/import/undo', { importId: 999999 }));
    expect(dialog.status).toBe(404);

    const confirmed = await undoRoute(jsonRequest('http://nas.local:3000/api/import/undo', { importId: 999999, confirm: true }));
    expect(confirmed.status).toBe(404);
  });

  // v1.13.0 ruling R3 (review 2026-08-27, SEC-2): only the person who ran an import, or an admin,
  // may undo it -- previously any signed-in household member could undo anyone's import.
  it('ruling R3: a member cannot undo an import somebody else ran, and the row survives', async () => {
    const importerId = insertTestUser(current!.db, { name: 'Importer', username: 'importer', role: 'member' });
    const importerToken = createSession(importerId).token;
    const otherId = insertTestUser(current!.db, { name: 'Other', username: 'other', role: 'member' });
    const otherToken = createSession(otherId).token;

    const previewResponse = await previewRoute(uploadRequestAs(importerToken));
    const preview = (await previewResponse.json()) as { stagingId: string };
    const commitResponse = await commitRoute(
      jsonRequestAs(importerToken, 'http://nas.local:3000/api/import/commit', {
        stagingId: preview.stagingId,
        filename: 'td-chequing.csv',
        accountId,
        profileId,
        mapping: getBuiltinPreset('TD Chequing/Debit'),
      }),
    );
    const committed = (await commitResponse.json()) as { importId: number };
    const before = (current!.sqlite.prepare('select count(*) as c from transactions').get() as { c: number }).c;

    const response = await undoRoute(
      jsonRequestAs(otherToken, 'http://nas.local:3000/api/import/undo', { importId: committed.importId, confirm: true }),
    );
    expect(response.status).toBe(403);
    expect((current!.sqlite.prepare('select count(*) as c from transactions').get() as { c: number }).c).toBe(before);
    expect(listAudit()).toEqual([]);
  });

  it('ruling R3: the importer can undo their own import, and one audit row records it with the count', async () => {
    const importerId = insertTestUser(current!.db, { name: 'Importer', username: 'importer', role: 'member' });
    const importerToken = createSession(importerId).token;

    const previewResponse = await previewRoute(uploadRequestAs(importerToken));
    const preview = (await previewResponse.json()) as { stagingId: string };
    const commitResponse = await commitRoute(
      jsonRequestAs(importerToken, 'http://nas.local:3000/api/import/commit', {
        stagingId: preview.stagingId,
        filename: 'td-chequing.csv',
        accountId,
        profileId,
        mapping: getBuiltinPreset('TD Chequing/Debit'),
      }),
    );
    const committed = (await commitResponse.json()) as { importId: number };

    const response = await undoRoute(
      jsonRequestAs(importerToken, 'http://nas.local:3000/api/import/undo', { importId: committed.importId, confirm: true }),
    );
    expect(response.status).toBe(200);

    const audit = listAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      userId: importerId,
      action: 'undo_import',
      entity: 'imports',
      entityId: committed.importId,
    });
    expect(audit[0]?.detail).toMatch(/\d+ transactions/);
  });

  it('an admin may undo an import somebody else ran', async () => {
    const importerId = insertTestUser(current!.db, { name: 'Importer', username: 'importer', role: 'member' });
    const importerToken = createSession(importerId).token;
    // `token` (the outer beforeEach's Alice) is seeded via insertTestUser's own default role, admin.
    const previewResponse = await previewRoute(uploadRequestAs(importerToken));
    const preview = (await previewResponse.json()) as { stagingId: string };
    const commitResponse = await commitRoute(
      jsonRequestAs(importerToken, 'http://nas.local:3000/api/import/commit', {
        stagingId: preview.stagingId,
        filename: 'td-chequing.csv',
        accountId,
        profileId,
        mapping: getBuiltinPreset('TD Chequing/Debit'),
      }),
    );
    const committed = (await commitResponse.json()) as { importId: number };

    const response = await undoRoute(
      jsonRequest('http://nas.local:3000/api/import/undo', { importId: committed.importId, confirm: true }),
    );
    expect(response.status).toBe(200);
    expect(listAudit()[0]?.userId).not.toBe(importerId);
  });

  // Task 14 fix round 1 (controller ruling): both routes refuse a self-scoped viewer, before
  // any work -- neither writes a transaction nor deletes one.
  it('commit 403s a self-scoped viewer, committing nothing', async () => {
    const kidId = insertTestUser(current!.db, { name: 'Kid', username: 'kid', role: 'member' });
    setUserVisibility(kidId, 'self');
    const kidToken = createSession(kidId).token;
    const before = (current!.sqlite.prepare('select count(*) as c from transactions').get() as { c: number }).c;

    const response = await commitRoute(
      jsonRequestAs(kidToken, 'http://nas.local:3000/api/import/commit', {
        stagingId: '00000000-0000-4000-8000-000000000000',
        filename: 'x.csv',
        accountId,
        profileId,
        mapping: getBuiltinPreset('TD Chequing/Debit'),
      }),
    );
    expect(response.status).toBe(403);
    expect((current!.sqlite.prepare('select count(*) as c from transactions').get() as { c: number }).c).toBe(before);
  });

  it('undo 403s a self-scoped viewer, leaving the import untouched', async () => {
    const previewResponse = await previewRoute(uploadRequest());
    const preview = (await previewResponse.json()) as { stagingId: string };
    const commitResponse = await commitRoute(
      jsonRequest('http://nas.local:3000/api/import/commit', {
        stagingId: preview.stagingId,
        filename: 'td-chequing.csv',
        accountId,
        profileId,
        mapping: getBuiltinPreset('TD Chequing/Debit'),
      }),
    );
    const committed = (await commitResponse.json()) as { importId: number };
    const before = (current!.sqlite.prepare('select count(*) as c from transactions').get() as { c: number }).c;

    const kidId = insertTestUser(current!.db, { name: 'Kid', username: 'kid', role: 'member' });
    setUserVisibility(kidId, 'self');
    const kidToken = createSession(kidId).token;

    const response = await undoRoute(
      jsonRequestAs(kidToken, 'http://nas.local:3000/api/import/undo', { importId: committed.importId, confirm: true }),
    );
    expect(response.status).toBe(403);
    expect((current!.sqlite.prepare('select count(*) as c from transactions').get() as { c: number }).c).toBe(before);
  });
});

// v1.60.0 item 9: the routes accept a missing profile only for a file that reads as OFX.
describe('import routes - OFX without a profile', () => {
  const OFX_STATEMENT = `OFXHEADER:100
  DATA:OFXSGML
  VERSION:102
  SECURITY:NONE
  ENCODING:USASCII
  CHARSET:1252
  COMPRESSION:NONE
  OLDFILEUID:NONE
  NEWFILEUID:NONE
  
  <OFX>
  <BANKMSGSRSV1><STMTTRNRS><STMTRS>
  <CURDEF>CAD
  <BANKACCTFROM><BANKID>000000000<ACCTID>0000000<ACCTTYPE>CHECKING</BANKACCTFROM>
  <BANKTRANLIST>
  <DTSTART>20260801<DTEND>20260831
  <STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260803120000<TRNAMT>-42.10<FITID>FIT-0001<NAME>MAPLE GROCER</STMTTRN>
  <STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260815120000<TRNAMT>2100.00<FITID>FIT-0003<NAME>PAYROLL DEPOSIT</STMTTRN>
  </BANKTRANLIST>
  </STMTRS></STMTTRNRS></BANKMSGSRSV1>
  </OFX>`;

  function ofxUpload(filename = 'march.qfx') {
    const form = new FormData();
    form.append('file', new File([OFX_STATEMENT], filename, { type: 'application/x-ofx' }));
    form.append('accountId', String(accountId));
    return new Request('http://nas.local:3000/api/import/preview', { method: 'POST', headers: headers(), body: form });
  }

  it('previews and commits an OFX file with no profileId, recording a NULL profile', async () => {
    const previewResponse = await previewRoute(ofxUpload());
    expect(previewResponse.status).toBe(200);
    const preview = (await previewResponse.json()) as { stagingId: string; source: string; profileId: number | null };
    expect(preview).toMatchObject({ source: 'ofx', profileId: null });

    const commitResponse = await commitRoute(
      jsonRequest('http://nas.local:3000/api/import/commit', { stagingId: preview.stagingId, filename: 'march.qfx', accountId }),
    );
    expect(commitResponse.status).toBe(200);
    const committed = (await commitResponse.json()) as { importId: number; rowsAdded: number };
    expect(committed.rowsAdded).toBe(2);
    expect(
      (current!.sqlite.prepare('select profile_id as p from imports where id = ?').get(committed.importId) as { p: number | null }).p,
    ).toBeNull();
  });

  it('still refuses a CSV preview and commit with no profile', async () => {
    const form = new FormData();
    form.append('file', new File([fixture('td-chequing.csv')], 'td-chequing.csv', { type: 'text/csv' }));
    form.append('accountId', String(accountId));
    const previewResponse = await previewRoute(
      new Request('http://nas.local:3000/api/import/preview', { method: 'POST', headers: headers(), body: form }),
    );
    expect(previewResponse.status).toBe(400);

    // An OFX-named file whose bytes are not OFX is a CSV as far as the routes are concerned.
    const fake = new FormData();
    fake.append('file', new File([fixture('td-chequing.csv')], 'fake.qfx', { type: 'text/csv' }));
    fake.append('accountId', String(accountId));
    const fakeResponse = await previewRoute(
      new Request('http://nas.local:3000/api/import/preview', { method: 'POST', headers: headers(), body: fake }),
    );
    expect(fakeResponse.status).toBe(400);

    const staged = writeStagedFile(fixture('td-chequing.csv'), aliceId);
    const commitResponse = await commitRoute(
      jsonRequest('http://nas.local:3000/api/import/commit', { stagingId: staged, filename: 'td-chequing.csv', accountId }),
    );
    expect(commitResponse.status).toBe(422);
    expect((current!.sqlite.prepare('select count(*) as c from imports').get() as { c: number }).c).toBe(0);
  });

  /** Fix round: the batch commit takes the same OFX-only exemption, by the same staged-bytes check. */
  it('batch: commits an OFX file with no profile, recording a NULL profile', async () => {
    const stagingId = writeStagedFile(Buffer.from(OFX_STATEMENT), aliceId);
    const response = await batchCommitRoute(
      jsonRequest('http://nas.local:3000/api/import/batch/commit', { files: [{ stagingId, filename: 'march.qfx', accountId }] }),
    );
    expect(response.status).toBe(200);
    const { results } = (await response.json()) as { results: { ok: boolean; importId: number; rowsAdded: number }[] };
    expect(results[0]).toMatchObject({ ok: true, rowsAdded: 2 });
    expect(
      (current!.sqlite.prepare('select profile_id as p from imports where id = ?').get(results[0]!.importId) as { p: number | null }).p,
    ).toBeNull();
  });

  it('batch: says what waits in Review by why, and it adds up to what each file left there', async () => {
    const stagingId = writeStagedFile(Buffer.from(OFX_STATEMENT), aliceId);
    const response = await batchCommitRoute(
      jsonRequest('http://nas.local:3000/api/import/batch/commit', { files: [{ stagingId, filename: 'march.qfx', accountId }] }),
    );
    const { results, waiting } = (await response.json()) as BatchCommitAnswer;
    expect(Object.keys(waiting).sort()).toEqual(['asks', 'new', 'none', 'suggested']);
    expect(waiting.asks + waiting.new + waiting.none + waiting.suggested).toBe(results[0]!.needsReview);
    expect(results[0]).toMatchObject({ balanceNote: null, engineFailed: false, loanMatchFailed: false });
  });

  it('batch: still refuses a CSV, or a CSV named .qfx, with no profile', async () => {
    const csv = writeStagedFile(fixture('td-chequing.csv'), aliceId);
    const fake = writeStagedFile(fixture('td-chequing.csv'), aliceId);
    const response = await batchCommitRoute(
      jsonRequest('http://nas.local:3000/api/import/batch/commit', {
        files: [
          { stagingId: csv, filename: 'td-chequing.csv', accountId },
          { stagingId: fake, filename: 'fake.qfx', accountId },
        ],
      }),
    );
    expect(response.status).toBe(200);
    const { results } = (await response.json()) as { results: { ok: boolean; error?: string }[] };
    expect(results).toEqual([
      expect.objectContaining({ ok: false, error: 'Choose a format for this file.' }),
      expect.objectContaining({ ok: false, error: 'Choose a format for this file.' }),
    ]);
    expect((current!.sqlite.prepare('select count(*) as c from imports').get() as { c: number }).c).toBe(0);
  });
});

describe('import routes - columns worked out from the file, with no format saved yet', () => {
  const PLAIN = ['Date,Description,Amount', '2026-12-28,LANTERN BOOKS,-34.10', '2026-12-27,NORTHSIDE GROCER,-88.15'].join('\n');
  const OTHER = ['Date,Description,Amount', '2026-11-28,LANTERN BOOKS,-14.10', '2026-11-27,NORTHSIDE GROCER,-18.15'].join('\n');
  const mapping = { ...getBuiltinPreset('Scotiabank Chequing/Debit'), hasHeader: true, headerRows: 1, dateFormat: 'YYYY-MM-DD', descCols: [1], amountCol: 2 };
  const stage = (text: string) => writeStagedFile(Buffer.from(text), aliceId);
  const commit = async (files: object[]) => {
    const response = await batchCommitRoute(jsonRequest('http://nas.local:3000/api/import/batch/commit', { files }));
    expect(response.status).toBe(200);
    return ((await response.json()) as BatchCommitAnswer).results;
  };

  it('previews with the columns alone, and saves nothing by looking', async () => {
    const before = listProfiles().length;
    const response = await previewRoute(
      jsonRequest('http://nas.local:3000/api/import/preview', { stagingId: stage(PLAIN), filename: 'dec.csv', accountId, mapping }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ profileId: null, totalRows: 2, errorCount: 0 });
    expect(listProfiles()).toHaveLength(before);
  });

  it("saves them once, under the account's bank, for every file of the same shape", async () => {
    const before = listProfiles().length;
    const results = await commit([
      { stagingId: stage(PLAIN), filename: 'dec.csv', accountId, mapping },
      { stagingId: stage(OTHER), filename: 'nov.csv', accountId, mapping },
    ]);
    expect(results).toEqual([expect.objectContaining({ ok: true, rowsAdded: 2 }), expect.objectContaining({ ok: true, rowsAdded: 2 })]);

    const saved = getProfileByName('TD Canada Trust')!;
    expect(saved).toMatchObject({ institution: 'TD Canada Trust', isBuiltin: false, mapping });
    expect(listProfiles()).toHaveLength(before + 1);
    expect(getAccount(accountId)?.importProfileId).toBe(saved.id);
  });

  it('uses the name somebody typed, and the account when nobody knows the bank', async () => {
    const cash = createAccount({ name: 'Cottage fund', institution: '', type: 'savings', ownerUserId: null });
    await commit([
      { stagingId: stage(PLAIN), filename: 'dec.csv', accountId, mapping, bank: ' Harbour Credit Union ' },
      { stagingId: stage(PLAIN), filename: 'dec.csv', accountId: cash, mapping },
    ]);
    expect(getAccount(accountId)?.importProfileId).toBe(getProfileByName('Harbour Credit Union')!.id);
    expect(getAccount(cash)?.importProfileId).toBe(getProfileByName('Cottage fund')!.id);
  });

  it('saves no format for a file that cannot be read at all', async () => {
    const before = listProfiles().length;
    const [result] = await commit([{ stagingId: '3f0e8a52-6f0d-4c7a-9a43-1f6a3c1f2b77', filename: 'gone.csv', accountId, mapping }]);
    expect(result.ok).toBe(false);
    expect(listProfiles()).toHaveLength(before);
    expect(getAccount(accountId)?.importProfileId ?? null).toBeNull();
  });
});

/**
 * v1.61.0 item 1c. The commit routes take the preview's Leave out choices; the batch screen posts
 * none, so its possible duplicates wait in Needs review (owner decision 1).
 */
describe('import routes - possible duplicates (v1.61.0)', () => {
  /** Two purchases from td-chequing.csv, typed by hand a day or so before the statement has them. */
  function typeTwoByHand() {
    const insert = current!.sqlite.prepare(
      `insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, origin, created_by, created_at, updated_at)
       values (?, ?, ?, ?, ?, 'manual', ?, '2026-03-04T12:00:00.000Z', '2026-03-04T12:00:00.000Z')`,
    );
    const typedBy = (current!.sqlite.prepare('select id from users order by id limit 1').get() as { id: number }).id;
    insert.run(accountId, '2026-03-04', 'METRO', 'METRO', -8631, typedBy);
    insert.run(accountId, '2026-03-09', 'ACCOUNT FEE', 'ACCOUNT FEE', -1095, typedBy);
  }
  const count = (sql: string) => (current!.sqlite.prepare(sql).get() as { c: number }).c;
  const commitBody = (stagingId: string, extra: Record<string, unknown> = {}) => ({
    stagingId,
    filename: 'td-chequing.csv',
    accountId,
    profileId,
    mapping: getBuiltinPreset('TD Chequing/Debit'),
    ...extra,
  });

  it('400s a decision key longer than 255 characters, and a list longer than a file can be', async () => {
    const stagingId = writeStagedFile(fixture('td-chequing.csv'), aliceId);
    const longKey = await commitRoute(
      jsonRequest('http://nas.local:3000/api/import/commit', commitBody(stagingId, { rowDecisions: [{ key: 'k'.repeat(256), action: 'skip' }] })),
    );
    expect(longKey.status).toBe(400);
    const longList = await commitRoute(
      jsonRequest(
        'http://nas.local:3000/api/import/commit',
        commitBody(stagingId, { rowDecisions: Array.from({ length: MAX_ROWS + 1 }, (_, n) => ({ key: `k${n}`, action: 'import' })) }),
      ),
    );
    expect(longList.status).toBe(400);
    const badAction = await commitRoute(
      jsonRequest('http://nas.local:3000/api/import/commit', commitBody(stagingId, { rowDecisions: [{ key: 'k1', action: 'delete' }] })),
    );
    expect(badAction.status).toBe(400);
    const batch = await batchCommitRoute(
      jsonRequest('http://nas.local:3000/api/import/batch/commit', {
        files: [commitBody(stagingId, { rowDecisions: [{ key: '', action: 'skip' }] })],
      }),
    );
    expect(batch.status).toBe(400);
    expect(count('select count(*) as c from imports')).toBe(0);
  });

  it('commits the preview choices: a ticked row is left out, an unticked one imported', async () => {
    typeTwoByHand();
    const previewResponse = await previewRoute(uploadRequest());
    const preview = (await previewResponse.json()) as {
      stagingId: string;
      setAside: { key: string; amountCents: number; kind: string; defaultSkip: boolean }[];
    };
    expect(preview.setAside.map((row) => [row.amountCents, row.kind, row.defaultSkip])).toEqual([
      [-8631, 'possible_duplicate', true],
      [-1095, 'possible_duplicate', true],
    ]);

    const response = await commitRoute(
      jsonRequest(
        'http://nas.local:3000/api/import/commit',
        commitBody(preview.stagingId, {
          rowDecisions: [
            { key: preview.setAside[0]!.key, action: 'skip' },
            { key: preview.setAside[1]!.key, action: 'import' },
          ],
        }),
      ),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ rowsAdded: 8, rowsDuplicate: 0, rowsSetAside: 1, rowsHeld: 0 });
    expect(count('select count(*) as c from transactions where amount_cents = -8631')).toBe(1);
    expect(count('select count(*) as c from transactions where amount_cents = -1095')).toBe(2);
  });

  it('batch: holds a file\'s possible duplicates in Needs review and inserts none of them', async () => {
    typeTwoByHand();
    const response = await batchCommitRoute(
      jsonRequest('http://nas.local:3000/api/import/batch/commit', { files: [commitBody(writeStagedFile(fixture('td-chequing.csv'), aliceId))] }),
    );
    expect(response.status).toBe(200);
    const { results } = (await response.json()) as { results: Record<string, unknown>[] };
    expect(results[0]).toMatchObject({ ok: true, rowsAdded: 7, rowsDuplicate: 0, rowsSetAside: 0, rowsHeld: 2 });
    expect(count('select count(*) as c from transactions where amount_cents in (-8631, -1095)')).toBe(2);
    expect(count(`select count(*) as c from set_aside_rows where state = 'waiting'`)).toBe(2);
  });
});

describe('import routes - a staged file belongs to who staged it', () => {
  function otherMember(): string {
    const samId = insertTestUser(current!.db, { name: 'Sam', username: 'sam', role: 'member' });
    return createSession(samId).token;
  }

  it("reads another member's staging id as missing at preview, commit and batch commit", async () => {
    const stagingId = writeStagedFile(fixture('td-chequing.csv'), aliceId);
    const samToken = otherMember();
    const body = { stagingId, filename: 'td-chequing.csv', accountId, profileId, mapping: getBuiltinPreset('TD Chequing/Debit') };

    const preview = await previewRoute(jsonRequestAs(samToken, 'http://nas.local:3000/api/import/preview', body));
    expect(preview.status).toBe(410);
    expect(((await preview.json()) as { code: string }).code).toBe('staged_file_missing');

    const commit = await commitRoute(jsonRequestAs(samToken, 'http://nas.local:3000/api/import/commit', body));
    expect(commit.status).toBe(422);

    const batch = await batchCommitRoute(jsonRequestAs(samToken, 'http://nas.local:3000/api/import/batch/commit', { files: [body] }));
    const { results } = (await batch.json()) as { results: { ok: boolean }[] };
    expect(results[0]!.ok).toBe(false);
    expect((current!.sqlite.prepare('select count(*) as c from imports').get() as { c: number }).c).toBe(0);

    // The member who staged it still can.
    expect((await commitRoute(jsonRequest('http://nas.local:3000/api/import/commit', body))).status).toBe(200);
  });

  it('answers a preview upload whose body cannot be read as a form with 413, never a 500', async () => {
    const request = new Request('http://nas.local:3000/api/import/preview', {
      method: 'POST',
      headers: { ...headers(), 'content-type': 'multipart/form-data; boundary=----cut' },
      body: '------cut\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\n\r\nPARTIAL',
    });
    expect((await previewRoute(request)).status).toBe(413);
  });

  it('refuses to stage past MAX_STAGED_IMPORT_BYTES and says so plainly', async () => {
    const filler = writeStagedFile(Buffer.alloc(0), aliceId);
    fs.truncateSync(stagedFilePath(filler), MAX_STAGED_IMPORT_BYTES);
    const response = await previewRoute(uploadRequest());
    expect(response.status).toBe(429);
    expect(((await response.json()) as { code: string }).code).toBe('staging_full');
  });
});
