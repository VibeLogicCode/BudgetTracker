import { localAiEnabled } from '@/lib/ai/config';
import { requireAdmin } from '@/lib/auth/session';
import { PLACES } from '@/lib/places';
import { getConnection } from '@/lib/simplefin/connection';
import { classify, parseSemver } from '@/lib/update/semver';
import { readUpdateState } from '@/lib/update/state';
import { APP_VERSION } from '@/lib/version';
import { LinkRow, Rows, SettingsFrame } from '../parts';

export const dynamic = 'force-dynamic';

function updateLine(): string {
  const { enabled, latestVersion } = readUpdateState();
  if (!enabled) return 'Not checking';
  const here = parseSemver(APP_VERSION);
  const newest = latestVersion === null ? null : parseSemver(latestVersion);
  return here !== null && newest !== null && classify(here, newest) !== 'none'
    ? `Version ${latestVersion} is ready`
    : 'Up to date';
}

export default async function AdvancedPage() {
  await requireAdmin();
  return (
    <SettingsFrame title={PLACES.advanced.label}>
      <Rows label={PLACES.advanced.label}>
        <LinkRow href="/settings/connections" label="Bank sync" detail={getConnection() === null ? 'Off' : 'On'} />
        <LinkRow href="/settings/local-ai" label="Local AI" detail={localAiEnabled() ? 'On' : 'Off'} />
        <LinkRow href="/settings/formats" label="Bank file formats" detail="How each bank’s file is read" />
        <LinkRow href="/settings/sharing" label="Sharing" detail="Send rules and formats to another household, or bring theirs in" />
        <LinkRow href="/settings/updates" label="Updates" detail={updateLine()} />
        <LinkRow href="/settings/audit" label="Audit log" detail="What was deleted, and who did it" />
        <LinkRow href="/settings/about" label="About" detail={`Version ${APP_VERSION}`} />
      </Rows>
    </SettingsFrame>
  );
}
