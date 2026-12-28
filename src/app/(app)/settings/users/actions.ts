'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { z } from '@/lib/zod';
import { isSameOrigin } from '@/lib/auth/csrf';
import { requireAdmin } from '@/lib/auth/session';
import { destroyAllSessionsForUser } from '@/lib/auth/session';
import { clearAttemptsFor } from '@/lib/auth/ratelimit';
import { clearTotpEnrollment } from '@/lib/auth/totp';
import {
  createPersonSchema,
  createPersonWithoutLogin,
  createUser,
  createUserSchema,
  findUserById,
  setMustChangePassword,
  setUserActive,
  setUserCanSignIn,
  setUserName,
  setUserPassword,
  setUserVisibility,
  userNameSchema,
} from '@/lib/auth/users';
import { passwordSchema } from '@/lib/auth/password';
import { appendAudit } from '@/lib/audit';

export interface UsersFormState {
  error?: string;
  message?: string;
}

const CROSS_ORIGIN_ERROR = 'Cross-origin request rejected';

export async function createUserAction(_prev: UsersFormState, formData: FormData): Promise<UsersFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  await requireAdmin();
  const parsed = createUserSchema.safeParse({
    name: formData.get('name') ?? '',
    username: formData.get('username') ?? '',
    password: formData.get('password') ?? '',
    role: formData.get('role') ?? 'member',
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Please check the form.' };
  try {
    // Spec v1.5: the admin typed this password, so the new user is gated on
    // /change-password until they replace it with one only they know.
    await createUser({ ...parsed.data, mustChangePassword: true });
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not create the user.' };
  }
  revalidatePath('/settings/users');
  return {
    message: `${parsed.data.name} added. Give them the password in private. They choose their own when they first sign in.`,
  };
}

export async function renamePersonAction(_prev: UsersFormState, formData: FormData): Promise<UsersFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  await requireAdmin();
  const parsed = z
    .object({ userId: z.coerce.number().int().positive(), name: userNameSchema })
    .safeParse({ userId: formData.get('userId'), name: formData.get('name') ?? '' });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Invalid request.' };
  if (!findUserById(parsed.data.userId)) return { error: 'That person no longer exists.' };
  setUserName(parsed.data.userId, parsed.data.name);
  // A person's name is on nearly every page.
  revalidatePath('/', 'layout');
  return { message: 'Saved.' };
}

export async function setActiveAction(_prev: UsersFormState, formData: FormData): Promise<UsersFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const admin = await requireAdmin();
  const parsed = z.object({ userId: z.coerce.number().int().positive(), active: z.enum(['0', '1']) }).safeParse({
    userId: formData.get('userId'),
    active: formData.get('active'),
  });
  if (!parsed.success) return { error: 'Invalid request.' };
  try {
    setUserActive(parsed.data.userId, parsed.data.active === '1');
    if (parsed.data.active === '0') destroyAllSessionsForUser(parsed.data.userId);
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not update the user.' };
  }
  appendAudit({
    userId: admin.id,
    action: 'set_user_active',
    entity: 'users',
    entityId: parsed.data.userId,
    detail: parsed.data.active === '1' ? 'reactivated' : 'deactivated',
  });
  revalidatePath('/settings/users');
  const name = findUserById(parsed.data.userId)?.name ?? 'They';
  return { message: parsed.data.active === '1' ? `${name} can sign in again.` : `${name} is deactivated and signed out.` };
}

export async function resetPasswordAction(_prev: UsersFormState, formData: FormData): Promise<UsersFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const admin = await requireAdmin();
  const parsed = z.object({ userId: z.coerce.number().int().positive(), password: passwordSchema }).safeParse({
    userId: formData.get('userId'),
    password: formData.get('password') ?? '',
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Invalid request.' };
  await setUserPassword(parsed.data.userId, parsed.data.password);
  // Same reasoning as createUserAction: an admin-known password is a temporary one.
  setMustChangePassword(parsed.data.userId, true);
  destroyAllSessionsForUser(parsed.data.userId);
  const target = findUserById(parsed.data.userId);
  if (target) clearAttemptsFor(target.username);
  appendAudit({ userId: admin.id, action: 'reset_password', entity: 'users', entityId: parsed.data.userId, detail: 'password reset' });
  revalidatePath('/settings/users');
  return { message: 'Password changed. They are signed out everywhere, and choose their own when they next sign in.' };
}

export async function resetMfaAction(_prev: UsersFormState, formData: FormData): Promise<UsersFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const admin = await requireAdmin();
  const parsed = z.object({ userId: z.coerce.number().int().positive() }).safeParse({ userId: formData.get('userId') });
  if (!parsed.success) return { error: 'Invalid request.' };
  clearTotpEnrollment(parsed.data.userId);
  // Mirrors resetPasswordAction: an admin action that lowers this account's
  // authentication bar must not leave already-open sessions running behind it —
  // a live session on a lost phone would otherwise outlive the MFA it was granted under.
  destroyAllSessionsForUser(parsed.data.userId);
  appendAudit({ userId: admin.id, action: 'reset_mfa', entity: 'users', entityId: parsed.data.userId, detail: 'two-step sign-in turned off' });
  revalidatePath('/settings/users');
  return { message: 'Two-step sign-in is off for them, and they are signed out everywhere.' };
}

/** Somebody who never signs in, e.g. a child: a member, with a password nobody knows. */
export async function createPersonAction(_prev: UsersFormState, formData: FormData): Promise<UsersFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  await requireAdmin();
  const parsed = createPersonSchema.safeParse({
    name: formData.get('name') ?? '',
    username: formData.get('username') ?? '',
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Please check the form.' };
  try {
    await createPersonWithoutLogin(parsed.data);
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not add that person.' };
  }
  revalidatePath('/settings/users');
  return { message: `${parsed.data.name} added. They do not sign in.` };
}

/** setUserVisibility() refuses to limit an admin to their own rows; its message is shown as it is. */
export async function setVisibilityAction(_prev: UsersFormState, formData: FormData): Promise<UsersFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const admin = await requireAdmin();
  const parsed = z
    .object({ userId: z.coerce.number().int().positive(), visibility: z.enum(['household', 'self']) })
    .safeParse({ userId: formData.get('userId'), visibility: formData.get('visibility') });
  if (!parsed.success) return { error: 'Invalid request.' };
  try {
    setUserVisibility(parsed.data.userId, parsed.data.visibility);
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not update that person.' };
  }
  appendAudit({
    userId: admin.id,
    action: 'set_visibility',
    entity: 'users',
    entityId: parsed.data.userId,
    detail: `visibility ${parsed.data.visibility}`,
  });
  revalidatePath('/settings/users');
  return { message: 'Updated.' };
}

/** setUserCanSignIn() refuses to lock out the last admin; its message is shown as it is. */
export async function setCanSignInAction(_prev: UsersFormState, formData: FormData): Promise<UsersFormState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const admin = await requireAdmin();
  const userIdParsed = z.coerce.number().int().positive().safeParse(formData.get('userId'));
  if (!userIdParsed.success) return { error: 'Invalid request.' };
  // Accepts both an explicit '0'/'1' (this action's own test contract, and setActiveAction's
  // convention) and AutoSaveCheckbox's native shape ('on' when checked, the field OMITTED
  // entirely when not) -- the same "absent means off" rule an unchecked HTML checkbox has
  // always followed.
  const raw = formData.get('canSignIn');
  if (raw !== null && raw !== '0' && raw !== '1' && raw !== 'on') return { error: 'Invalid request.' };
  const canSignIn = raw === '1' || raw === 'on';
  try {
    setUserCanSignIn(userIdParsed.data, canSignIn);
    if (!canSignIn) destroyAllSessionsForUser(userIdParsed.data);
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not update the user.' };
  }
  appendAudit({
    userId: admin.id,
    action: 'set_can_sign_in',
    entity: 'users',
    entityId: userIdParsed.data,
    detail: canSignIn ? 'sign-in allowed' : 'sign-in withdrawn',
  });
  revalidatePath('/settings/users');
  return { message: 'Updated.' };
}
