'use server';

import { headers } from 'next/headers';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser, type SessionUser } from '@/lib/auth/session';
import { isSelfScoped, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { setNextTime, storeMemory } from '@/lib/categorize/next-time';
import { recentChanges, undoChanges } from '@/lib/changes';
import { nowIso } from '@/lib/clock';
import { undoDismissSetAsideRow, undoReleaseSetAsideRow } from '@/lib/import/set-aside';
import { fileReview, type FileItem } from '@/lib/review';
import { editRows, rowsToEdit } from '@/lib/row-edits';
import { undoDismissTransferPair } from '@/lib/transfer-pairs';
import { z } from '@/lib/zod';
import { revalidateTransactionPages } from '../revalidate';
import { NO_STORE_KEY, type Done, type Filed, type RecentChange, type Refused, type StoreAnswers, type Undone } from './types';

/**
 * What the Review tab asks the server to do. Every one that writes reads the pages again whatever
 * the answer: a refusal nearly always means the list on screen is behind.
 */
const INVALID: Refused = { error: 'Invalid request.' };
const MAX_ROWS = 20_000;
const MAX_CHANGES = 5_000;
/** More than 30 days of ordinary use. */
const CHANGES_LISTED = 500;

const id = z.number().int().positive();
const ids = (most: number) => z.array(id).min(1).max(most);

const fileSchema = z.object({
  items: z
    .array(
      z.object({
        rowIds: ids(MAX_ROWS),
        categoryId: id,
        personId: id.nullable().optional(),
        nextTime: z.enum(['file', 'ask', 'keep']),
      }),
    )
    .min(1)
    .max(MAX_CHANGES)
    .refine((items) => items.reduce((sum, item) => sum + item.rowIds.length, 0) <= MAX_ROWS),
});
const undoSchema = z.object({ changeIds: ids(MAX_CHANGES), withLater: z.boolean() });
const pairSchema = z.object({ outId: id, inId: id });
const heldSchema = z.object({ setAsideId: id });
const rowsSchema = z.object({ rowIds: ids(MAX_ROWS) });
const peopleSchema = z.object({ rowIds: ids(MAX_ROWS), personId: id.nullable() });
const nextTimeSchema = z.object({
  storeKey: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((key) => !NO_STORE_KEY.test(key)),
  nextTime: z.union([z.object({ mode: z.literal('ask') }), z.object({ mode: z.literal('file'), categoryId: id })]),
});

async function reviewer(): Promise<{ user: SessionUser } | Refused> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  return { user };
}

/** Files everything one press accepted: one request, however many stores. */
export async function fileReviewAction(input: { items: FileItem[] }): Promise<Filed | Refused> {
  const who = await reviewer();
  if ('error' in who) return who;
  const parsed = fileSchema.safeParse(input);
  if (!parsed.success) return INVALID;

  const at = new Date();
  const result = fileReview({ viewer: who.user, items: parsed.data.items, at });
  revalidateTransactionPages();
  if (!result.ok) return { error: result.error };
  const made = result.changeIds.length === 0 ? [] : recentChanges({ viewer: who.user, now: at, limit: result.changeIds.length });
  return {
    at: nowIso(at),
    changes: made.filter((change) => change.batchId === result.batchId).map((change) => ({ changeId: change.id, rowIds: change.rowIds })),
    filed: result.filed,
    stores: result.stores,
    skipped: result.skipped,
  };
}

/** All of these or none. `withLater` also takes back what the same person did to them since. */
export async function undoReviewAction(input: { changeIds: number[]; withLater: boolean }): Promise<Undone | Refused> {
  const who = await reviewer();
  if ('error' in who) return who;
  const parsed = undoSchema.safeParse(input);
  if (!parsed.success) return INVALID;

  const at = new Date();
  const result = undoChanges({ viewer: who.user, ...parsed.data, now: at });
  revalidateTransactionPages();
  return result.ok ? { at: nowIso(at), undone: result.changeIds, back: result.back.length } : { error: result.error };
}

/** Takes back "No" on a possible transfer. */
export async function undoNotATransferAction(input: { outId: number; inId: number }): Promise<Done | Refused> {
  const who = await reviewer();
  if ('error' in who) return who;
  const parsed = pairSchema.safeParse(input);
  if (!parsed.success) return INVALID;

  const at = new Date();
  const result = undoDismissTransferPair({ ...parsed.data, viewer: who.user, at });
  revalidateTransactionPages();
  return result.ok ? { at: nowIso(at) } : { error: result.error };
}

/** Takes back "Keep both": the purchase it added goes, and is held back again. */
export async function undoKeepBothAction(input: { setAsideId: number }): Promise<Done | Refused> {
  const who = await reviewer();
  if ('error' in who) return who;
  const parsed = heldSchema.safeParse(input);
  if (!parsed.success) return INVALID;

  const at = new Date();
  const result = undoReleaseSetAsideRow({ id: parsed.data.setAsideId, viewer: who.user, at });
  revalidateTransactionPages();
  return 'ok' in result ? { at: nowIso(at) } : { error: result.error };
}

/** Takes back "Delete this one": the purchase is held back again. */
export async function undoDeleteOneAction(input: { setAsideId: number }): Promise<Done | Refused> {
  const who = await reviewer();
  if ('error' in who) return who;
  const parsed = heldSchema.safeParse(input);
  if (!parsed.success) return INVALID;

  const at = new Date();
  const result = undoDismissSetAsideRow({ id: parsed.data.setAsideId, viewer: who.user, at });
  revalidateTransactionPages();
  return 'ok' in result ? { at: nowIso(at) } : { error: result.error };
}

/** The person of purchases that are filed already. */
export async function setReviewPersonAction(input: { rowIds: number[]; personId: number | null }): Promise<Done | Refused> {
  const who = await reviewer();
  if ('error' in who) return who;
  const parsed = peopleSchema.safeParse(input);
  if (!parsed.success) return INVALID;

  const { rowIds, personId } = parsed.data;
  const result = editRows({ viewer: who.user, rowIds, edit: { personId }, at: new Date() });
  revalidateTransactionPages();
  return result.ok ? {} : { error: result.error };
}

/** What a store does from now on. */
export async function setReviewNextTimeAction(input: {
  storeKey: string;
  nextTime: { mode: 'ask' } | { mode: 'file'; categoryId: number };
}): Promise<Done | Refused> {
  const who = await reviewer();
  if ('error' in who) return who;
  const parsed = nextTimeSchema.safeParse(input);
  if (!parsed.success) return INVALID;

  const { storeKey, nextTime } = parsed.data;
  const result = setNextTime({ viewer: who.user, normalizedMerchant: storeKey, nextTime, at: new Date() });
  revalidateTransactionPages();
  return result.ok ? {} : { error: result.error };
}

/** What the stores of these purchases do next time, as it is now. Asked by purchase, since a new name can change a store's key. */
export async function storeAnswersAction(input: { rowIds: number[] }): Promise<StoreAnswers | Refused> {
  const who = await reviewer();
  if ('error' in who) return who;
  const parsed = rowsSchema.safeParse(input);
  if (!parsed.success) return INVALID;

  const rows = rowsToEdit(parsed.data.rowIds);
  const memory = storeMemory(rows.map((row) => row.merchant));
  const nextTimes: StoreAnswers['nextTimes'] = {};
  for (const row of rows) {
    const next = memory.get(row.merchant)?.nextTime;
    nextTimes[row.id] = next === undefined || next.mode === 'unset' ? null : next.mode === 'ask' ? 'ask' : next.categoryId;
  }
  return { nextTimes };
}

/** What the signed-in person changed in the last 30 days, newest first. */
export async function recentChangesAction(): Promise<{ error?: undefined; changes: RecentChange[] } | Refused> {
  const who = await reviewer();
  if ('error' in who) return who;
  return { changes: recentChanges({ viewer: who.user, now: new Date(), limit: CHANGES_LISTED }) };
}
