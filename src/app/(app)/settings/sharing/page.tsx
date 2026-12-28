import { requireAdmin } from '@/lib/auth/session';
import { previewProfilesPackExport, previewRulesPackExport } from '@/lib/packs';
import { PLACES } from '@/lib/places';
import { SettingsFrame } from '../parts';
import { ShareFormats } from './share-formats';
import { ShareRules } from './share-rules';

export const dynamic = 'force-dynamic';

export default async function SharingPage() {
  await requireAdmin();
  return (
    <SettingsFrame
      title="Sharing"
      description="Save a file for another household that uses this app, or bring theirs in. No transactions, amounts or accounts go into a file."
      back={PLACES.advanced}
    >
      <ShareRules rows={previewRulesPackExport({ includeTransferRules: true, includeRenameRules: true })} />
      <ShareFormats rows={previewProfilesPackExport()} />
    </SettingsFrame>
  );
}
