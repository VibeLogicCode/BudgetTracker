import { requireAdmin } from '@/lib/auth/session';
import { listUsers } from '@/lib/auth/users';
import { PeopleClient } from './people-client';

export const dynamic = 'force-dynamic';

export default async function PeoplePage() {
  await requireAdmin();
  return <PeopleClient people={listUsers()} />;
}
