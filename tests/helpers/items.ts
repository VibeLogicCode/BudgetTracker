import type { ItemKind } from '@/lib/warranty/constants';
import { createWarrantyItem, type WarrantyInput } from '@/lib/warranty/items';
import { typeIdForNewItem } from '@/lib/warranty/types';

/** A bill, loan or warranty as the add forms save one. */
export function addItem(kind: Exclude<ItemKind, 'contract'>, over: Partial<WarrantyInput> & { name: string; ownerUserId: number }): number {
  return createWarrantyItem({
    vendor: null,
    model: null,
    serial: null,
    purchaseDate: '2026-01-05',
    warrantyMonths: null,
    isLifetime: false,
    priceCents: null,
    transactionId: null,
    typeId: typeIdForNewItem(kind),
    notes: null,
    ...over,
  });
}
