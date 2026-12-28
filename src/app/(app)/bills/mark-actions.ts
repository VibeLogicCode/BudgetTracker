'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { isSelfScoped, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { billsOverview } from '@/lib/bills-list';
import { ruleOwnedError, setRecurringMarks } from '@/lib/categorize/rules';
import { captureBefore, recordChange, undoChange } from '@/lib/changes';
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

/** Answers "Is this a bill?" for one store, by the same mark a rule would carry. */
export async function setBillMarkAction(_prev: MarkState, formData: FormData): Promise<MarkState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = markFields.safeParse({ merchant: formData.get('merchant'), mark: formData.get('mark') });
  if (!parsed.success) return { error: 'Invalid request.' };
  const { merchant, mark } = parsed.data;
  // Only a store the list is showing can be marked from it.
  const bills = billsOverview({ today: todayIso(), viewer: user });
  const row = [...bills.ask, ...bills.everyMonth, ...bills.upcoming.flatMap((month) => month.rows)].find((bill) => bill.merchant === merchant);
  if (row === undefined) return { error: 'That is not on the list any more.' };

  const now = new Date();
  const message = mark === 'recurring' ? `${row.name} is kept as a bill.` : `${row.name} is no longer counted as a bill.`;
  const before = captureBefore({ rowIds: [], merchants: [merchant] });
  const result = setRecurringMarks({ merchants: [merchant], mark, userId: user.id, actorRole: user.role, at: now });
  if (!result.ok) return { error: ruleOwnedError(result.ownerName, user) };
  const changeId = recordChange({ userId: user.id, kind: 'recurring', label: message, before, at: now });
  revalidateBills();
  return { message, ...(changeId === null ? {} : { changeId }) };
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
