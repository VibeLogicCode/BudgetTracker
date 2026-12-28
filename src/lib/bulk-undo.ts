import type { Viewer } from '@/lib/auth/viewer';
import {
  captureBefore,
  newestChange,
  recordChange,
  UNDO_EXPIRED_ERROR,
  UNDO_MAX_PATTERN_CHARS,
  UNDO_MAX_ROWS,
  UNDO_MAX_TEXT_CHARS,
  UNDO_MAX_TIME_CHARS,
  UNDO_MINUTES,
  UNDO_NOTHING_ERROR,
  UNDO_STALE_ERROR,
  undoKept,
  undoOne,
  type ChangeBefore,
  type UndoOutcome,
} from '@/lib/changes';

/**
 * The older screens' undo, which knows only a person's last change. It is changes.ts underneath:
 * the same record, the same refusals. Nothing new should be written against this file.
 */
export const BULK_UNDO_MINUTES = UNDO_MINUTES;
export const BULK_UNDO_MAX_ROWS = UNDO_MAX_ROWS;
export const BULK_UNDO_MAX_PATTERN_CHARS = UNDO_MAX_PATTERN_CHARS;
export const BULK_UNDO_MAX_TEXT_CHARS = UNDO_MAX_TEXT_CHARS;
export const BULK_UNDO_MAX_TIME_CHARS = UNDO_MAX_TIME_CHARS;
export const BULK_UNDO_EXPIRED_ERROR = UNDO_EXPIRED_ERROR;
export const BULK_UNDO_NOTHING_ERROR = UNDO_NOTHING_ERROR;
export const BULK_UNDO_STALE_ERROR = UNDO_STALE_ERROR;

export type BulkUndoKind = 'categorize' | 'transfer' | 'person' | 'recurring' | 'transfer_pair';
export type BulkBefore = ChangeBefore;
export type BulkUndoRecordOutcome = 'recorded' | 'unchanged' | 'too_large';
export type BulkUndoResult = UndoOutcome;

export interface BulkUndoSummary {
  label: string;
  /** How many transactions an undo would put back. */
  rows: number;
  /** ISO instant; past it the change can no longer be undone. */
  expiresAt: string;
}

export function captureBulkBefore(input: { ids: readonly number[]; merchants?: readonly string[] }): BulkBefore {
  return captureBefore({ rowIds: input.ids, merchants: input.merchants });
}

export function recordBulkUndo(input: {
  userId: number;
  kind: BulkUndoKind;
  label: string;
  before: BulkBefore;
  at: Date;
}): BulkUndoRecordOutcome {
  const id = recordChange(input);
  if (input.before.tooLarge) return 'too_large';
  return id === null ? 'unchanged' : 'recorded';
}

/** What the Undo bar shows, or null. Only ever the newest change, so Undo never names an older one. */
export function lastBulkUndo(userId: number, now: Date): BulkUndoSummary | null {
  const change = newestChange(userId);
  if (change === null) return null;
  const kept = undoKept(change, now);
  return kept === null ? null : { label: change.label, ...kept };
}

/** Takes back the viewer's own newest change. */
export function undoLastBulkAction(input: { viewer: Viewer; now: Date }): BulkUndoResult {
  const change = newestChange(input.viewer.id);
  if (change === null) return { ok: false, error: UNDO_NOTHING_ERROR };
  return undoOne({ viewer: input.viewer, changeId: change.id, now: input.now });
}
