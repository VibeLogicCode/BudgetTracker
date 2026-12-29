'use client';

import { useCallback, useEffect, useState } from 'react';
import { buttonClass } from '@/components/ui/Button';
import { Notice } from '@/components/ui/Notice';
import { Sheet } from '@/components/ui/Sheet';
import { localTimeLabel } from '@/lib/dates';
import { NO_ANSWER } from '../words';
// Relative, not `@/`: the client-bundle guard cannot tell a 'use server' file from a database module.
import { recentChangesAction, undoReviewAction } from './review-actions';
import type { RecentChange } from './types';

/** What the signed-in person changed, over the page, so that what is half done there stays. */
export function RecentChanges({
  onClose,
  onOpen,
  onUndone,
}: {
  onClose: () => void;
  onOpen: (rowId: number) => void;
  onUndone: (changeIds: readonly number[], change: RecentChange) => void;
}) {
  const [changes, setChanges] = useState<RecentChange[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [done, setDone] = useState('');

  const read = useCallback(async () => {
    try {
      const answer = await recentChangesAction();
      if (answer.error !== undefined) return setError(answer.error);
      setError(null);
      setChanges(answer.changes);
    } catch {
      setError('Could not load your changes. Check the connection and try again.');
    }
  }, []);
  useEffect(() => {
    void read();
  }, [read]);

  const undo = async (change: RecentChange) => {
    if (busy !== null) return;
    setBusy(change.id);
    setError(null);
    setDone('');
    try {
      const answer = await undoReviewAction({ changeIds: [change.id], withLater: false });
      if (answer.error === undefined) {
        setDone(`Undone: ${change.label}`);
        onUndone(answer.undone, change);
      } else setError(answer.error);
      await read();
      if (answer.error !== undefined) setError(answer.error);
    } catch {
      setError(NO_ANSWER);
    }
    setBusy(null);
  };

  return (
    <Sheet
      sheetId="recent-changes"
      title="Recent changes"
      description="Your changes from the last 30 days, newest first. Undo works for 15 minutes; after that, use Edit."
      onClose={onClose}
    >
      <p role="status" className="sr-only">
        {changes === null && error === null ? 'Loading your changes' : done}
      </p>
      {error === null ? null : (
        <div className="flex flex-col items-start gap-2 px-4 pt-3 sm:px-5">
          <Notice tone="error" className="w-full">
            <p>{error}</p>
          </Notice>
          {changes === null ? (
            <button type="button" onClick={() => void read()} className={buttonClass('secondary', 'sm')}>
              Try again
            </button>
          ) : null}
        </div>
      )}
      {changes === null ? (
        error === null ? <p className="px-4 py-4 text-sm text-muted sm:px-5">Loading…</p> : null
      ) : changes.length === 0 ? (
        <p className="px-4 py-4 text-sm text-muted sm:px-5">You have not changed anything in the last 30 days.</p>
      ) : (
        <ul className="px-4 pb-4 sm:px-5">
          {changes.map((change) => (
            <li key={change.id} className="flex items-center gap-3.5 border-t border-line py-3 first:border-t-0">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold wrap-anywhere text-ink">{change.label}</p>
                <p className="text-xs wrap-anywhere text-muted">
                  {change.undone ? 'Undone, ' : ''}
                  {when(change.at)}
                  {change.detail === '' ? '' : `. ${change.detail}`}
                </p>
              </div>
              {change.undone ? null : change.undoable ? (
                <button
                  type="button"
                  aria-label={`Undo ${change.label}`}
                  aria-disabled={busy !== null || undefined}
                  onClick={() => void undo(change)}
                  className={buttonClass('secondary', 'sm', 'shrink-0')}
                >
                  Undo
                </button>
              ) : change.rowIds[0] === undefined ? null : (
                <button
                  type="button"
                  aria-label={`Edit ${change.label}`}
                  onClick={() => onOpen(change.rowIds[0] as number)}
                  className={buttonClass('secondary', 'sm', 'shrink-0')}
                >
                  Edit
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Sheet>
  );
}

/** The time today, the day and time before that, on this device's clock. */
const when = (at: string) => localTimeLabel(at, new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone);
