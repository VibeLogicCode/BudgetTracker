'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { isSameOrigin } from '@/lib/auth/csrf';
import { requireAdmin } from '@/lib/auth/session';
import { importMappingSchema } from '@/lib/import/mapping';
import {
  createProfile,
  deleteProfile,
  getProfile,
  getProfileUsage,
  setProfileActive,
  updateProfileMapping,
} from '@/lib/import/presets';
import { PROFILE_RENDERING_ROUTES } from './revalidation-routes';

export interface FormatsFormState {
  error?: string;
  message?: string;
}

const CROSS_ORIGIN_ERROR = 'Cross-origin request rejected';
const INVALID_ERROR = 'Invalid request.';
const GONE_ERROR = 'That format no longer exists.';

const accounts = (n: number) => `${n} account${n === 1 ? '' : 's'}`;

function idFrom(formData: FormData): number | null {
  const id = Number(formData.get('profileId'));
  return Number.isInteger(id) && id > 0 ? id : null;
}

function revalidate(): void {
  for (const route of PROFILE_RENDERING_ROUTES) revalidatePath(route);
}

export async function saveProfileMappingAction(_prev: FormatsFormState, formData: FormData): Promise<FormatsFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  await requireAdmin();
  const profileId = idFrom(formData);
  if (profileId === null) return { error: INVALID_ERROR };
  let input: unknown;
  try {
    input = JSON.parse(String(formData.get('mapping') ?? '{}'));
  } catch {
    return { error: 'Those columns could not be read.' };
  }
  const mapping = importMappingSchema.safeParse(input);
  if (!mapping.success) return { error: 'Those columns do not make a complete format. Check each one.' };
  const profile = getProfile(profileId);
  if (!profile) return { error: GONE_ERROR };

  if (profile.isBuiltin) {
    // A format that came with the app is never changed in place: an update may rely on it.
    const name = `${profile.name} (custom)`;
    createProfile({ name, institution: profile.institution, mapping: mapping.data });
    revalidate();
    return { message: `Saved as a copy named ${name}. Pick it for the account under Accounts.` };
  }
  updateProfileMapping(profileId, mapping.data);
  revalidate();
  return { message: `${profile.name} saved.` };
}

/** Refused for a format that came with the app. One in use goes, and what pointed at it is cleared and counted. */
export async function deleteProfileAction(_prev: FormatsFormState, formData: FormData): Promise<FormatsFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  await requireAdmin();
  const profileId = idFrom(formData);
  if (profileId === null) return { error: INVALID_ERROR };
  let result;
  try {
    result = deleteProfile(profileId);
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not delete that format.' };
  }
  revalidate();

  const parts = [
    result.accountsCleared > 0 ? `${accounts(result.accountsCleared)} no longer ${result.accountsCleared === 1 ? 'has' : 'have'} a format` : null,
    result.importsCleared > 0
      ? `${result.importsCleared} past import${result.importsCleared === 1 ? '' : 's'} no longer ${result.importsCleared === 1 ? 'says' : 'say'} which format was used`
      : null,
  ].filter((part) => part !== null);
  return { message: parts.length > 0 ? `Format deleted. ${parts.join(', and ')}.` : 'Format deleted.' };
}

/**
 * Off or on again. Allowed for the formats that came with the app, because nothing is lost: the
 * accounts that use one keep pointing at it and pick it up again when it is back on.
 */
export async function setProfileActiveAction(_prev: FormatsFormState, formData: FormData): Promise<FormatsFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  await requireAdmin();
  const profileId = idFrom(formData);
  if (profileId === null) return { error: INVALID_ERROR };
  const profile = getProfile(profileId);
  if (!profile) return { error: GONE_ERROR };

  const isActive = formData.get('isActive') === '1';
  setProfileActive(profileId, isActive);
  revalidate();
  if (isActive) return { message: `${profile.name} is on again.` };
  const used = getProfileUsage(profileId).accounts;
  return {
    message: `${profile.name} is off.${used > 0 ? ` ${accounts(used)} will ask for a format until it is on again.` : ''}`,
  };
}
