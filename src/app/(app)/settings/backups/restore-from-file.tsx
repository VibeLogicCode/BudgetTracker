'use client';

import { useRef, useState } from 'react';
import { FormError } from '@/components/FormError';
import { buttonClass } from '@/components/ui/Button';
import { Section } from '../parts';
import { RestoreConsent, RestoreWarnings } from './restore-words';

const UPLOAD_URL = '/api/backup/restore-upload';
const MIB = 1024 * 1024;
/** The server checks a file in one go and nobody can use the app meanwhile. From this size it is worth saying so first. */
const LARGE_UPLOAD_BYTES = 512 * MIB;

function formatSize(bytes: number): string {
  if (bytes >= 1024 * MIB) return `${(bytes / (1024 * MIB)).toFixed(1).replace(/\.0$/, '')} GB`;
  if (bytes >= MIB) return `${Math.round(bytes / MIB)} MB`;
  return `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
}

interface UploadReply {
  id?: unknown;
  received?: unknown;
  error?: unknown;
  restarting?: unknown;
  message?: unknown;
}

/**
 * One request of the upload. XMLHttpRequest rather than fetch, for upload progress. Never rejects:
 * a network failure comes back as status 0 so the caller decides what to do with it.
 */
function send(
  method: string,
  url: string,
  body: Blob | string | null,
  contentType: string | null,
  onProgress?: (loaded: number) => void,
): Promise<{ status: number; reply: UploadReply }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    if (contentType) xhr.setRequestHeader('content-type', contentType);
    if (onProgress) xhr.upload.onprogress = (event) => onProgress(event.loaded);
    xhr.onload = () => {
      let reply: UploadReply = {};
      try {
        const parsed: unknown = JSON.parse(xhr.responseText);
        if (parsed && typeof parsed === 'object') reply = parsed as UploadReply;
      } catch {
        reply = {};
      }
      resolve({ status: xhr.status, reply });
    };
    xhr.onerror = () => resolve({ status: 0, reply: {} });
    xhr.onabort = () => resolve({ status: 0, reply: {} });
    xhr.send(body);
  });
}

/**
 * The file goes up in pieces (src/lib/backup/restore-upload.ts says why), then passes the same checks
 * as a listed backup before the app restarts.
 */
export function RestoreFromFile({
  maxBytes,
  chunkBytes,
  disabled,
  onRestarting,
}: {
  maxBytes: number;
  chunkBytes: number;
  disabled: boolean;
  onRestarting: (message: string) => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'uploading' | 'checking'>('idle');
  const [sent, setSent] = useState(0);
  const [error, setError] = useState<string | undefined>(undefined);
  /** For the live region: the start, each tenth, the check. Every progress event would talk over everything else. */
  const [announcement, setAnnouncement] = useState('');
  const tenthsAnnounced = useRef(0);

  const tooLarge = file !== null && file.size > maxBytes;
  const busy = phase !== 'idle';

  function choose(next: File | null) {
    setFile(next);
    setConfirmed(false);
    setError(undefined);
  }

  /** A refusal at any step: say why here, and drop whatever the server holds (best effort). */
  function stop(message: unknown, id: string | null) {
    if (id !== null) void send('DELETE', `${UPLOAD_URL}/${encodeURIComponent(id)}`, null, null);
    setError(typeof message === 'string' && message.length > 0 ? message : 'The upload stopped. Nothing was changed.');
    // The error itself is an alert; the live region goes quiet rather than say it twice.
    setAnnouncement('');
    setPhase('idle');
  }

  /** The bytes sent so far, for the bar, and a word for the live region at each new tenth. */
  function progress(bytes: number, total: number) {
    setSent(bytes);
    const tenths = total > 0 ? Math.floor((bytes * 10) / total) : 10;
    if (tenths > tenthsAnnounced.current && tenths < 10) {
      tenthsAnnounced.current = tenths;
      setAnnouncement(`Uploaded ${tenths * 10}%.`);
    }
  }

  async function upload(chosen: File) {
    const total = chosen.size;
    setError(undefined);
    setSent(0);
    tenthsAnnounced.current = 0;
    setAnnouncement('Upload started.');
    setPhase('uploading');

    const start = await send('POST', UPLOAD_URL, JSON.stringify({ name: chosen.name, bytes: total, confirm: true }), 'application/json');
    if (start.status !== 200 || typeof start.reply.id !== 'string') return stop(start.reply.error, null);
    const id = start.reply.id;
    const base = `${UPLOAD_URL}/${encodeURIComponent(id)}`;

    let offset = 0;
    let retried = false;
    while (offset < total) {
      const from = offset;
      const piece = await send(
        'PUT',
        `${base}?offset=${from}`,
        chosen.slice(from, Math.min(from + chunkBytes, total)),
        'application/octet-stream',
        (loaded) => progress(from + loaded, total),
      );
      const received = piece.reply.received;
      const reported = typeof received === 'number' && received >= 0 && received <= total ? received : null;
      if (piece.status === 200 && reported !== null && reported > from) {
        offset = reported;
        progress(offset, total);
        retried = false;
        continue;
      }
      // The server already holds more than this piece started from: carry on from there.
      if (piece.status === 409 && reported !== null && reported > from) {
        offset = reported;
        progress(offset, total);
        continue;
      }
      // One automatic retry, from wherever the server says the upload stands.
      if (retried) return stop(piece.reply.error, id);
      retried = true;
      if (piece.status === 409 && reported !== null) offset = reported;
    }

    setPhase('checking');
    setAnnouncement('Upload finished. Checking the backup. A large one can take a few minutes.');
    const finish = await send('POST', base, null, null);
    if (finish.status === 200 && finish.reply.restarting === true) {
      onRestarting(
        typeof finish.reply.message === 'string'
          ? finish.reply.message
          : 'Restoring. The app will restart. Refresh this page in about 30 seconds.',
      );
      return;
    }
    stop(finish.reply.error, id);
  }

  return (
    <Section
      title="Restore from a file"
      description="For moving to a new machine: a copy you downloaded from the old one."
    >
      <label className="flex flex-col items-start gap-1.5">
        <span className="field-label">Backup file to restore</span>
        <input
          type="file"
          accept=".gz,.tgz,.db"
          disabled={disabled || busy}
          onChange={(event) => choose(event.target.files?.[0] ?? null)}
          className="max-w-full text-sm text-muted file:mr-3 file:min-h-11 file:rounded-md file:border-0 file:bg-accent-soft file:px-3 file:font-medium file:text-accent-soft-fg sm:file:min-h-9"
        />
      </label>
      {file && tooLarge ? (
        <FormError
          message={`That file is ${formatSize(file.size)}; a restore from a file takes at most ${formatSize(maxBytes)}. Use the restore-backup command for a larger one.`}
        />
      ) : null}
      {file && !tooLarge ? (
        <div className="flex flex-col gap-3 rounded-lg bg-warning-soft/40 p-4">
          <p className="tabnum text-sm text-muted">{formatSize(file.size)}</p>
          <RestoreWarnings name={file.name} />
          {file.size >= LARGE_UPLOAD_BYTES ? (
            <p>Checking a file this size can take a few minutes, and the app pauses for everyone until it is done.</p>
          ) : null}
          <FormError message={error} />
          <RestoreConsent checked={confirmed} onChange={setConfirmed} disabled={disabled || busy} />
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => void upload(file)}
              disabled={disabled || busy || !confirmed}
              className={buttonClass('danger')}
            >
              Upload, restore and restart
            </button>
            {phase === 'uploading' ? (
              <span className="flex items-center gap-2">
                <progress max={file.size} value={Math.min(sent, file.size)} aria-label="Upload progress" className="h-2 w-32 accent-accent" />
                <span className="tabnum text-sm text-muted">
                  Uploading {Math.floor(sent / MIB)} of {Math.ceil(file.size / MIB)} MB
                </span>
              </span>
            ) : null}
            {phase === 'checking' ? (
              <span className="text-sm text-muted">Checking the backup. A large one can take a few minutes.</span>
            ) : null}
          </div>
        </div>
      ) : null}
      {/* Here from the first render: a live region that arrives with its words is often not read out. */}
      <p role="status" aria-live="polite" className="sr-only" data-testid="upload-announcer">
        {announcement}
      </p>
    </Section>
  );
}
