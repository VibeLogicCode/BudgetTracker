import { getDb } from '@/db/client';
import { isSelfScoped, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { captureBefore, recordChange } from '@/lib/changes';
import { buildContext } from './engine';
import { NO_STORE_ERROR } from './next-time';
import { ruleOwnedError, setRecurringMarks, type RecurringMark } from './rules';
import { markedTextsOf, storeKey } from './stores';

export type BillMarkResult = { ok: true; changeId: number | null } | { ok: false; error: string };

/**
 * Answers "Is this store a bill?" for every spelling the bank uses: one mark on the store's key, and
 * an older mark on one spelling says the same from now on. `alone` answers for this one text only,
 * for a store that is listed as more than one bill.
 */
export function setBillMark(input: {
  viewer: Viewer;
  /** The bank's text on the purchase or the listed charge. */
  text: string;
  mark: RecurringMark;
  label: string;
  alone?: boolean;
  at: Date;
}): BillMarkResult {
  const { viewer, mark, label, at } = input;
  if (isSelfScoped(viewer)) return { ok: false, error: SELF_ONLY_ERROR };
  const text = input.text.trim().toUpperCase();
  if (text === '') return { ok: false, error: NO_STORE_ERROR };
  return getDb().transaction((): BillMarkResult => {
    const ctx = buildContext();
    const key = storeKey(text, ctx);
    const merchants = input.alone === true ? [text] : [key, ...markedTextsOf(key, ctx)];
    const before = captureBefore({ rowIds: [], merchants }, ctx);
    const result = setRecurringMarks({ merchants, mark, userId: viewer.id, actorRole: viewer.role, at });
    if (!result.ok) return { ok: false, error: ruleOwnedError(result.ownerName, viewer) };
    return { ok: true, changeId: recordChange({ userId: viewer.id, kind: 'recurring', label, before, at }) };
  });
}
