import { requireAdmin } from '@/lib/auth/session';
import { listCategories } from '@/lib/categories';
import { CategoriesClient } from './categories-client';

export const dynamic = 'force-dynamic';

export default async function CategoriesPage() {
  await requireAdmin();
  return <CategoriesClient categories={listCategories({ includeArchived: true })} />;
}
