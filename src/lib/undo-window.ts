import { UNDO_MINUTES } from '@/lib/changes';

/**
 * Is an answer too old to take back? For answers that keep their own time instead of a row in
 * `changes`, with that file's limit: at exactly 15 minutes it can still be undone.
 */
export function undoIsOver(at: string | null, now: Date): boolean {
  // A bare day was stored before answers kept their time: too old, whatever day it names.
  if (at === null || !at.includes('T')) return true;
  const made = Date.parse(at);
  return !Number.isFinite(made) || now.getTime() > made + UNDO_MINUTES * 60_000;
}
