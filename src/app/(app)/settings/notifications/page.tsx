import { redirect } from 'next/navigation';
import { getDb } from '@/db/client';
import { users } from '@/db/schema';
import { SendDigestNow } from '@/components/SendDigestNow';
import { requireUser } from '@/lib/auth/session';
import { isSelfScoped } from '@/lib/auth/viewer';
import { localTimeLabel } from '@/lib/dates';
import { SMTP_PRESETS, getPrefs, getSmtp, getTarget, getUserSettings } from '@/lib/notify/config';
import { eventsFor } from '@/lib/notify/events';
import { listHouseholdTargets, householdEventPrefs, householdEligibleEvents } from '@/lib/notify/household';
import { listRecentDeliveries, type DeliveryRow } from '@/lib/notify/outbox';
import { PLACES } from '@/lib/places';
import { SettingsFrame } from '../parts';
import { NotificationsClient, type NotificationsPageData } from './notifications-client';
import { openTab } from './tabs';

export const dynamic = 'force-dynamic';

/**
 * A delivery as the browser may have it. `subject` is a line of a message, which can name an item or a
 * category of somebody else's, and `attempts` is bookkeeping. Neither is shown, so neither is sent.
 * Field by field, so that a new column has to be let through on purpose.
 */
export function toDeliveryForClient(
  row: DeliveryRow,
  userName: string,
): Omit<DeliveryRow, 'subject' | 'attempts'> & { userName: string } {
  return {
    id: row.id,
    userId: row.userId,
    channel: row.channel,
    eventId: row.eventId,
    status: row.status,
    lastError: row.lastError,
    createdAt: row.createdAt,
    sentAt: row.sentAt,
    userName,
  };
}

export default async function NotificationsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireUser();
  if (isSelfScoped(user)) redirect(PLACES.home.href);
  const admin = user.role === 'admin';

  const { tab } = await searchParams;

  // MUST-3.7: effective values, resolved once here so the client never repeats the fallback rule.
  const stored = getPrefs(user.id);
  const prefs: Record<string, boolean> = {};
  for (const event of eventsFor(user.role)) {
    for (const channel of ['telegram', 'email'] as const) {
      prefs[`${event.id}:${channel}`] = stored[`${event.id}:${channel}`] ?? event.defaultEnabled;
    }
  }

  const nameById = new Map(
    getDb()
      .select({ id: users.id, name: users.name })
      .from(users)
      .all()
      .map((row) => [row.id, row.name] as const),
  );
  // §11.6: an admin sees everyone's. A message to the family channel belongs to no one person.
  const deliveries = listRecentDeliveries({ userId: admin ? null : user.id }).map((row) =>
    toDeliveryForClient(row, row.userId === null ? 'Family channel' : (nameById.get(row.userId) ?? 'Unknown')),
  );

  const relay = getSmtp();
  const smtp = admin ? relay : null;
  const targets = { telegram: getTarget(user.id, 'telegram'), email: getTarget(user.id, 'email') };

  const householdList = listHouseholdTargets();
  const household = {
    telegram: householdList.find((row) => row.channel === 'telegram') ?? null,
    email: householdList.find((row) => row.channel === 'email') ?? null,
  };
  // A member is told only about events their own role could have received.
  const eligibleEvents = householdEligibleEvents().filter((event) => admin || event.audience === 'all');
  const storedHousehold = householdEventPrefs();
  // Off where nobody has chosen: a message moves to the family channel only when an admin says so.
  const householdPrefs: Record<string, { telegram: boolean; email: boolean }> = {};
  for (const event of eligibleEvents) {
    householdPrefs[event.id] = {
      telegram: storedHousehold[event.id]?.telegram ?? false,
      email: storedHousehold[event.id]?.email ?? false,
    };
  }

  const now = new Date();
  const when: Record<string, string> = {};
  const instants = [
    ...deliveries.map((row) => row.sentAt ?? row.createdAt),
    ...[targets.telegram, targets.email, smtp, ...(admin ? [household.telegram, household.email] : [])].flatMap((row) => [
      row?.lastErrorAt,
      row?.lastSuccessAt,
    ]),
  ];
  for (const iso of instants) if (iso) when[iso] = localTimeLabel(iso, now);

  const data: NotificationsPageData = {
    role: user.role,
    tab: openTab(Array.isArray(tab) ? tab[0] : tab, user.role),
    // MUST-5.3: these carry whether a password or a token is saved, never the thing itself.
    smtp,
    relayConfigured: relay?.enabled === true,
    targets,
    events: eventsFor(user.role),
    prefs,
    settings: getUserSettings(user.id),
    deliveries,
    presets: SMTP_PRESETS,
    household: { targets: admin ? household : null, eligibleEvents, prefs: householdPrefs },
    when,
  };

  const canSend = targets.telegram?.enabled || targets.email?.enabled || householdList.length > 0;
  return (
    <SettingsFrame title={PLACES.notifications.label} actions={canSend ? <SendDigestNow canNotifyHousehold /> : undefined}>
      <NotificationsClient {...data} />
    </SettingsFrame>
  );
}
