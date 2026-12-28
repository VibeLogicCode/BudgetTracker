'use server';

import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireAdmin } from '@/lib/auth/session';
import { listCategories } from '@/lib/categories';
import { alwaysAskSendBackIds, applyRuleNow, buildContext, eligibleForRerun, sendAlwaysAskRowsToReview } from '@/lib/categorize/engine';
import { acknowledgeSwitched, setNextTime, switchedStores } from '@/lib/categorize/next-time';
import type { MerchantRuleRecord } from '@/lib/categorize/rules';
import { storeName, storeRuleFor } from '@/lib/categorize/stores';
import { captureBefore, recordChange, undoChanges } from '@/lib/changes';
import { PLACES } from '@/lib/places';
import { z } from '@/lib/zod';
import { revalidateRules, transactionsWord } from './revalidate';

export interface StoreActionState {
  error?: string;
  message?: string;
  /** What Undo needs: the changes this made, as one field. */
  undo?: string;
}

const nextTimeFields = z.object({
  merchant: z.string().trim().min(1).max(500),
  nextTime: z.union([z.literal('ask'), z.coerce.number().int().positive()]),
  past: z.literal('1').nullable(),
});

/** What a store does from now on, and with `past` what is still open from before. */
export async function setStoreNextTimeAction(_prev: StoreActionState, formData: FormData): Promise<StoreActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const admin = await requireAdmin();
  const parsed = nextTimeFields.safeParse({ merchant: formData.get('merchant'), nextTime: formData.get('nextTime'), past: formData.get('past') });
  // An archived category is shown and cannot be sent, so an untouched one arrives as nothing.
  if (!parsed.success) return { error: 'Pick a category, or Ask me.' };
  const { merchant, nextTime, past } = parsed.data;

  const at = new Date();
  const set = setNextTime({
    viewer: admin,
    normalizedMerchant: merchant,
    nextTime: nextTime === 'ask' ? { mode: 'ask' } : { mode: 'file', categoryId: nextTime },
    at,
  });
  if (!set.ok) return { error: set.error };

  const ctx = buildContext();
  const name = storeName(merchant.toUpperCase(), ctx);
  const rule = storeRuleFor(merchant.toUpperCase(), null, ctx);
  const applied = past === '1' && rule !== null ? applyToPast({ rule, merchant: merchant.toUpperCase(), name, userId: admin.id, at }) : null;
  revalidateRules();

  const now =
    nextTime === 'ask'
      ? `${name} asks from now on.`
      : `${name} files as ${listCategories().find((category) => category.id === nextTime)?.name ?? 'Uncategorized'} from now on.`;
  const changeIds = [set.changeId, applied?.changeId ?? null].filter((id) => id !== null);
  return {
    message: applied === null ? now : `${now} ${applied.words}`,
    ...(changeIds.length === 0 || applied?.final === true ? {} : { undo: changeIds.join(',') }),
  };
}

/** Never touches what a person decided: the engine leaves those rows out of both. */
function applyToPast({ rule, merchant, name, userId, at }: { rule: MerchantRuleRecord; merchant: string; name: string; userId: number; at: Date }) {
  const asks = rule.ruleKind === 'always_ask';
  const before = captureBefore({ rowIds: asks ? alwaysAskSendBackIds(rule.id) : eligibleForRerun(), merchants: [merchant] });
  const count = asks ? sendAlwaysAskRowsToReview({ ruleId: rule.id, at }).sent : applyRuleNow(rule.id).changed;
  const words = asks ? `${transactionsWord(count)} sent back to Review.` : `${transactionsWord(count)} filed.`;
  return {
    words,
    changeId: recordChange({ userId, kind: asks ? 'send_back' : 'apply_rule', label: `${name}: ${words}`, before, at }),
    /** Too many rows to keep, so there is no way back. */
    final: before.tooLarge,
  };
}

const undoField = z
  .string()
  .regex(/^\d+(,\d+)?$/)
  .transform((value) => value.split(',').map(Number));

export async function undoStoreAction(_prev: StoreActionState, formData: FormData): Promise<StoreActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const admin = await requireAdmin();
  const changeIds = undoField.safeParse(formData.get('undo'));
  if (!changeIds.success) return { error: 'Invalid request.' };
  const result = undoChanges({ viewer: admin, changeIds: changeIds.data, now: new Date() });
  if (!result.ok) return { error: result.error };
  revalidateRules();
  return { message: 'Undone.' };
}

const shownStores = z.array(z.string().max(500)).max(10_000);

/**
 * This admin has the stores that now ask in front of them, so Home stops naming those. The page
 * sends this once it is on screen: a write while it is drawn would let a link's prefetch clear the line.
 */
export async function seenSwitchedAction(keys: string[]): Promise<void> {
  if (!isSameOrigin(await headers())) return;
  const admin = await requireAdmin();
  const shown = shownStores.safeParse(keys);
  if (!shown.success) return;
  const unseen = switchedStores(admin);
  // A store that started to ask after the page was drawn was not on it, so the line stays.
  if (unseen.length === 0 || unseen.some((store) => !shown.data.includes(store.key))) return;
  acknowledgeSwitched(admin, new Date());
  revalidatePath(PLACES.home.href);
}
