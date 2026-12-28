import type { Viewer } from '@/lib/auth/viewer';
import { searchWarrantyItems, type WarrantyListItem } from '@/lib/warranty/search';

/** Every bill, loan and warranty in one read, soonest end first; `q` also searches receipt text. */
export function allItems(viewer: Viewer, today: string, q = ''): { rows: WarrantyListItem[]; error?: string } {
  const rows: WarrantyListItem[] = [];
  for (let page = 1; ; page += 1) {
    const found = searchWarrantyItems({ q, sort: 'expiry', page, today }, viewer);
    if (found.error !== undefined) return { rows: [], error: found.error };
    rows.push(...found.rows);
    if (page >= found.pageCount) return { rows };
  }
}
