'use client';

import { useActionState, useState, useTransition } from 'react';
import { FormError } from '@/components/FormError';
import { SubmitButton } from '@/components/SubmitButton';
import { buttonClass } from '@/components/ui/Button';
import { Field, inputClass } from '@/components/ui/form';
import { Notice } from '@/components/ui/Notice';
import type { BackupHealth } from '@/lib/backup';
import type { RestoreOutcome, RestoreRequest } from '@/lib/backup/restore';
import { PLACES } from '@/lib/places';
import { Row, Rows, RowText, Section, SettingsFrame } from '../parts';
import { runBackupNowAction, setRetentionAction, stageRestoreAction, type BackupActionState } from './actions';
import { RestoreFromFile } from './restore-from-file';
import { RestoreConsent, RestoreWarnings } from './restore-words';

const initial: BackupActionState = {};

export interface BackupRow {
  name: string;
  bytes: number;
  /** When it was made, in the household's own time. */
  when: string;
}

function RestorePanel({
  name,
  action,
  disabled,
  error,
  onCancel,
}: {
  name: string;
  action: (formData: FormData) => void;
  disabled: boolean;
  /** Shown here, where the person is looking, and not with the other messages at the top. */
  error?: string;
  onCancel: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  return (
    <div className="flex w-full flex-col gap-3 rounded-lg bg-warning-soft/40 p-4">
      <RestoreWarnings name={name} />
      <FormError message={error} />
      <RestoreConsent checked={confirmed} onChange={setConfirmed} disabled={disabled} />
      <form action={action} className="flex flex-wrap items-center gap-2">
        <input type="hidden" name="name" value={name} />
        <input type="hidden" name="confirm" value={confirmed ? 'on' : ''} />
        <SubmitButton variant="danger" disabled={disabled || !confirmed}>
          Restore and restart
        </SubmitButton>
        <button type="button" onClick={onCancel} className={buttonClass('secondary')}>
          Cancel
        </button>
      </form>
    </div>
  );
}

function LastRestore({ result, when }: { result: RestoreOutcome; when: string }) {
  if (result.status === 'failed') return <FormError message={result.error ?? 'The last restore failed.'} />;
  return (
    <Notice tone="success">
      <p>
        Restored {result.sourceName} on {when}, with {result.receiptsRestored} receipt files.
        {result.safetyCopy ? ` What was here before is kept as ${result.safetyCopy}.` : ''}
      </p>
      <p>People, passwords and two-step sign-in are as they were in that backup.</p>
    </Notice>
  );
}

export function BackupsClient({
  backups,
  retention,
  restore,
  health = null,
  upload,
}: {
  backups: BackupRow[];
  retention: number;
  restore: { staged: RestoreRequest | null; result: RestoreOutcome | null; resultWhen: string };
  health?: BackupHealth | null;
  /** The limits of a restore from a file. */
  upload: { maxBytes: number; chunkBytes: number };
}) {
  const [retentionState, retentionAction] = useActionState(setRetentionAction, initial);
  const [restoreState, restoreAction] = useActionState(stageRestoreAction, initial);
  const [made, setMade] = useState<BackupActionState>(initial);
  const [running, startRunning] = useTransition();
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [uploadRestarting, setUploadRestarting] = useState<string | null>(null);

  // The app is about to stop, so nothing on the page may stay clickable.
  const restarting = restoreState.restarting ? restoreState.message : uploadRestarting;
  if (restarting) {
    return (
      <SettingsFrame title={PLACES.backups.label} back={null}>
        <Notice tone="info">{restarting}</Notice>
      </SettingsFrame>
    );
  }

  const backUpNow = () =>
    startRunning(async () => {
      try {
        setMade(await runBackupNowAction());
      } catch {
        setMade({ error: 'The backup could not be made. Try again.' });
      }
    });

  // A restore is already waiting for the next start: a second one would replace it unseen.
  const waiting = restore.staged !== null;
  const message = retentionState.message ?? made.message;

  return (
    <SettingsFrame
      title={PLACES.backups.label}
      description="One is made every night at 2:00, with every receipt in it. It is kept on the machine that runs the app."
      actions={
        <>
          <a href="/api/backup/download" className={buttonClass('secondary')}>
            Download a copy
          </a>
          <button type="button" disabled={running} onClick={backUpNow} className={buttonClass('primary')}>
            {running ? 'Backing up…' : 'Back up now'}
          </button>
        </>
      }
    >
      <FormError message={retentionState.error ?? made.error} />
      {message ? <Notice tone="success">{message}</Notice> : null}
      {health?.state === 'failed' ? (
        <Notice tone="warning" title="The last backup failed">
          <p>{health.failureReason}</p>
        </Notice>
      ) : null}
      {restore.result ? <LastRestore result={restore.result} when={restore.resultWhen} /> : null}
      {waiting ? <Notice tone="warning">A restore is waiting. It is applied the next time the app starts.</Notice> : null}

      <Section title="On this machine">
        {backups.length === 0 ? (
          <p className="text-muted">None yet.</p>
        ) : (
          <Rows>
            {backups.map((backup) => (
              <Row key={backup.name}>
                {openFor === backup.name ? (
                  <RestorePanel
                    name={backup.name}
                    action={restoreAction}
                    disabled={waiting}
                    error={restoreState.error}
                    onCancel={() => setOpenFor(null)}
                  />
                ) : (
                  <>
                    <RowText title={backup.when} detail={backup.name} />
                    <span className="tabnum shrink-0 text-sm text-muted">{(backup.bytes / 1024 / 1024).toFixed(1)} MB</span>
                    <button
                      type="button"
                      onClick={() => setOpenFor(backup.name)}
                      disabled={waiting}
                      aria-label={`Restore the backup from ${backup.when}`}
                      className={buttonClass('secondary', 'sm')}
                    >
                      Restore…
                    </button>
                  </>
                )}
              </Row>
            ))}
          </Rows>
        )}
        {/* A button and not a save as you type: a smaller number deletes the oldest ones at once. */}
        <form action={retentionAction} className="flex flex-wrap items-end gap-2">
          <Field label="Nights to keep">
            <input type="number" name="retention" min={1} max={365} required defaultValue={retention} className={`${inputClass} w-24`} />
          </Field>
          <SubmitButton variant="secondary">Save</SubmitButton>
        </form>
      </Section>

      <RestoreFromFile
        maxBytes={upload.maxBytes}
        chunkBytes={upload.chunkBytes}
        disabled={waiting}
        onRestarting={setUploadRestarting}
      />

      <p className="text-sm text-muted">
        Backups are not encrypted, and receipts can show names, addresses and card digits. If you copy them somewhere else, turn on
        encryption there.
      </p>
    </SettingsFrame>
  );
}
