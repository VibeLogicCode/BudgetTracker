'use client';

import Link from 'next/link';
import { buttonClass } from '@/components/ui/Button';
import { Notice } from '@/components/ui/Notice';
import { Tabs } from '@/components/ui/Tabs';
import { PLACES } from '@/lib/places';
import type { NotificationsPageData } from './common';
import { EmailTab } from './email-tab';
import { EventsTab } from './events-tab';
import { FamilyTab } from './family-tab';
import { SentTab } from './sent-tab';
import { notificationTabs, TAB_LABEL, tabHref, type NotificationTab } from './tabs';
import { TelegramTab } from './telegram-tab';

export type { NotificationsPageData } from './common';

const NOTHING_YET = 'Nothing is sent to you until you set up email or Telegram.'; // §11.2

const VIEW: Record<NotificationTab, (data: NotificationsPageData) => React.ReactNode> = {
  events: EventsTab,
  email: EmailTab,
  telegram: TelegramTab,
  family: FamilyTab,
  deliveries: SentTab,
};

export function NotificationsClient(data: NotificationsPageData) {
  const { telegram, email } = data.targets;
  const dormant = !(telegram?.enabled ?? false) && !(email?.enabled ?? false);
  const failing = [
    { channel: 'Telegram', error: telegram?.lastError },
    { channel: 'Email', error: email?.lastError },
    { channel: 'Outbound email', error: data.smtp?.lastError },
  ].filter((entry) => entry.error);
  const View = VIEW[data.tab];

  return (
    <div className="flex flex-col gap-6">
      {dormant ? (
        <Notice tone="info">
          {NOTHING_YET}
          {data.tab === 'events' ? (
            <span className="mt-1.5 flex flex-wrap gap-2">
              {(['email', 'telegram'] as const).map((channel) => (
                <Link key={channel} href={tabHref(channel)} className={buttonClass('secondary')}>
                  Set up {CHANNEL_LABEL[channel] === 'Email' ? 'email' : CHANNEL_LABEL[channel]}
                </Link>
              ))}
            </span>
          ) : null}
        </Notice>
      ) : null}
      {failing.map((entry) => (
        <Notice key={entry.channel} tone="error" title={entry.channel}>
          {entry.error}
        </Notice>
      ))}
      <Tabs
        label={PLACES.notifications.label}
        items={notificationTabs(data.role).map((tab) => ({ href: tabHref(tab), label: TAB_LABEL[tab] }))}
        current={tabHref(data.tab)}
      />
      <View {...data} />
    </div>
  );
}
