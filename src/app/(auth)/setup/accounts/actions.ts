'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { errorText, z } from '@/lib/zod';
import { isSameOrigin } from '@/lib/auth/csrf';
import { requireAdmin } from '@/lib/auth/session';
import { createAccount } from '@/lib/accounts';
import { PLACES } from '@/lib/places';

export interface SetupAccountsState {
  error?: string;
}

const CROSS_ORIGIN_ERROR = 'Cross-origin request rejected';

const rowsSchema = z.array(
  z.object({
    name: z.string().trim().min(1, 'Give every account a name, or remove the empty row').max(80),
    type: z.enum(['chequing', 'credit', 'cash']),
    /** '' is Shared, which is what a family's main account is. */
    owner: z.string().refine((value) => value === '' || /^\d+$/.test(value), 'Pick a person, or Shared.'),
  }),
);

/** The accounts a household starts with, then on to its first statements. */
export async function saveSetupAccountsAction(_prev: SetupAccountsState, formData: FormData): Promise<SetupAccountsState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const admin = await requireAdmin();

  let raw: unknown;
  try {
    raw = JSON.parse(String(formData.get('accounts') ?? '[]'));
  } catch {
    return { error: 'Could not read the account list. Please try again.' };
  }

  const parsed = rowsSchema.safeParse(raw);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Please check the accounts.' };

  for (const row of parsed.data) {
    const ownerUserId = row.owner === '' ? null : Number(row.owner);
    try {
      createAccount({
        name: row.name,
        institution: '',
        type: row.type,
        // Nobody else exists yet, so any other id is made up and the account is Shared.
        ownerUserId: ownerUserId === admin.id ? ownerUserId : null,
      });
    } catch (error) {
      return { error: errorText(error, 'Could not create that account.') };
    }
  }

  redirect(parsed.data.length === 0 ? PLACES.home.href : PLACES.import.href);
}
