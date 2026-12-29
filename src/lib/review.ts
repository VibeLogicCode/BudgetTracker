import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { accounts, transactions } from '@/db/schema';
import { isSelfScoped, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { listAttributablePeople } from '@/lib/auth/users';
import { listCategories } from '@/lib/categories';
import { buildContext, categoryRuleThatFiled, fileRowsByHand, REVIEW_WHERE, type CategorizeContext } from '@/lib/categorize/engine';
import { categoryProblem, storeMemory, type StoreMemory, type SwitchedStore } from '@/lib/categorize/next-time';
import { ruleOwnedError } from '@/lib/categorize/rules';
import { purchaseAsks, storeKey, storeName, writeStoreRule } from '@/lib/categorize/stores';
import { captureBefore, recordChange } from '@/lib/changes';
import { sharesOf, UNKNOWN_SPLIT_PERSON_ERROR } from '@/lib/splits';
import { bulkSetAttribution } from '@/lib/transactions';

/**
 * Review, one line per store.
 *
 * `new`: a broad or preset rule knew the category of a store nobody has seen here before.
 * `asks`: the store sells a bit of everything, or somebody set it to ask.
 * `suggested`: the app guessed from what the household filed before. `none`: no idea.
 */
export type ReviewWhy = 'new' | 'asks' | 'suggested' | 'none';

export interface ReviewRow {
  id: number;
  date: string;
  amountCents: number;
  account: string;
  /** The bank's own words. */
  bankText: string;
  /** Null is Shared. */
  personId: number | null;
  categoryId: number | null;
  /** v2.1.0. What of it has an answer already, `$120.00 on Work expenses`: the category is about the rest. */
  partly?: string;
}

export interface ReviewStore {
  /** The store's key; `row:<id>` for a purchase the bank gave no name, which stands alone. */
  key: string;
  name: string;
  why: ReviewWhy;
  /** Newest first. */
  rows: ReviewRow[];
  totalCents: number;
  /** The category filled in for the whole line, or null when a person has to pick one. */
  categoryId: number | null;
  /** The text of the rule behind a `new` line, so "why" can be answered. */
  matchedText: string | null;
  memory: StoreMemory;
}

interface WaitingRow extends ReviewRow {
  merchant: string;
  source: 'rule' | 'bayes' | 'manual' | 'none';
  newStore: boolean;
}

const WHY_ORDER: Record<ReviewWhy, number> = { new: 0, asks: 1, suggested: 2, none: 3 };

/** Everything waiting for a person: `check` is one answer per store, `ask` one answer per purchase. */
export function reviewStores(viewer: Viewer): { check: ReviewStore[]; ask: ReviewStore[]; waiting: number } {
  if (isSelfScoped(viewer)) return { check: [], ask: [], waiting: 0 };
  const rows: WaitingRow[] = getDb()
    .select({
      id: transactions.id,
      date: transactions.date,
      amountCents: transactions.amountCents,
      account: accounts.name,
      bankText: transactions.rawDescription,
      personId: transactions.attributedUserId,
      categoryId: transactions.categoryId,
      merchant: transactions.normalizedMerchant,
      source: transactions.categorizationSource,
      newStore: transactions.newStore,
    })
    .from(transactions)
    .innerJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(REVIEW_WHERE)
    .orderBy(desc(transactions.date), desc(transactions.id))
    .all();

  const ctx = buildContext();
  const shares = sharesOf(rows.map((row) => row.id), viewer);
  const groups = new Map<string, WaitingRow[]>();
  for (const row of rows) {
    const partly = shares.get(row.id)?.partly ?? null;
    if (partly !== null) row.partly = partly;
    const key = row.merchant === '' ? `row:${row.id}` : storeKey(row.merchant, ctx);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [row]);
    else group.push(row);
  }

  const memories = storeMemory([...new Set(rows.map((row) => row.merchant))], ctx);
  const live = new Set(listCategories().map((category) => category.id));
  const stores = [...groups].map(([key, group]) => storeLine(key, group, memories, live, ctx));
  stores.sort((a, b) => WHY_ORDER[a.why] - WHY_ORDER[b.why] || newest(b).localeCompare(newest(a)) || a.name.localeCompare(b.name));
  return {
    check: stores.filter((store) => store.why !== 'asks'),
    ask: stores.filter((store) => store.why === 'asks'),
    waiting: rows.length,
  };
}

const newest = (store: ReviewStore) => store.rows[0]?.date ?? '';

function storeLine(
  key: string,
  group: WaitingRow[],
  memories: ReadonlyMap<string, StoreMemory>,
  live: ReadonlySet<number>,
  ctx: CategorizeContext,
): ReviewStore {
  const first = group[0] as WaitingRow;
  const memory = memories.get(first.merchant) as StoreMemory;
  // One purchase that asks makes the whole line ask: a single answer must not settle the others.
  const asks = memory.nextTime.mode === 'ask' || group.some((row) => row.merchant !== '' && purchaseAsks(row.merchant, row.amountCents, ctx));
  const why: ReviewWhy = asks
    ? 'asks'
    : group.some((row) => row.newStore)
      ? 'new'
      : group.some((row) => row.source === 'bayes')
        ? 'suggested'
        : 'none';
  // A store that asks gets no guess, not even one made before it was set to ask.
  const shown = group.map((row) => ({
    ...row,
    categoryId: row.categoryId === null || !live.has(row.categoryId) || (asks && row.source === 'bayes') ? null : row.categoryId,
  }));
  const categoryId = asks ? null : mostCommon(shown.map((row) => row.categoryId));
  const filedByRule = why === 'new' ? shown.find((row) => row.newStore && row.categoryId === categoryId) : undefined;
  return {
    key,
    name: first.merchant === '' ? first.bankText.trim() || 'No name' : storeName(first.merchant, ctx),
    why,
    rows: shown.map(({ id, date, amountCents, account, bankText, personId, categoryId: own, partly }) => ({
      id,
      date,
      amountCents,
      account,
      bankText,
      personId,
      categoryId: own,
      ...(partly === undefined ? {} : { partly }),
    })),
    totalCents: group.reduce((sum, row) => sum + row.amountCents, 0),
    categoryId,
    matchedText:
      filedByRule === undefined
        ? null
        : (categoryRuleThatFiled(
            { normalizedMerchant: filedByRule.merchant, amountCents: filedByRule.amountCents, categoryId: filedByRule.categoryId, source: filedByRule.source },
            ctx,
          )?.pattern ?? null),
    memory,
  };
}

/** The category most of these purchases carry; on a tie the newest purchase's. */
function mostCommon(categoryIds: readonly (number | null)[]): number | null {
  const counts = new Map<number, number>();
  for (const id of categoryIds) if (id !== null) counts.set(id, (counts.get(id) ?? 0) + 1);
  let best: number | null = null;
  for (const [id, count] of counts) if (best === null || count > (counts.get(best) as number)) best = id;
  return best;
}

export interface FileItem {
  rowIds: number[];
  categoryId: number;
  /** Null is Shared; left out, every purchase keeps the person it has. */
  personId?: number | null;
  /** What the store does from now on. `keep` leaves it as it is. */
  nextTime: 'file' | 'ask' | 'keep';
}

export type FileReviewResult =
  | {
      ok: true;
      batchId: string;
      changeIds: number[];
      filed: number;
      stores: number;
      /** Purchases no longer waiting: filed or deleted by somebody else in the meantime. */
      skipped: number;
      /** Always empty: filing a purchase for the first time corrects nothing. Moving it later does. */
      switched: SwitchedStore[];
      /** Did any store's answer for next time change? */
      taught: boolean;
    }
  | { ok: false; error: string };

/** One wording, one place: Accept with nothing in it. */
export const NOTHING_TO_FILE_ERROR = 'There is nothing to file.';

/** Thrown to take back every item when one is refused; never escapes this file. */
class Refused extends Error {}

/**
 * Files purchases from Review: the rows, the person, and what each store does next time, as one
 * operation. Either all of it happens or none does. Each item is its own change with a shared
 * batch, so one store can be undone alone or everything at once. With `record: false` nothing is
 * recorded, for a caller that records the whole press as one change.
 */
export function fileReview(input: { viewer: Viewer; items: FileItem[]; at: Date; record?: boolean }): FileReviewResult {
  const { viewer, items, at } = input;
  if (isSelfScoped(viewer)) return { ok: false, error: SELF_ONLY_ERROR };
  if (items.every((item) => item.rowIds.length === 0)) return { ok: false, error: NOTHING_TO_FILE_ERROR };
  for (const categoryId of new Set(items.map((item) => item.categoryId))) {
    const problem = categoryProblem(categoryId);
    if (problem !== null) return { ok: false, error: problem };
  }
  const people = new Set(listAttributablePeople().map((person) => person.id));
  if (items.some((item) => item.personId !== undefined && item.personId !== null && !people.has(item.personId))) {
    return { ok: false, error: UNKNOWN_SPLIT_PERSON_ERROR };
  }

  const names = new Map(listCategories().map((category) => [category.id, category.name]));
  const batchId = randomUUID();
  try {
    return getDb().transaction(() => {
      const waiting = waitingRows(items.flatMap((item) => item.rowIds));
      let ctx = buildContext();
      const rewritten = new Set<string>();
      const changeIds: number[] = [];
      const stores = new Set<string>();
      let filed = 0;
      let skipped = 0;
      let taughtAny = false;

      for (const item of items) {
        const wanted = [...new Set(item.rowIds)];
        const ids = wanted.filter((id) => waiting.has(id));
        skipped += wanted.length - ids.length;
        if (ids.length === 0) continue;

        const textsByKey = new Map<string, Set<string>>();
        for (const id of ids) {
          const text = waiting.get(id) as string;
          waiting.delete(id);
          const key = storeKey(text, ctx);
          stores.add(text === '' ? `row:${id}` : key);
          if (text === '') continue;
          textsByKey.set(key, (textsByKey.get(key) ?? new Set()).add(text));
        }
        // The rules were read once for every item; read them again only when an earlier item
        // rewrote this very store.
        if ([...textsByKey.keys()].some((key) => rewritten.has(key))) {
          ctx = buildContext();
          rewritten.clear();
        }

        const before = input.record === false ? null : captureBefore({ rowIds: ids }, ctx);
        const category = names.get(item.categoryId) as string;
        const [name, ...others] = [...textsByKey.values()].map((texts) => storeName([...texts][0] as string, ctx));
        let taught = false;
        let asksChanged = false;
        for (const [key, texts] of item.nextTime === 'keep' ? [] : textsByKey) {
          const asked = [...texts].every((text) => purchaseAsks(text, null, ctx));
          if (item.nextTime === 'ask' && asked) continue;
          const written = writeStoreRule(
            {
              key,
              texts: [...texts],
              decision: item.nextTime === 'ask' ? { kind: 'always_ask' } : { kind: 'category', categoryId: item.categoryId },
              userId: viewer.id,
              actorRole: viewer.role,
              enableDisabled: true,
              at,
            },
            ctx,
          );
          if (!written.ok) throw new Refused(ruleOwnedError(written.ownerName, viewer));
          if (!written.changed) continue;
          taught = true;
          rewritten.add(key);
          asksChanged ||= asked !== (item.nextTime === 'ask');
        }
        // What the guess learns depends on whether the store asks from now on.
        if (asksChanged) {
          ctx = buildContext();
          rewritten.clear();
        }

        if (item.personId !== undefined) bulkSetAttribution(ids, item.personId, at);
        fileRowsByHand({ rowIds: ids, categoryId: item.categoryId, matchPayments: true, at }, ctx);
        filed += ids.length;
        taughtAny ||= taught;
        if (before === null) continue;

        const who = name === undefined ? 'No name' : others.length > 0 ? `${name} and ${others.length} more` : name;
        const changeId = recordChange(
          {
            userId: viewer.id,
            kind: 'file',
            label: `${who}${ids.length > 1 ? `, ${ids.length} purchases` : ''}: filed as ${category}`,
            detail: !taught ? '' : item.nextTime === 'ask' ? 'Next time: Ask me' : `Next time: File as ${category}`,
            batchId,
            before,
            at,
          },
          ctx,
        );
        if (changeId !== null) changeIds.push(changeId);
      }
      return { ok: true as const, batchId, changeIds, filed, stores: stores.size, skipped, switched: [], taught: taughtAny };
    });
  } catch (error) {
    if (error instanceof Refused) return { ok: false, error: error.message };
    throw error;
  }
}

/** The bank text of each of these purchases that is still waiting. */
function waitingRows(ids: readonly number[]): Map<number, string> {
  const wanted = [...new Set(ids)];
  const out = new Map<number, string>();
  for (let offset = 0; offset < wanted.length; offset += 400) {
    const rows = getDb()
      .select({ id: transactions.id, merchant: transactions.normalizedMerchant })
      .from(transactions)
      .where(and(inArray(transactions.id, wanted.slice(offset, offset + 400)), REVIEW_WHERE))
      .all();
    for (const row of rows) out.set(row.id, row.merchant);
  }
  return out;
}
