'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { z } from '@/lib/zod';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { isSelfScoped, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { getAccount } from '@/lib/accounts';
import { findUserById } from '@/lib/auth/users';
import { deleteAccountCardPerson, upsertAccountCardPerson } from '@/lib/import/card-people';
import { importHistoryPage, type ImportHistoryRow } from '@/lib/import/commit';
import { importMappingSchema } from '@/lib/import/mapping';
import { createProfile, forkProfileIfBuiltin, getProfile, getProfileByName, setAccountProfile } from '@/lib/import/presets';
import { PLACES } from '@/lib/places';
import { PROFILE_RENDERING_ROUTES } from '@/app/(app)/settings/formats/revalidation-routes';

const COLUMNS_UNREADABLE_ERROR = 'Those columns could not be read.';

export interface FormatState {
  error?: string;
  /** The format that now holds the columns, for the file being imported. */
  format?: { id: number; name: string };
}

/** The posted columns read as JSON; not ok when they are not JSON at all. */
function mappingJson(formData: FormData): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(String(formData.get('mapping') ?? '{}')) };
  } catch {
    return { ok: false };
  }
}

function revalidateFormats(): void {
  for (const route of PROFILE_RENDERING_ROUTES) revalidatePath(route);
}

const newFormatSchema = z.object({
  name: z.string().trim().min(1, 'Give the format a name.').max(80),
  mapping: importMappingSchema,
});

/** The columns of a bank nobody has imported from before, saved under a name. */
export async function saveFormatAction(_prev: FormatState, formData: FormData): Promise<FormatState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const posted = mappingJson(formData);
  if (!posted.ok) return { error: COLUMNS_UNREADABLE_ERROR };
  const parsed = newFormatSchema.safeParse({ name: formData.get('name') ?? '', mapping: posted.value });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? COLUMNS_UNREADABLE_ERROR };
  const { name, mapping } = parsed.data;
  if (getProfileByName(name)) return { error: `There is already a format called “${name}”.` };

  // One name does for both: the bank is only a label beside it.
  const id = createProfile({ name, institution: name, mapping });
  revalidateFormats();
  return { format: { id, name } };
}

const columnsSchema = z.object({
  profileId: z.coerce.number().int().positive(),
  accountId: z.coerce.number().int().positive(),
  mapping: importMappingSchema,
});

/**
 * Corrected columns kept for this account without importing anything. An import that goes through
 * remembers them by itself; this is for the file that does not read yet, whose fix must not be
 * lost. A built-in format is never changed: the account gets a copy of its own.
 */
export async function saveColumnsAction(_prev: FormatState, formData: FormData): Promise<FormatState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const posted = mappingJson(formData);
  if (!posted.ok) return { error: COLUMNS_UNREADABLE_ERROR };
  const parsed = columnsSchema.safeParse({
    profileId: formData.get('profileId'),
    accountId: formData.get('accountId'),
    mapping: posted.value,
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? COLUMNS_UNREADABLE_ERROR };
  const { profileId, accountId, mapping } = parsed.data;
  const account = getAccount(accountId);
  if (!account) return { error: 'That account no longer exists.' };
  const existing = getProfile(profileId);
  if (!existing) return { error: 'That format no longer exists.' };
  if (existing.mapping === null) return { error: existing.mappingError ?? COLUMNS_UNREADABLE_ERROR };

  const id = forkProfileIfBuiltin({ profileId, accountName: account.name, mapping });
  setAccountProfile(accountId, id);
  revalidateFormats();
  return { format: { id, name: getProfile(id)?.name ?? existing.name } };
}

export interface CardPersonState {
  error?: string;
  message?: string;
}

const cardPersonSchema = z.object({
  accountId: z.coerce.number().int().positive(),
  cardValue: z.string().trim().min(1, 'No card to assign.').max(200),
  /** '' is nobody in particular, which is not an error. */
  person: z.string().refine((value) => value === '' || /^\d+$/.test(value), 'Pick a person.'),
});

/**
 * Who uses one card of a shared account. Saved at once, whatever becomes of the file it was read
 * from, and used by later imports. Somebody since deactivated can still be named.
 */
export async function setCardPersonAction(_prev: CardPersonState, formData: FormData): Promise<CardPersonState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const parsed = cardPersonSchema.safeParse({
    accountId: formData.get('accountId'),
    cardValue: formData.get('cardValue') ?? '',
    person: String(formData.get('person') ?? ''),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Invalid request.' };
  const { accountId, cardValue, person } = parsed.data;
  if (!getAccount(accountId)) return { error: 'That account no longer exists.' };

  if (person === '') {
    deleteAccountCardPerson(accountId, cardValue);
    revalidatePath(PLACES.import.href);
    return { message: 'Saved.' };
  }
  const userId = Number(person);
  if (!findUserById(userId)) return { error: 'That person no longer exists.' };
  upsertAccountCardPerson({ accountId, cardValue, userId });
  revalidatePath(PLACES.import.href);
  return { message: 'Saved.' };
}

export interface ImportHistoryPageState {
  rows?: ImportHistoryRow[];
  hasMore?: boolean;
  error?: string;
}

const IMPORT_HISTORY_PAGE_SIZE = 25;

/** The next page of import history, older than `beforeId`, for History's Show more. */
export async function loadImportHistoryAction(beforeId: number): Promise<ImportHistoryPageState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  if (!Number.isInteger(beforeId) || beforeId < 1) return { error: 'Invalid request.' };

  const page = importHistoryPage({ limit: IMPORT_HISTORY_PAGE_SIZE, beforeId });
  return { rows: page.rows, hasMore: page.hasMore };
}
