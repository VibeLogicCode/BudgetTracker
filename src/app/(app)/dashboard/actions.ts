'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { z } from '@/lib/zod';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { isSelfScoped, NOT_YOURS_ERROR, SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { todayIso } from '@/lib/dates';
import { dismissInsight, dismissalIsInScope, isDismissalKey } from '@/lib/insight-dismissals';
import { readEnv } from '@/lib/env';
import { setLoanBalanceCheck } from '@/lib/loan-balance-checks';
import { isEventEnabled } from '@/lib/notify/config';
import { CHANNELS } from '@/lib/notify/events';
import { evaluateWeeklyDigest } from '@/lib/notify/evaluate/digest';
import { flushMonthSummaries } from '@/lib/notify/evaluate/monthly';
import { householdRoutedChannels } from '@/lib/notify/household';
import { kickOutbox } from '@/lib/notify/outbox';
import { checkManualDigest } from '@/lib/notify/ratelimit';
import { PLACES } from '@/lib/places';

export interface DismissInsightState {
  error?: string;
  message?: string;
}

const insightKeyField = z.string().min(1).max(64);

async function setCleared(formData: FormData, dismissed: boolean): Promise<DismissInsightState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = insightKeyField.safeParse(formData.get('key'));
  if (!parsed.success || !isDismissalKey(parsed.data)) return { error: 'Invalid request.' };
  // The charges the key names have to exist and be this person's to act on.
  if (!dismissalIsInScope(parsed.data, user)) return { error: NOT_YOURS_ERROR };

  dismissInsight({ key: parsed.data, on: todayIso(new Date(), readEnv().tz), dismissed });
  revalidatePath(PLACES.home.href);
  return { message: dismissed ? 'Cleared.' : 'Back on the list.' };
}

/** Clears one finding from Home's To do, for the whole household. */
export async function dismissInsightAction(_prev: DismissInsightState, formData: FormData): Promise<DismissInsightState> {
  return setCleared(formData, true);
}

/** Undo of the above. */
export async function restoreInsightAction(_prev: DismissInsightState, formData: FormData): Promise<DismissInsightState> {
  return setCleared(formData, false);
}

const loanIdField = z.coerce.number().int().positive();

async function setBalanceChecked(formData: FormData, checked: boolean): Promise<DismissInsightState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = loanIdField.safeParse(formData.get('itemId'));
  if (!parsed.success) return { error: 'Invalid request.' };
  if (!setLoanBalanceCheck({ itemId: parsed.data, on: todayIso(new Date(), readEnv().tz), checked })) {
    return { error: 'That loan no longer exists.' };
  }
  revalidatePath(PLACES.home.href);
  return { message: checked ? 'Checked. Home asks again in 3 months.' : 'Back on the list.' };
}

/** "Still right" on a loan balance in Home's To do: the reminder is answered and no figure moves. */
export async function balanceCheckedAction(_prev: DismissInsightState, formData: FormData): Promise<DismissInsightState> {
  return setBalanceChecked(formData, true);
}

/** Undo of the above. */
export async function undoBalanceCheckedAction(_prev: DismissInsightState, formData: FormData): Promise<DismissInsightState> {
  return setBalanceChecked(formData, false);
}

/**
 * The weekly summary, sent now, from the notification settings. It is the scheduled report with a
 * token of its own, so there is one set of figures for a week and not two that nearly agree.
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
          `Nothing was sent. Check Settings → ${PLACES.notifications.label}: the summary needs at least one channel ` +
          'switched on, and the everyone option also needs a family channel set up.',
      };
    }
    // Already queued this minute. Drain anyway -- the earlier press may still be sitting there.
    kickOutbox(now);
    return { sent: parsed.data };
  }

  kickOutbox(now);

  return { sent: parsed.data };
}
