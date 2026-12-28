import { eq, sql } from 'drizzle-orm';
import { z } from '@/lib/zod';
import { getDb } from '@/db/client';
import { warrantyItemTypes } from '@/db/schema';
import { nowIso } from '@/lib/clock';
import { ITEM_KINDS, ITEM_KIND_LABELS, type ItemKind } from '@/lib/warranty/constants';

export interface ItemType {
  id: number;
  name: string;
  isSubscription: boolean;
  kind: ItemKind;
  createdAt: string;
}

/** Spec section 19.2: trimmed, 1-60 characters. The CHECK in 0003 is the backstop. */
export const itemTypeNameSchema = z
  .string()
  .trim()
  .min(1, 'Name is required')
  .max(60, 'Name must be at most 60 characters');

/** v1.2.2: warranty / subscription / contract / loan. The CHECK in 0004 is the backstop. */
export const itemKindSchema = z.enum(ITEM_KINDS);

const idSchema = z.number().int().positive();

export class ItemTypeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ItemTypeError';
  }
}

const COLUMNS = {
  id: warrantyItemTypes.id,
  name: warrantyItemTypes.name,
  isSubscription: warrantyItemTypes.isSubscription,
  kind: warrantyItemTypes.kind,
  createdAt: warrantyItemTypes.createdAt,
} as const;

/** Case-insensitively by name. */
export function listItemTypes(): ItemType[] {
  return getDb()
    .select(COLUMNS)
    .from(warrantyItemTypes)
    .orderBy(sql`${warrantyItemTypes.name} collate nocase`)
    .all();
}

export function findItemType(id: number): ItemType | null {
  const parsed = idSchema.safeParse(id);
  if (!parsed.success) return null;
  return getDb().select(COLUMNS).from(warrantyItemTypes).where(eq(warrantyItemTypes.id, parsed.data)).get() ?? null;
}

/** The unique index ignores case, so this does too. */
function findByName(name: string): ItemType | null {
  return (
    getDb()
      .select(COLUMNS)
      .from(warrantyItemTypes)
      .where(sql`${warrantyItemTypes.name} = ${name} collate nocase`)
      .get() ?? null
  );
}

export function createItemType(name: string, kind: ItemKind): ItemType {
  const clean = itemTypeNameSchema.parse(name);
  const cleanKind = itemKindSchema.parse(kind);
  const clash = findByName(clean);
  if (clash) throw new ItemTypeError(`A type called "${clash.name}" already exists.`);
  return getDb()
    .insert(warrantyItemTypes)
    // is_subscription is derived from kind and kept in lockstep on every write (v1.2.2) --
    // see the docblock on warrantyItemTypes in src/db/schema.ts.
    .values({ name: clean, kind: cleanKind, isSubscription: cleanKind === 'subscription', createdAt: nowIso() })
    .returning(COLUMNS)
    .get();
}

/**
 * The type a new item is filed under, from the form it was added with. Nobody is asked for a type any
 * more, but the kind still lives on it: a plain "Loan" or "Bill" one is used, and made if the
 * household has none. A name of their own, "Mortgage" say, is never borrowed for a new loan.
 */
export function typeIdForNewItem(kind: ItemKind): number | null {
  if (kind === 'warranty') return null;
  const label = ITEM_KIND_LABELS[kind];
  for (let attempt = 1; attempt <= 20; attempt++) {
    const name = attempt === 1 ? label : `${label} (${attempt})`;
    const found = findByName(name);
    if (found === null) return createItemType(name, kind).id;
    if (found.kind === kind) return found.id;
  }
  throw new ItemTypeError(`Could not file a new ${label.toLowerCase()}.`);
}
