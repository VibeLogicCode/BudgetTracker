'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { errorText, z } from '@/lib/zod';
import { isSameOrigin } from '@/lib/auth/csrf';
import { requireAdmin } from '@/lib/auth/session';
import { createAccount, getAccount, renameAccount, setAccountActive, setAccountImportCadence, setAccountOwner } from '@/lib/accounts';
import { cadenceWeeksFromForm } from '@/lib/import/cadence';
import { findUserById } from '@/lib/auth/users';
import { isIsoDate } from '@/lib/dates';
import { hasReadableMapping, listProfiles, setAccountPinnedProfile } from '@/lib/import/presets';
import { parseAmountToCents } from '@/lib/money';
import { recordBalanceSnapshot } from '@/lib/networth';
import { isSimplefinManaged } from '@/lib/simplefin/connection';
import { PROFILE_RENDERING_ROUTES } from '@/app/(app)/settings/formats/revalidation-routes';

export interface AccountsFormState {
  error?: string;
  message?: string;
}

const CROSS_ORIGIN_ERROR = 'Cross-origin request rejected';

/** '' is Shared: nobody in particular. */
const ownerField = z.string().refine((value) => value === '' || /^\d+$/.test(value), 'Pick a person, or Shared.');

function ownerIdOf(value: string): number | null {
  return value === '' ? null : Number(value);
}

/** The FK would throw a raw SQLite error; check first so the form gets a sentence instead. */
function ownerError(ownerUserId: number | null): string | null {
  if (ownerUserId === null) return null;
  return findUserById(ownerUserId) ? null : 'That person no longer exists.';
}

/** '' is no format: the import asks. */
const profileField = z.string().refine((value) => value === '' || /^\d+$/.test(value), 'Pick a bank file format.');

function profileIdOf(value: string): number | null {
  return value === '' ? null : Number(value);
}

/** Every page that shows an account's name, balance or bank file format. */
function revalidateAccount(): void {
  for (const route of [...PROFILE_RENDERING_ROUTES, '/settings', '/transactions', '/dashboard', '/reports']) revalidatePath(route);
}

// Ruling R10: five types, up from three.
const createSchema = z.object({
  name: z.string().trim().min(1, 'Give the account a name').max(80),
  institution: z.string().trim().max(80),
  type: z.enum(['chequing', 'credit', 'cash', 'savings', 'asset']),
  owner: ownerField,
});

export async function createAccountAction(_prev: AccountsFormState, formData: FormData): Promise<AccountsFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  await requireAdmin();
  const parsed = createSchema.safeParse({
    name: formData.get('name') ?? '',
    institution: formData.get('institution') ?? '',
    type: formData.get('type') ?? 'chequing',
    owner: String(formData.get('owner') ?? ''),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Please check the form.' };

  const ownerUserId = ownerIdOf(parsed.data.owner);
  const invalidOwner = ownerError(ownerUserId);
  if (invalidOwner) return { error: invalidOwner };

  try {
    createAccount({
      name: parsed.data.name,
      institution: parsed.data.institution,
      type: parsed.data.type,
      ownerUserId,
    });
  } catch (error) {
    return { error: errorText(error, 'Could not create the account.') };
  }

  revalidateAccount();
  return { message: `${parsed.data.name} added.` };
}

/**
 * Archive-only, exactly like categories and users: an account id is referenced
 * by transactions, imports and SimpleFIN links forever, so deactivating hides
 * it from the pickers and nothing more. There is deliberately no delete.
 */
export async function setAccountActiveAction(_prev: AccountsFormState, formData: FormData): Promise<AccountsFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  await requireAdmin();
  const parsed = z
    .object({ accountId: z.coerce.number().int().positive(), active: z.enum(['0', '1']) })
    .safeParse({ accountId: formData.get('accountId'), active: formData.get('active') });
  if (!parsed.success) return { error: 'Invalid request.' };
  const account = getAccount(parsed.data.accountId);
  if (!account) return { error: 'That account no longer exists.' };

  setAccountActive(parsed.data.accountId, parsed.data.active === '1');
  revalidateAccount();
  return {
    message:
      parsed.data.active === '1'
        ? `${account.name} is back.`
        : `${account.name} is hidden. Its transactions stay where they are.`,
  };
}

/**
 * Spec 2026-09-28 §2.2. '' is the household default (a real state, like Shared), and any
 * small non-negative integer is accepted rather than only the six the select offers -- see
 * cadenceWeeksFromForm for why a value the list does not offer must still round-trip.
 */
const cadenceField = z.string().refine((value) => cadenceWeeksFromForm(value) !== undefined, 'Pick how often this account is imported.');

const updateAccountSchema = z.object({
  accountId: z.coerce.number().int().positive(),
  name: z.string().trim().min(1, 'Give the account a name').max(80),
  owner: ownerField,
  profile: profileField,
  cadence: cadenceField,
});

/**
 * The Edit dialog, all or nothing: everything is checked before the first write.
 *
 * - Format: checked only when it changes, so saving a new name does not fail over, or clear, a format
 *   that has since been turned off. Never touched for an account SimpleFIN fills.
 * - Balance: blank leaves it alone. For a card the field asks what is owed, so it is stored negative.
 */
export async function updateAccountAction(_prev: AccountsFormState, formData: FormData): Promise<AccountsFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  await requireAdmin();
  const parsed = updateAccountSchema.safeParse({
    accountId: formData.get('accountId'),
    name: formData.get('name') ?? '',
    owner: String(formData.get('owner') ?? ''),
    profile: String(formData.get('profile') ?? ''),
    cadence: String(formData.get('cadence') ?? ''),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Invalid request.' };

  const account = getAccount(parsed.data.accountId);
  if (!account) return { error: 'That account no longer exists.' };

  const ownerUserId = ownerIdOf(parsed.data.owner);
  const invalidOwner = ownerError(ownerUserId);
  if (invalidOwner) return { error: invalidOwner };

  const managedBySimplefin = isSimplefinManaged(parsed.data.accountId);
  const profileId = profileIdOf(parsed.data.profile);
  if (!managedBySimplefin && profileId !== null && profileId !== account.importProfileId) {
    const offered = listProfiles().filter(hasReadableMapping).filter((p) => p.isActive);
    if (!offered.some((p) => p.id === profileId)) {
      return { error: 'That format is not available. It may have been turned off.' };
    }
  }

  const rawBalance = String(formData.get('balance') ?? '').trim();
  let balanceCents: number | null = null;
  let asOfDate: string | null = null;
  if (rawBalance !== '') {
    balanceCents = parseAmountToCents(rawBalance);
    if (balanceCents === null) return { error: 'Enter a valid balance, like 1234.56 or -1234.56, or leave it blank.' };
    asOfDate = String(formData.get('asOfDate') ?? '').trim();
    if (!isIsoDate(asOfDate)) return { error: 'Balance date must be YYYY-MM-DD.' };
  }

  renameAccount(parsed.data.accountId, parsed.data.name);
  setAccountOwner(parsed.data.accountId, ownerUserId);
  setAccountImportCadence(parsed.data.accountId, cadenceWeeksFromForm(parsed.data.cadence) ?? null);
  // New transactions follow the account's person. The ones already here keep theirs.
  if (!managedBySimplefin) setAccountPinnedProfile(parsed.data.accountId, profileId);
  revalidateAccount();
  if (balanceCents !== null && asOfDate !== null) {
    const { applied } = recordBalanceSnapshot({
      accountId: parsed.data.accountId,
      date: asOfDate,
      // Here and not in networth.ts, which stores a sign as it is given: 500 owed must count as minus 500.
      balanceCents: account.type === 'credit' ? -balanceCents : balanceCents,
      source: 'manual',
    });
    // A bank's own figure for that day wins over a typed one, and the person has to be told.
    if (!applied) {
      return {
        message: `${parsed.data.name} saved. The bank statement already has a balance for that day, so the one you typed was not used.`,
      };
    }
  }
  return { message: `${parsed.data.name} saved.` };
}
