'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireAdmin } from '@/lib/auth/session';
import { setPersonalBudgets } from '@/lib/personal-budgets';
import { PLACES } from '@/lib/places';

/** One switch for everyone. Turning it off hides each person's budget and deletes none of them. */
export async function setPersonalBudgetsAction(formData: FormData): Promise<{ error?: string }> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  await requireAdmin();
  setPersonalBudgets(formData.get('personalBudgets') === 'on');
  for (const place of [PLACES.settings, PLACES.budget, PLACES.home, PLACES.reports]) revalidatePath(place.href);
  return {};
}
