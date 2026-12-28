import { acceptsTransactions, listAccounts } from '@/lib/accounts';
import type { SessionUser } from '@/lib/auth/session';
import { findUserById } from '@/lib/auth/users';
import { canActOnOwner } from '@/lib/auth/viewer';
import type { PayFrom } from './mark-paid';

/** The accounts a payment can come from, with the one this person used last already chosen. */
export function payFrom(user: SessionUser, ownerUserId: number): PayFrom {
  const accounts = listAccounts({}, user)
    .filter((account) => acceptsTransactions(account.type))
    .map(({ id, name }) => ({ id, name }));
  const last = findUserById(user.id)?.lastAccountId ?? null;
  return { accounts, accountId: accounts.some((account) => account.id === last) ? last : null, mayAdd: canActOnOwner(ownerUserId, user) };
}
