import { redirect } from 'next/navigation';
import { requireAdmin } from '@/lib/auth/session';
import { listAccounts } from '@/lib/accounts';
import { PLACES } from '@/lib/places';
import { AccountsStep } from './accounts-step';

export const dynamic = 'force-dynamic';

/** Second step of the first run. Once there are accounts it would only make them twice. */
export default async function SetupAccountsPage() {
  const admin = await requireAdmin();
  if (listAccounts({ includeInactive: true }, admin).length > 0) redirect(PLACES.home.href);
  return <AccountsStep admin={{ id: admin.id, name: admin.name }} />;
}
