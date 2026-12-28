'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { z } from '@/lib/zod';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { canActOnOwner, isSelfScoped, NOT_YOURS_ERROR, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { getWarrantyItem, setBudgetCategory } from '@/lib/warranty/items';
import { listCategories } from '@/lib/categories';

/**
 * v1.13.0 ruling R11. The category a bill files under.
 *
 * tests/ops/use-server-exports.test.ts requires every export here to be an async function -- so the
 * state interface below is a type, and CROSS_ORIGIN_ERROR is imported from @/lib/auth/csrf (the
 * canonical constant every 'use server' module shares) rather than redefined here.
 */
export interface BillActionState {
  error?: string;
  message?: string;
}

const idField = z.coerce.number().int().positive();

export async function setBillCategoryAction(
  _prev: BillActionState,
  formData: FormData,
): Promise<BillActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = idField.safeParse(formData.get('itemId'));
  if (!parsed.success) return { error: 'Invalid request.' };
  const item = getWarrantyItem(parsed.data, user);
  if (!item) return { error: 'That one no longer exists.' };
  if (!canActOnOwner(item.ownerUserId, user)) return { error: NOT_YOURS_ERROR };

  const raw = String(formData.get('categoryId') ?? '').trim();
  const categoryId = raw === '' ? null : Number(raw);
  if (categoryId !== null && (!Number.isInteger(categoryId) || categoryId <= 0)) {
    return { error: 'Invalid request.' };
  }
  // M-a (v1.13.0 whole-branch review): a categoryId that parses fine but names no real row
  // (deleted between page load and submit, or simply hand-crafted) used to reach setBudgetCategory
  // unchecked and throw a raw foreign-key error instead of a normal form message. Archived
  // categories are still valid targets here -- a bill can stay linked to a category someone later
  // archived, the same as every other budget-category reference in this codebase.
  if (categoryId !== null && !listCategories({ includeArchived: true }).some((category) => category.id === categoryId)) {
    return { error: 'That category no longer exists.' };
  }

  setBudgetCategory(parsed.data, categoryId);
  revalidatePath('/budgets');
  revalidatePath('/bills');
  revalidatePath(`/bills/${parsed.data}`);
  return { message: categoryId === null ? 'Budget category unlinked.' : 'Budget category linked.' };
}
