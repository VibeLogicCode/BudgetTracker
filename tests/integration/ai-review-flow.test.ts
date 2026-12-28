import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveLocalAiConfig, turnOffLocalAi } from '@/lib/ai/config';
import { drainAiQueue, resetAiQueueForTests, sweepAiWork } from '@/lib/ai/queue';
import { runEngine } from '@/lib/categorize/engine';
import { commitImport } from '@/lib/import/commit';
import { computeRowHashes } from '@/lib/import/dedup';
import { chatBody, modelServerHandler, startFakeModelServer, type CapturedRequest, type FakeModelServer } from '../helpers/fake-model-server';
import { buildAiFixture, type AiFixture } from '../helpers/ai-fixture';

/**
 * The local AI from the queue to Review, end to end through the real action and what the Review
 * tab loads: fake model server, explicit clock (Date only), invented household.
 */
const user = vi.hoisted(() => ({
  value: { id: 0, name: 'Alex', username: 'alex', role: 'admin' as 'admin' | 'member', visibility: 'household' as 'household' | 'self' },
}));
vi.mock('@/lib/auth/session', () => ({ requireUser: vi.fn(async () => user.value) }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { loadReview } from '@/app/(app)/transactions/review/load-review';
import { fileReviewAction } from '@/app/(app)/transactions/review/review-actions';

const AT = new Date('2026-03-10T09:00:00.000Z');
const MODEL = 'test-model:1b';
const GOOD = { category: 'Food > Groceries', merchant: 'Maple Grocer' };

let fx: AiFixture | null = null;
let server: FakeModelServer | null = null;
let dataDir: string;
let originalDataDir: string | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(AT);
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-ai-review-'));
  originalDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
});

afterEach(async () => {
  await drainAiQueue();
  resetAiQueueForTests();
  await server?.close();
  server = null;
  fx?.t.cleanup();
  fx = null;
  vi.useRealTimers();
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const userText = (request: CapturedRequest) => chatBody(request).messages[1].content;

async function setup() {
  fx = buildAiFixture();
  user.value = { id: fx.alex, name: 'Alex', username: 'alex', role: 'admin', visibility: 'household' };
  // A second uncategorized merchant, so each request can be told apart.
  fx.t.sqlite
    .prepare(
      `insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, created_by, created_at, updated_at)
       values (?, '2026-03-01', 'BOOK NOOK 0815', 'BOOK NOOK', -1000, ?, '2026-03-10T12:00:00.000Z', '2026-03-10T12:00:00.000Z')`,
    )
    .run(fx.joint, fx.alex);
  server = await startFakeModelServer(modelServerHandler({ answer: (request) => (/MAPLE GROCER/.test(userText(request)) ? GOOD : { category: null, merchant: null }) }));
  saveLocalAiConfig({ baseUrl: server.baseUrl, model: MODEL, userId: fx.alex, at: AT });
  expect(sweepAiWork(AT)).toBe(2);
  await drainAiQueue();
  return { fx, server };
}

/** The Review tab's lines, by store. */
const lines = () => Object.fromEntries(loadReview(user.value, AT).check.map((line) => [line.key, line]));

describe('local AI to Review, end to end', () => {
  it('Review offers Groceries for the grocer, asked one store at a time, and nothing about the filed one', async () => {
    const { fx: f, server: s } = await setup();
    for (const request of s.requests) expect(userText(request)).not.toContain('FUEL STOP 12');
    expect(s.requests.map((request) => /Description: (.*)/.exec(userText(request))?.[1]).sort()).toEqual(['BOOK NOOK 0815', 'MAPLE GROCER 0042']);

    const { 'MAPLE GROCER': grocer, 'BOOK NOOK': books } = lines();
    expect(grocer).toMatchObject({ categoryId: f.groceries, byAi: true });
    expect(books).toMatchObject({ categoryId: null });
    expect(books?.byAi).toBeUndefined();
  });

  it('accepting it files the store, and the next import files by itself and is never asked about', async () => {
    const { fx: f, server: s } = await setup();
    const rowIds = lines()['MAPLE GROCER']!.rows.map((row) => row.id);
    expect(rowIds).toContain(f.rows.mapleNewest);
    const filed = await fileReviewAction({ items: [{ rowIds, categoryId: f.groceries, nextTime: 'file' }] });
    expect(filed).toMatchObject({ filed: rowIds.length });
    const read = f.t.sqlite.prepare('select category_id as category, categorization_source as source from transactions where id = ?');
    expect(read.get(f.rows.mapleNewest)).toEqual({ category: f.groceries, source: 'manual' });

    const committed = commitImport({
      accountId: f.joint,
      profileId: null,
      filename: 'march-2.csv',
      importedBy: f.alex,
      rows: computeRowHashes(f.joint, [
        { rowIndex: 0, rawDate: '2026-03-16', date: '2026-03-16', rawDescription: 'MAPLE GROCER', amountCents: -2875, balanceCents: null, cells: [] },
      ]),
      errors: [],
      origin: 'csv',
      at: AT,
    });
    runEngine(committed.insertedTransactionIds);
    expect(read.get(committed.insertedTransactionIds[0])).toEqual({ category: f.groceries, source: 'rule' });

    expect(sweepAiWork(AT)).toBe(0);
    await drainAiQueue();
    expect(s.requests).toHaveLength(2);
  });

  it('with AI off Review shows the same lines, without the suggestion', async () => {
    const { fx: f } = await setup();
    const { byAi, ...grocer } = lines()['MAPLE GROCER']!;
    const books = lines()['BOOK NOOK'];
    expect(byAi).toBe(true);
    turnOffLocalAi({ userId: f.alex, at: AT });
    expect(lines()).toMatchObject({ 'MAPLE GROCER': { ...grocer, categoryId: null }, 'BOOK NOOK': books });
    expect(lines()['MAPLE GROCER']?.byAi).toBeUndefined();
  });
});
