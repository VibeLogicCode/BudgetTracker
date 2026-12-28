'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import BetterSqlite3 from 'better-sqlite3';
import { z } from '@/lib/zod';
import { isSameOrigin } from '@/lib/auth/csrf';
import { requireAdmin } from '@/lib/auth/session';
import { archiveCategory, createCategory, listCategories, renameCategory, setCategoryTaxRelevant } from '@/lib/categories';
import { refileGuessesInCategory } from '@/lib/categorize/engine';
import { CATEGORY_RENDERING_ROUTES } from './revalidation-routes';

export interface CategoriesFormState {
  error?: string;
  message?: string;
}

const CROSS_ORIGIN_ERROR = 'Cross-origin request rejected';
const NAME_TAKEN_ERROR = 'A category with that name already exists here.';

const nameField = z.string().trim().min(1, 'Give the category a name').max(60);
const idField = z.coerce.number().int().positive();

const find = (id: number) => listCategories({ includeArchived: true }).find((category) => category.id === id);

/** Names are unique within a group, by a database index whose own message no person should read. */
function failure(error: unknown, fallback: string): CategoriesFormState {
  if (error instanceof BetterSqlite3.SqliteError && error.code === 'SQLITE_CONSTRAINT_UNIQUE') return { error: NAME_TAKEN_ERROR };
  return { error: error instanceof Error ? error.message : fallback };
}

function revalidate(): void {
  for (const route of CATEGORY_RENDERING_ROUTES) revalidatePath(route);
}

export async function createCategoryAction(_prev: CategoriesFormState, formData: FormData): Promise<CategoriesFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  await requireAdmin();
  const parsed = z
    .object({ name: nameField, parentId: z.string() })
    .safeParse({ name: formData.get('name') ?? '', parentId: String(formData.get('parentId') ?? '') });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Invalid request.' };
  try {
    createCategory({ name: parsed.data.name, parentId: parsed.data.parentId === '' ? null : Number(parsed.data.parentId) });
  } catch (error) {
    return failure(error, 'Could not add the category.');
  }
  revalidate();
  return { message: `${parsed.data.name} added.` };
}

/** The Edit dialog: the name, and whether the category belongs in the tax year report. */
export async function updateCategoryAction(_prev: CategoriesFormState, formData: FormData): Promise<CategoriesFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  await requireAdmin();
  const parsed = z
    .object({ categoryId: idField, name: nameField })
    .safeParse({ categoryId: formData.get('categoryId'), name: formData.get('name') ?? '' });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Invalid request.' };
  const { categoryId, name } = parsed.data;
  if (!find(categoryId)) return { error: 'That category no longer exists.' };

  try {
    renameCategory(categoryId, name);
  } catch (error) {
    return failure(error, 'Could not rename the category.');
  }
  // An unticked checkbox sends nothing.
  setCategoryTaxRelevant(categoryId, formData.get('taxRelevant') === 'on');
  revalidate();
  return { message: `${name} saved.` };
}

/** Archive only: transactions, rules and budgets point at a category for good. */
export async function archiveCategoryAction(_prev: CategoriesFormState, formData: FormData): Promise<CategoriesFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  await requireAdmin();
  const id = idField.safeParse(formData.get('categoryId'));
  if (!id.success) return { error: 'Invalid request.' };
  const category = find(id.data);
  if (!category) return { error: 'That category no longer exists.' };

  const archived = formData.get('archived') === '1';
  archiveCategory(id.data, archived);
  // Nothing may be filed into an archived category by a guess, one made earlier included.
  if (archived) refileGuessesInCategory(id.data);
  revalidate();
  return {
    message: archived ? `${category.name} archived. Its past transactions keep it.` : `${category.name} is back in use.`,
  };
}
