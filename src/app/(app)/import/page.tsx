import { redirect } from 'next/navigation';
import { acceptsTransactions, listAccounts } from '@/lib/accounts';
import { requireUser } from '@/lib/auth/session';
import { findUserById, listAttributablePeople, listUsers } from '@/lib/auth/users';
import { isSelfScoped } from '@/lib/auth/viewer';
import { listCategories } from '@/lib/categories';
import { todayIso } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { importHistoryPage } from '@/lib/import/commit';
import { hasReadableMapping, listProfiles } from '@/lib/import/presets';
import { PLACES } from '@/lib/places';
import { isSimplefinManaged } from '@/lib/simplefin/connection';
import { AddPage } from './add-page';

export const dynamic = 'force-dynamic';

export default async function ImportPage() {
  const user = await requireUser();
  // Imports and their history are the whole household's.
  if (isSelfScoped(user)) redirect(PLACES.home.href);

  const accounts = listAccounts({}, user).filter((account) => acceptsTransactions(account.type));
  const { tz } = readEnv();
  const { rows, hasMore } = importHistoryPage({ limit: 25 });

  return (
    <AddPage
      accounts={accounts
        .filter((account) => !isSimplefinManaged(account.id))
        .map((account) => ({
          id: account.id,
          name: account.name,
          bank: account.institution || account.name,
          card: account.type === 'credit',
          formatId: account.importProfileId,
        }))}
      synced={accounts.filter((account) => isSimplefinManaged(account.id)).map((account) => account.name)}
      isAdmin={user.role === 'admin'}
      // One whose columns cannot be read, or that was turned off, has nothing to offer here.
      formats={listProfiles()
        .filter(hasReadableMapping)
        .filter((format) => format.isActive)
        .map((format) => ({ id: format.id, name: format.name, mapping: format.mapping }))}
      people={listUsers()
        .filter((person) => person.isActive)
        .map((person) => ({ id: person.id, name: person.name }))}
      history={{ rows, hasMore }}
      tz={tz}
      typing={{
        accounts: accounts.map((account) => ({ id: account.id, name: account.name })),
        categories: listCategories(),
        people: listAttributablePeople().map((person) => ({ id: person.id, name: person.name })),
        today: todayIso(new Date(), tz),
        defaultAccountId: findUserById(user.id)?.lastAccountId ?? null,
      }}
    />
  );
}
