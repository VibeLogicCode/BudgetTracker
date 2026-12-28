import { requireAdmin } from '@/lib/auth/session';
import { listAccounts } from '@/lib/accounts';
import { localTimeLabel, todayIso } from '@/lib/dates';
import { PLACES } from '@/lib/places';
import {
  AUTO_SYNC_INTERVALS,
  DAILY_REQUEST_LIMIT,
  SETTING_AUTO_SYNC,
  autoSyncBackoff,
  getConnection,
  isAutoSyncInterval,
  listLinks,
  remainingRequestsToday,
} from '@/lib/simplefin/connection';
import { getSetting } from '@/lib/settings';
import { SettingsFrame } from '../parts';
import { ConnectionsClient } from './connections-client';

export const dynamic = 'force-dynamic';

export default async function ConnectionsPage() {
  const user = await requireAdmin();
  const connection = getConnection();
  const storedAutoSync = getSetting(SETTING_AUTO_SYNC);
  const autoSync = storedAutoSync !== null && isAutoSyncInterval(storedAutoSync) ? storedAutoSync : null;
  const now = new Date();
  const backoff = autoSync !== null && connection !== null ? autoSyncBackoff(now) : null;
  return (
    <SettingsFrame
      title="Bank sync"
      description="Fetches new transactions through SimpleFIN, a paid service that connects to banks. You can leave this off and import statements instead."
      back={PLACES.advanced}
    >
      <ConnectionsClient
        connection={connection}
        when={{
          connected: connection ? localTimeLabel(connection.claimedAt, now) : '',
          synced: connection?.lastSyncAt ? localTimeLabel(connection.lastSyncAt, now) : null,
        }}
        links={listLinks()}
        today={todayIso(now)}
        accounts={listAccounts({}, user).map((a) => ({ id: a.id, name: a.name }))}
        remainingRequests={connection ? remainingRequestsToday() : DAILY_REQUEST_LIMIT}
        dailyLimit={DAILY_REQUEST_LIMIT}
        autoSync={autoSync}
        autoSyncWaiting={
          backoff ? { failures: backoff.failures, nextTry: localTimeLabel(backoff.nextTryAt.toISOString(), now) } : null
        }
        // Plain strings: the client file may not import the connection module, which opens the database.
        autoSyncOptions={Object.entries(AUTO_SYNC_INTERVALS).map(([value, cfg]) => ({ value, label: cfg.label }))}
      />
    </SettingsFrame>
  );
}
