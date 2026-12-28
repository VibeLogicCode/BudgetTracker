import { requireAdmin } from '@/lib/auth/session';
import { backupHealth, getBackupRetention, listBackups } from '@/lib/backup';
import { readRestoreState } from '@/lib/backup/restore';
import { RESTORE_UPLOAD_CHUNK_BYTES, RESTORE_UPLOAD_MAX_BYTES } from '@/lib/backup/restore-upload';
import { localTimeLabel } from '@/lib/dates';
import { BackupsClient } from './backups-client';

export const dynamic = 'force-dynamic';

export default async function BackupsPage() {
  await requireAdmin();
  const now = new Date();
  const { staged, result } = readRestoreState();
  return (
    <BackupsClient
      backups={listBackups().map(({ name, bytes, modifiedAt }) => ({ name, bytes, when: localTimeLabel(modifiedAt, now) }))}
      retention={getBackupRetention()}
      restore={{ staged, result, resultWhen: result ? localTimeLabel(result.finishedAt, now) : '' }}
      health={backupHealth()}
      upload={{ maxBytes: RESTORE_UPLOAD_MAX_BYTES, chunkBytes: RESTORE_UPLOAD_CHUNK_BYTES }}
    />
  );
}
