import { aiSuggestionsForMerchants } from '@/lib/ai/suggestions';
import { localAiUsable } from '@/lib/ai/config';
import { canActOnOwner, isSelfScoped, type Viewer } from '@/lib/auth/viewer';
import { nowIso } from '@/lib/clock';
import { todayIso } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { listWaitingSetAside } from '@/lib/import/set-aside';
import { reviewStores, type ReviewStore } from '@/lib/review';
import { merchantsOfTransactions } from '@/lib/transactions';
import { suggestTransferPairs } from '@/lib/transfer-pairs';
import type { ReviewData, ReviewLine } from './types';

/** Everything the Review tab shows. A self-only member has no Review, so they get nothing. */
export function loadReview(viewer: Viewer, now: Date): ReviewData {
  const at = nowIso(now);
  const today = todayIso(now, readEnv().tz);
  if (isSelfScoped(viewer)) return { at, today, check: [], ask: [], pairs: [], held: [] };

  const { check, ask } = reviewStores(viewer);
  const { pairs } = suggestTransferPairs(viewer);
  // A purchase that may be half of a transfer is one question, not two.
  const paired = new Set(pairs.flatMap((pair) => [pair.out.id, pair.in.id]));
  const toCheck = check.flatMap((store) => without(store, paired)).map(answeredByStore);

  return {
    at,
    today,
    check: withAi(toCheck, viewer),
    ask: ask.flatMap((store) => without(store, paired)),
    pairs,
    held: listWaitingSetAside(viewer).map((row) => ({
      id: row.id,
      date: row.date,
      amountCents: row.amountCents,
      description: row.rawDescription,
      accountName: row.accountName,
      origin: row.origin,
      twin: row.candidate,
      heldAt: row.createdAt,
      mayDelete: canActOnOwner(row.attributedUserId, viewer),
    })),
  };
}

function without(store: ReviewStore, rowIds: ReadonlySet<number>): ReviewStore[] {
  const rows = store.rows.filter((row) => !rowIds.has(row.id));
  if (rows.length === store.rows.length) return [store];
  return rows.length === 0 ? [] : [{ ...store, rows, totalCents: rows.reduce((sum, row) => sum + row.amountCents, 0) }];
}

/** A store set to file under a category after its purchases arrived: that is the answer to offer. */
function answeredByStore(store: ReviewStore): ReviewStore {
  const { nextTime } = store.memory;
  return store.categoryId === null && nextTime.mode === 'file' ? { ...store, categoryId: nextTime.categoryId } : store;
}

/** The local AI's category for a store nothing else knows. Only a suggestion: a person accepts it with the rest. */
function withAi(stores: ReviewStore[], viewer: Viewer): ReviewLine[] {
  const blank = stores.filter((store) => store.categoryId === null);
  if (blank.length === 0 || !localAiUsable()) return stores;
  const merchants = new Map(blank.map((store) => [store.key, merchantsOfTransactions(store.rows.map((row) => row.id))]));
  const suggested = aiSuggestionsForMerchants([...merchants.values()].flat(), viewer);
  return stores.map((store) => {
    const categoryId = (merchants.get(store.key) ?? []).map((merchant) => suggested[merchant]?.categoryId ?? null).find((id) => id !== null);
    return categoryId === undefined ? store : { ...store, categoryId, byAi: true };
  });
}
