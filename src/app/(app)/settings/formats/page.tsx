import { requireAdmin } from '@/lib/auth/session';
import { getProfileUsage, listProfiles } from '@/lib/import/presets';
import { FormatsClient } from './formats-client';

export const dynamic = 'force-dynamic';

export default async function FormatsPage() {
  await requireAdmin();
  // Counted before anybody presses anything: the dialogs say what turning off or deleting would do.
  return <FormatsClient formats={listProfiles().map((profile) => ({ ...profile, usage: getProfileUsage(profile.id) }))} />;
}
