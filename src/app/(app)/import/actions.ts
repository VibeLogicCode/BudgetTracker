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
import { forkProfileIfBuiltin, getProfile, saveBankFormat, setAccountProfile } from '@/lib/import/presets';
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

const columnsSchema = z.object({
  /** Left out for the columns of a bank nobody has imported from before. */
  profileId: z.coerce.number().int().positive().optional(),
  accountId: z.coerce.number().int().positive(),
  /** Names a new format. Left out, it is the account's own bank. */
  bank: z.string().trim().min(1, 'Type the name of the bank.').max(80).optional(),
  mapping: importMappingSchema,
});

/**
 * Columns kept for this account without importing anything. An import that goes through remembers
 * them by itself; this is for the file with nothing left to import, whose columns must not be asked
 * for again. A built-in format is never changed: the account gets a copy of its own.
 */
export async function saveColumnsAction(_prev: FormatState, formData: FormData): Promise<FormatState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const posted = mappingJson(formData);
  if (!posted.ok) return { error: COLUMNS_UNREADABLE_ERROR };
  const parsed = columnsSchema.safeParse({
    profileId: formData.get('profileId') ?? undefined,
    accountId: formData.get('accountId'),
    bank: formData.get('bank') ?? undefined,
    mapping: posted.value,
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? COLUMNS_UNREADABLE_ERROR };
  const { profileId, accountId, bank, mapping } = parsed.data;
  const account = getAccount(accountId);
  if (!account) return { error: 'That account no longer exists.' };
  let id: number;
  if (profileId === undefined) {
    id = saveBankFormat({ bank: bank ?? (account.institution || account.name), accountName: account.name, mapping });
  } else {
    const existing = getProfile(profileId);
    if (!existing) return { error: 'That format no longer exists.' };
    if (existing.mapping === null) return { error: existing.mappingError ?? COLUMNS_UNREADABLE_ERROR };
    id = forkProfileIfBuiltin({ profileId, accountId, accountName: account.name, mapping });
  }
  setAccountProfile(accountId, id);
  revalidateFormats();
  return { format: { id, name: getProfile(id)?.name ?? account.name } };
}

export interface CardPersonState {
  error?: string;
  message?: string;
}

const cardPersonSchema = z.object({
  accountId: z.coerce.number().int().positive(),
  cardValue: z.string().trim().min(1, 'No card to give a person.').max(200),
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
