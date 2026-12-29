import { getDb } from '@/db/client';
import { isSelfScoped, SELF_ONLY_ERROR, type Viewer } from '@/lib/auth/viewer';
import { billsOverview } from '@/lib/bills-list';
import { captureBefore, recordChange } from '@/lib/changes';
import { todayIso } from '@/lib/dates';
import { buildContext, type CategorizeContext } from './engine';
import { NO_STORE_ERROR } from './next-time';
import { ruleOwnedError, setRecurringMarks, setRuleDisabledFlag, upsertRuleFromCorrection, type RecurringMark } from './rules';
import { billMarkFor, markedTextsOf, storeKey } from './stores';

export type BillMarkResult = { ok: true; changeId: number | null } | { ok: false; error: string };

/**
 * Answers "Is this store a bill?" for every spelling the bank uses: one mark on the store's key, and
 * an older mark on one spelling says the same from now on. `alone` answers for this one text only,
 * for a store that is listed as more than one bill: its other bills stay as they are.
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
    // A mark on the store's bare name is read for every spelling of it.
    const others = input.alone === true && text === key ? unmarkedBillsOf(key, viewer, at, ctx) : [];
    const before = captureBefore({ rowIds: [], merchants: [...merchants, ...others] }, ctx);
    const result = setRecurringMarks({ merchants, mark, userId: viewer.id, actorRole: viewer.role, at });
    if (!result.ok) return { ok: false, error: ruleOwnedError(result.ownerName, viewer) };
    for (const other of others) keepAnswer(other, billMarkFor(other, ctx), viewer, at);
    return { ok: true, changeId: recordChange({ userId: viewer.id, kind: 'recurring', label, before, at }) };
  });
}

/** The other bills this store is listed as, by the bank's text, that have no mark of their own. */
function unmarkedBillsOf(key: string, viewer: Viewer, at: Date, ctx: CategorizeContext): string[] {
  const { ask, everyMonth, upcoming } = billsOverview({ today: todayIso(at), viewer });
  const marked = new Set([key, ...markedTextsOf(key, ctx)]);
  const texts = [...ask, ...everyMonth, ...upcoming.flatMap((month) => month.rows)].map((bill) => bill.merchant);
  return [...new Set(texts)].filter((text) => text !== null).filter((text) => !marked.has(text) && storeKey(text, ctx) === key);
}

/**
 * Gives one text the answer it has now as its own. A mark switched off says that nobody has answered
 * for it. It is nobody's rule, so anybody may still answer.
 */
function keepAnswer(text: string, answer: RecurringMark | null, viewer: Viewer, at: Date): void {
  const written = upsertRuleFromCorrection({
    pattern: text,
    matchType: 'exact',
    ruleKind: answer ?? 'recurring',
    categoryId: null,
    createdBy: null,
    actorRole: viewer.role,
    at,
  });
  if (written.ok) setRuleDisabledFlag(written.ruleId, answer === null, at);
}
