import { requireAdmin } from '@/lib/auth/session';
import { listAccounts } from '@/lib/accounts';
import { listUsers } from '@/lib/auth/users';
import { reconcileAccount } from '@/lib/balance-reconcile';
import { todayIso } from '@/lib/dates';
import { listAccountCardPeople } from '@/lib/import/card-people';
import { hasReadableMapping, listProfiles } from '@/lib/import/presets';
import { latestSnapshots } from '@/lib/networth';
import { isSimplefinManaged } from '@/lib/simplefin/connection';
import { AccountsClient } from './accounts-client';

export const dynamic = 'force-dynamic';

export default async function AccountsPage() {
  const user = await requireAdmin();

  const today = todayIso();
  // One row per account with a balance on or before today; an account not in it has none.
  const balanceByAccountId = new Map(
    latestSnapshots(today, user).map((snapshot) => [snapshot.accountId, snapshot] as const),
  );

  const allProfiles = listProfiles();
  // What the import page would accept: on, and readable. A format an account already uses still shows
  // by name when it is neither.
  const offeredProfiles = allProfiles
    .filter(hasReadableMapping)
    .filter((p) => p.isActive)
    .map((p) => ({ id: p.id, name: p.name }));
  const profileNameById = new Map(allProfiles.map((p) => [p.id, p.name] as const));
  const profileById = new Map(allProfiles.map((p) => [p.id, p] as const));

  const accounts = listAccounts({ includeInactive: true }, user).map((account) => {
    const balance = balanceByAccountId.get(account.id) ?? null;
    const simplefin = isSimplefinManaged(account.id);
    // Does the account's format say who used the card? null where that means nothing.
    const pinned = account.importProfileId === null ? undefined : profileById.get(account.importProfileId);
    const column = simplefin || pinned === undefined || !hasReadableMapping(pinned) ? null : pinned.mapping.cardCol !== null;
    return {
      id: account.id,
      name: account.name,
      institution: account.institution,
      type: account.type,
      ownerUserId: account.ownerUserId,
      isActive: account.isActive,
      isSimplefinManaged: simplefin,
      importProfileId: account.importProfileId,
      importProfileName: account.importProfileId === null ? null : profileNameById.get(account.importProfileId) ?? null,
      expectedImportWeeks: account.expectedImportWeeks,
      latestBalanceCents: balance?.balanceCents ?? null,
      latestBalanceDate: balance?.date ?? null,
      latestBalanceMovedCents: balance?.movedSinceCents ?? null,
      discrepancies: reconcileAccount({ accountId: account.id }),
      cardholder: { column, linked: listAccountCardPeople(account.id).length },
    };
  });
  const people = listUsers().map((person) => ({ id: person.id, name: person.name }));
  return <AccountsClient accounts={accounts} people={people} formats={offeredProfiles} today={today} />;
}
