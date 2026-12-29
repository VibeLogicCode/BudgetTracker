'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { isSelfScoped, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { billsOverview } from '@/lib/bills-list';
import { setBillMark } from '@/lib/categorize/bill-marks';
import { buildContext } from '@/lib/categorize/engine';
import { markedTextsOf, ownBillMark, storeKey } from '@/lib/categorize/stores';
import { undoChange } from '@/lib/changes';
import { todayIso } from '@/lib/dates';
import { PLACES } from '@/lib/places';
import { z } from '@/lib/zod';

export interface MarkState {
  error?: string;
  message?: string;
  /** What an Undo needs. */
  changeId?: number;
}

const markFields = z.object({ merchant: z.string().min(1).max(500), mark: z.enum(['recurring', 'not_recurring']) });

function revalidateBills(): void {
  for (const place of [PLACES.bills, PLACES.home, PLACES.budget, PLACES.reports, PLACES.transactions]) revalidatePath(place.href);
}

/**
 * Answers "Is this a bill?" for one listed store, by the same mark a rule would carry: for every
 * spelling of it, or for this one alone when the store is listed as more than one bill, or when
 * keeping it would turn round a "Not a bill" somebody gave another of its bills.
 */
export async function setBillMarkAction(_prev: MarkState, formData: FormData): Promise<MarkState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = markFields.safeParse({ merchant: formData.get('merchant'), mark: formData.get('mark') });
  if (!parsed.success) return { error: 'Invalid request.' };
  const { merchant, mark } = parsed.data;
  // Only a store the list is showing can be marked from it.
  const bills = billsOverview({ today: todayIso(), viewer: user });
  const listed = [...bills.ask, ...bills.everyMonth, ...bills.upcoming.flatMap((month) => month.rows)];
  const row = listed.find((bill) => bill.merchant === merchant);
  if (row === undefined) return { error: 'That is not on the list any more.' };
  const ctx = buildContext();
  const key = storeKey(merchant, ctx);
  const alone =
    listed.some((bill) => bill.merchant !== null && bill.merchant !== merchant && storeKey(bill.merchant, ctx) === key) ||
    (mark === 'recurring' && markedTextsOf(key, ctx).some((text) => text !== merchant && text !== key && ownBillMark(text, ctx) === 'not_recurring'));

  const message = mark === 'recurring' ? `${row.name} is kept as a bill.` : `${row.name} is no longer counted as a bill.`;
  const result = setBillMark({ viewer: user, text: merchant, mark, label: message, alone, at: new Date() });
  if (!result.ok) return { error: result.error };
  revalidateBills();
  return { message, ...(result.changeId === null ? {} : { changeId: result.changeId }) };
}

export async function undoBillMarkAction(_prev: MarkState, formData: FormData): Promise<MarkState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const changeId = z.coerce.number().int().positive().safeParse(formData.get('changeId'));
  if (!changeId.success) return { error: 'Invalid request.' };
  const result = undoChange({ viewer: user, changeId: changeId.data, now: new Date() });
  if (!result.ok) return { error: result.error };
  revalidateBills();
  return { message: 'Undone.' };
}
