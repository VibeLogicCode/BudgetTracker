import { requireAdmin } from '@/lib/auth/session';
import { PLACES } from '@/lib/places';
import { SettingsFrame } from '../parts';
import { UpdatesCard } from '../updates-card';

export const dynamic = 'force-dynamic';

export default async function UpdatesPage() {
  await requireAdmin();
  return (
    <SettingsFrame title="Updates" back={PLACES.advanced}>
      <UpdatesCard />
    </SettingsFrame>
  );
}
