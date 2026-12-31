import { revalidatePath } from 'next/cache';
import BetterSqlite3 from 'better-sqlite3';
import { itemHref } from '@/lib/item-links';
import { PLACES } from '@/lib/places';
import { z } from '@/lib/zod';

/** What the actions of these pages share. A 'use server' file may only export async functions, so it lives here. */

export interface WarrantyActionState {
  error?: string;
  message?: string;
}

/** What adding a name found, as the fields that take it back. */
export interface LoanNameState extends WarrantyActionState {
  found?: { itemId: number; ruleId: number; txnIds: string };
}

export const idField = z.coerce.number().int().positive();

export const ITEM_GONE = 'That one no longer exists.';

export function str(formData: FormData, key: string): string {
  return String(formData.get(key) ?? '');
}

/**
 * IMPORTANT 2c: ownerUserId and transactionId are only shape-checked by zod (positive integer).
 * Neither is confirmed to exist before the write, so a tampered value (or a genuine race) reaches the
 * database and fails its FK constraint. That raw SqliteError becomes the same kind of written message a
 * precheck would have produced.
 */
export function failure(error: unknown, fallback: string): WarrantyActionState {
  if (error instanceof BetterSqlite3.SqliteError && error.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
    return { error: 'That person or transaction no longer exists.' };
  }
  return { error: error instanceof Error && error.message.length > 0 ? error.message : fallback };
}

/** MUST-14.14: what changes a bill or a loan can change what Transactions, Budget, Reports and Home say. */
export function revalidateAll(itemId?: number): void {
  for (const place of [PLACES.bills, PLACES.home, PLACES.transactions, PLACES.budget, PLACES.reports]) revalidatePath(place.href);
  if (itemId !== undefined) revalidatePath(itemHref(itemId));
}
