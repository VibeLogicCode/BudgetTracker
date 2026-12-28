/**
 * The views of this page. A plain module on purpose: `page.tsx` checks `?tab=` on the server, and a
 * Server Component cannot call a function it imports from a `'use client'` file (it gets a reference,
 * not the function). tests/ops/client-bundle.test.ts guards that line.
 */
export type NotificationTab = 'events' | 'email' | 'telegram' | 'family' | 'deliveries';

/** The family channel is set up by an admin, so nobody else has that view. */
export function notificationTabs(role: 'admin' | 'member'): readonly NotificationTab[] {
  return role === 'admin'
    ? ['events', 'email', 'telegram', 'family', 'deliveries']
    : ['events', 'email', 'telegram', 'deliveries'];
}

/** Any text can arrive in `?tab=`. What this person has no view for opens the first one. */
export function openTab(value: unknown, role: 'admin' | 'member'): NotificationTab {
  const tabs = notificationTabs(role);
  return tabs.find((tab) => tab === value) ?? tabs[0]!;
}

export function tabHref(tab: NotificationTab): string {
  return `/settings/notifications?tab=${tab}`;
}

export const TAB_LABEL: Record<NotificationTab, string> = {
  events: 'What and when',
  email: 'Email',
  telegram: 'Telegram',
  family: 'Family channel',
  deliveries: 'Sent',
};
