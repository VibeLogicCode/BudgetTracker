import { viewerFor } from '@/lib/auth/users';
import { isSelfScoped } from '@/lib/auth/viewer';
import { todayIso } from '@/lib/dates';
import { quietAccounts } from '@/lib/import/quiet-accounts';
import { getUserSettings } from '@/lib/notify/config';
import { staleImportBatchKey } from '@/lib/notify/events';
import { mondayOfIsoWeek } from '@/lib/notify/evaluate/slots';
import { enqueue, enqueuedAnything } from '@/lib/notify/outbox';
import { renderEvent } from '@/lib/notify/render';

/**
 * Decision 10 (unchanged): an install with ZERO imports never fires. A brand-new install must not nag
 * before it has anything to be stale about -- which now means, per account: an account that has never
 * been imported into is not stale, it is new, and the group-by below simply never produces a row for
 * it.
 *
 * MUST-14.8: SimpleFIN syncs create `imports` rows too, so a SimpleFIN-managed account is never
 * nagged while its sync keeps writing them. A sync that stops writing them is named like any other
 * quiet account, under its own cadence or the household default (spec 2026-09-28 §2.2). The query
 * still looks at every import against an account rather than only the ones this user made:
 * staleness is a property of the data, not of who last pressed the button.
 *
 * v1.13.0 ruling R14 (item AM / PROD-10). This used to take the single most recent import ACROSS THE
 * WHOLE HOUSEHOLD, so importing TD on the 3rd silenced the alert for the Amex nobody had touched
 * since February -- exactly backwards for a household on manual CSV across five accounts.
 *
 * MUST-3.11/3.12: still one message per calendar week while stale, but the key now carries the
 * account id so each lagging account nags at most once a week and they cannot mask each other. No new
 * event id: notification_prefs keys on the event id string, so a second id would mean a migration, a
 * new default and a second switch a household has to find, for what is one idea.
 *
 * v1.13.0 ruling R2 (item I5). This evaluator took no viewer at all and queried EVERY account in
 * the install unconditionally -- so a self-visibility recipient got nagged about accounts they
 * cannot even see on any page. Unlike the weekly/monthly digests (digest.ts, monthly.ts), there is
 * no honest re-scoped version of "which account is stale" to send a self viewer instead: a stale
 * account is a household fact about data the self viewer has no page that shows, not a personal
 * total that can be narrowed to their own attribution. So this returns 0 -- no message enqueued at
 * all -- rather than trying to scope the account list down.
 */
export function evaluateStaleImport(input: { userId: number; now: Date; tz: string }): number {
  const viewer = viewerFor(input.userId);
  // Item BT: 0 already means "no outbox row was enqueued" to every caller of this function.
  if (viewer === null) return 0;
  if (isSelfScoped(viewer)) return 0;

  const settings = getUserSettings(input.userId);
  const monday = mondayOfIsoWeek(todayIso(input.now, input.tz));

  /**
   * 2026-09-09: ONE MESSAGE A WEEK, NAMING EVERY QUIET ACCOUNT.
   *
   * Ruling R14 split the household-wide alert per account so that five lagging accounts could not
   * mask each other, and that was right. What it produced, for a household on manual CSV across
   * five accounts, was five notifications in the same minute saying the same sentence with a
   * different name in it -- exactly the repetition the household reported, one message per account.
   *
   * R14's requirement is that the message NAMES the account. One message that names all five
   * satisfies it; nothing is masked, and the household reads it once. The cadence is unchanged:
   * staleImportBatchKey is week-bounded exactly as the per-account key was, so the nag is still at
   * most weekly and MUST-3.12's pruning-safety argument carries over untouched.
   *
   * The account ids are deliberately NOT in the key: a sixth account going quiet mid-week must not
   * trigger a second message. It is named in next Monday's.
   */
  // Quietest first, each against its own threshold (src/lib/import/quiet-accounts.ts); Home's To do reads the same list.
  const stale = quietAccounts({ now: input.now, tz: input.tz, householdWeeks: settings.staleImportWeeks });
  if (stale.length === 0) return 0;

  const { subject, body } = renderEvent({
    event: 'stale_import',
    variant: 'batch',
    accounts: stale,
  });
  const result = enqueue({
    userId: input.userId,
    eventId: 'stale_import',
    dedupKey: staleImportBatchKey(monday),
    subject,
    body,
    at: input.now,
  });
  return enqueuedAnything(result) ? 1 : 0;
}
