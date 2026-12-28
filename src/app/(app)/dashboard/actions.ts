'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { z } from '@/lib/zod';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { isSelfScoped, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { todayIso } from '@/lib/dates';
import { dismissInsight, dismissalIsInScope, isDismissalKey } from '@/lib/insight-dismissals';
import { markImportRulesReviewed } from '@/lib/import/commit';
import { unlinkItemTransaction } from '@/lib/loans';
import { readEnv } from '@/lib/env';
import { isEventEnabled } from '@/lib/notify/config';
import { CHANNELS } from '@/lib/notify/events';
import { evaluateWeeklyDigest } from '@/lib/notify/evaluate/digest';
import { flushMonthSummaries } from '@/lib/notify/evaluate/monthly';
import { householdRoutedChannels } from '@/lib/notify/household';
import { kickOutbox } from '@/lib/notify/outbox';
import { checkManualDigest } from '@/lib/notify/ratelimit';

/**
 * v1.26.0 Lane 3b. Dismisses one row of the dashboard's "rules did this, nobody has looked"
 * card (src/components/RuleReviewCard.tsx) -- the standing notice for an import whose rule
 * assignments nobody has checked, per unreviewedRuleImports (src/lib/import/commit.ts).
 *
 * Its own file rather than an addition to an existing actions.ts for the same reason
 * ComingUpCard's BillActionState lives in src/app/(app)/bills/actions.ts: the card that calls
 * this is the dashboard's own, so the action belongs to the page that renders it.
 *
 * tests/ops/use-server-exports.test.ts requires every export here to be an async function, so
 * the state interface below is a type (erased at compile time, exempt).
 */
export interface DismissRuleImportState {
  error?: string;
}

const importIdField = z.coerce.number().int().positive();

/**
 * No confirm dialog on purpose -- markImportRulesReviewed is reversible in the library
 * (`reviewed: false` clears the marker) and destroys nothing, the same reasoning the doc
 * comment on that function gives for why it needs a way back at all. There is no UI for the
 * reverse direction here (see RuleReviewCard's own doc comment for why), but the data itself
 * is never lost by a dismiss.
 *
 * Same guard order every action in this codebase uses: origin first, then auth, then
 * validation, before any write.
 */
export async function dismissRuleImportAction(
  _prev: DismissRuleImportState,
  formData: FormData,
): Promise<DismissRuleImportState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();
  // unreviewedRuleImports() is deliberately not viewer-scoped (an import is a household-level
  // event, not a per-person one -- see its own doc comment), so dismissing one is likewise not
  // something a self-scoped viewer should be able to do; the card itself is never rendered for
  // one (dashboard/page.tsx), but this route is reachable directly.
  if (isSelfScoped(user)) return { error: 'Not available on this account.' };

  const parsed = importIdField.safeParse(formData.get('importId'));
  if (!parsed.success) return { error: 'Invalid request.' };

  markImportRulesReviewed({ importId: parsed.data });
  revalidatePath('/dashboard');
  return {};
}

// Far above any real backlog of unchecked imports; it only stops a crafted post from turning one
// press into tens of thousands of writes.
const MAX_DISMISS_ALL = 1000;
const importIdsField = z.array(importIdField).min(1).max(MAX_DISMISS_ALL);

/**
 * The card's "Dismiss all": the single dismiss above, applied to every import the card listed.
 * Same guards in the same order, same refusal for a self-scoped viewer, same revalidation and the
 * same state shape -- the only difference is that it reads every `importId` the form posts.
 *
 * It acts on the posted ids, never on "whatever is unreviewed right now". An import that arrives
 * after the page was rendered was never on the card, so it must not be dismissed unseen. One bad
 * id rejects the whole request before anything is written.
 */
export async function dismissAllRuleImportsAction(
  _prev: DismissRuleImportState,
  formData: FormData,
): Promise<DismissRuleImportState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();
  // Same refusal as dismissRuleImportAction, for the same reason.
  if (isSelfScoped(user)) return { error: 'Not available on this account.' };

  const parsed = importIdsField.safeParse(formData.getAll('importId'));
  if (!parsed.success) return { error: 'Invalid request.' };

  for (const importId of new Set(parsed.data)) markImportRulesReviewed({ importId });
  revalidatePath('/dashboard');
  return {};
}

export interface DismissInsightState {
  error?: string;
}

const insightKeyField = z.string().min(1).max(64);

/**
 * Reported 2026-09-20: a "Take a look" finding could be opened but never cleared, so one that had
 * been checked and judged fine stayed on the card for good. See
 * src/lib/insight-dismissals.ts for why this is per finding rather than per merchant, and why it
 * needs no migration.
 *
 * Same guard order every action in this codebase uses: origin, then auth, then validation, then
 * the write -- with one addition. The card is viewer-scoped, so a self-scoped member never SEES a
 * charge that is not theirs here, but this route is reachable directly and "the UI would not have
 * offered it" has never been an access check. dismissalIsInScope re-reads the charges the key
 * names and refuses if any of them falls outside what this viewer may act on.
 */
export async function dismissInsightAction(
  _prev: DismissInsightState,
  formData: FormData,
): Promise<DismissInsightState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();

  const parsed = insightKeyField.safeParse(formData.get('key'));
  if (!parsed.success || !isDismissalKey(parsed.data)) return { error: 'Invalid request.' };
  if (!dismissalIsInScope(parsed.data, user)) return { error: 'Not available on this account.' };

  dismissInsight({ key: parsed.data, on: todayIso() });
  revalidatePath('/dashboard');
  revalidatePath('/insights'); // Spec 2026-10-05 §2.1: the full list lives there.
  return {};
}

/**
 * 2026-09-08, docs/superpowers/specs/2026-09-08-manual-digest-send-design.md. "Send me a summary
 * now" from the dashboard header. The weekly digest already existed; what did not was any way to
 * ask for it between schedules.
 *
 * The SAME report, deliberately -- evaluateWeeklyDigest with a manual token, not a second
 * "spending right now" template. Two reports that mostly agree is a maintenance trap and, worse,
 * a household reading two different numbers for the same week.
 */
export interface SendDigestState {
  error?: string;
  sent?: 'self' | 'household';
}

const digestScopeField = z.enum(['self', 'household']);

/**
 * Guard order, unchanged from every other action here: origin, then auth, then the rate bucket,
 * then validation, then the write. The limiter goes BEFORE the evaluation on purpose -- a refused
 * press must cost nothing, and this evaluation is the expensive one on the page (category
 * breakdown, top merchants, budget progress, review count, and for the household option a query
 * per member).
 *
 * `slotDate` is TODAY in the household's configured timezone, which makes the report cover the
 * seven days ending yesterday -- evaluateWeeklyDigest's own §10.2 window, applied to now instead
 * of to a scheduled slot. A person pressing this on a Wednesday gets last Wednesday to Tuesday,
 * which is the same trailing week the scheduled digest would have given them on that day.
 *
 * The token is minute-precision, so a double-click enqueues one message (the outbox's unique
 * index collapses the second) while a genuine re-send a few minutes later still goes out. That is
 * also why a duplicate press reports success rather than an error: nothing failed, and the person
 * asking twice in one minute wanted one digest, which is what they got.
 */
export async function sendDigestNowAction(
  _prev: SendDigestState,
  formData: FormData,
): Promise<SendDigestState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };

  const user = await requireUser();

  const parsed = digestScopeField.safeParse(formData.get('scope'));
  if (!parsed.success) return { error: 'Invalid request.' };
  // A self-scoped member sees only their own money everywhere else in the app (ruling R2), so
  // letting them address the whole family channel here would be the one screen that leaks out of
  // that scope. Their own digest is unaffected -- only the household option is refused.
  if (parsed.data === 'household' && isSelfScoped(user)) {
    return { error: 'Not available on this account.' };
  }

  const verdict = checkManualDigest(user.id);
  if (!verdict.allowed) {
    return {
      error: `Too many summaries sent just now. Try again in ${verdict.retryAfterMinutes} minute${verdict.retryAfterMinutes === 1 ? '' : 's'}.`,
    };
  }

  const now = new Date();
  const { tz } = readEnv();

  /**
   * 2026-09-09. The button reports EVERYTHING that is waiting, not just the week.
   *
   * A monthly summary only goes out once its month has been closed, and it is enqueued by whatever
   * pass happens to run next. Somebody who closes September and then presses Send is asking "tell
   * me where we are" -- and a reply that covers the week while September's summary is still
   * pending, unmentioned, is a worse answer than the one they could have waited for.
   *
   * Idempotent and safe to run from a button: every month-boundary key carries the month, so a
   * summary already sent is a no-op, and flushMonthSummaries returns immediately when no month is
   * waiting. It runs BEFORE the weekly send so the two arrive in the order they happened.
   */
  try {
    flushMonthSummaries(now, tz);
  } catch (error) {
    // Never let a pending monthly stop the weekly the person actually pressed the button for.
    console.error('[notify] month summary flush failed on manual send', error);
  }

  const enqueued = evaluateWeeklyDigest({
    userId: user.id,
    slotDate: todayIso(now, tz),
    now,
    manual: { token: now.toISOString().slice(0, 16), includeHousehold: parsed.data === 'household' },
  });

  /**
   * Reported 2026-09-08: a press that appeared to do nothing, for
   * BOTH options. Two separate defects, both in this function, both fixed here.
   *
   * FIRST: the return value was discarded and this returned `sent` unconditionally, so the card
   * said "Summary sent to you" whether or not a single row had been written. 0 means nothing was
   * enqueued, and the person is owed that fact rather than a cheerful lie. The likeliest cause is
   * named in the message, because "nothing happened" with no reason is unactionable: a channel
   * that is configured but switched off entirely has nowhere to deliver to.
   *
   * SECOND, and the reason the household option ALSO did nothing: enqueue() only writes a pending
   * row. Delivery is the scheduler's five-minute tick, so a correctly enqueued digest arrived
   * minutes after the button, long after anybody had stopped looking. kickOutbox() is the existing
   * fire-and-forget drain that every other server action already calls for exactly this reason
   * (see its docblock) -- this action simply never called it.
   */
  if (enqueued === 0) {
    /**
     * Nothing was written, and the two reasons need OPPOSITE messages.
     *
     * No deliverable channel is a real failure with a real fix, and saying so is the whole point of
     * checking the return value at all.
     *
     * A DUPLICATE is not a failure. The manual token is minute-precision, so a second press inside
     * the same minute is collapsed by the outbox's unique index -- deliberately, so an impatient
     * double-click sends one digest rather than two. Reporting that as "Nothing was sent. Check
     * Settings" would send somebody debugging a working feature, which is a worse outcome than the
     * silence this whole fix set out to remove. So: if they CAN receive it, the digest they asked
     * for is on its way, and that is what they are told.
     */
    const canReceive =
      CHANNELS.some((channel) => isEventEnabled(user.id, 'weekly_digest', channel, { ignorePreference: true })) ||
      (parsed.data === 'household' && householdRoutedChannels('weekly_digest').length > 0);
    if (!canReceive) {
      return {
        error:
          'Nothing was sent. Check Settings → Notifications: the summary needs at least one channel ' +
          'switched on, and the household option also needs a family channel set up.',
      };
    }
    // Already queued this minute. Drain anyway -- the earlier press may still be sitting there.
    kickOutbox(now);
    return { sent: parsed.data };
  }

  kickOutbox(now);

  // Still not revalidating /dashboard: nothing this page renders changes.
  return { sent: parsed.data };
}

/**
 * R27b. Undo a link a matching rule made, from the dashboard card that surfaces them.
 *
 * UNLINK RATHER THAN DISMISS, and the difference is the whole point. The neighbouring card offers
 * "Dismiss" for a rule-categorized import, because that is a thing to acknowledge. A wrong LOAN
 * link has already moved a balance, so acknowledging it would leave the household reading a number
 * the app knows is wrong. `unlinkItemTransaction` is the existing reversal and puts the balance
 * back; this action is only the button in front of it.
 */
export type UnlinkRulePaymentState = { error?: string; message?: string };

export async function unlinkRulePaymentAction(
  _prev: UnlinkRulePaymentState,
  formData: FormData,
): Promise<UnlinkRulePaymentState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  // D4: the session was resolved and dropped on the floor here, so this action -- the same write
  // as the gated unlinkLedgerTransactionAction on the item page -- checked nothing at all.
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = z
    .object({ txnId: z.coerce.number().int().positive(), itemId: z.coerce.number().int().positive() })
    .safeParse({ txnId: formData.get('txnId'), itemId: formData.get('itemId') });
  if (!parsed.success) return { error: 'Invalid request.' };

  let undone: boolean;
  try {
    undone = unlinkItemTransaction(parsed.data.itemId, parsed.data.txnId, user);
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not unlink that payment.' };
  }
  if (!undone) return { error: 'That link is already gone.' };

  revalidatePath('/dashboard');
  revalidatePath('/warranties');
  return { message: 'Unlinked, and the balance has gone back.' };
}
