// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import {
  NotificationsClient,
  type NotificationsPageData,
} from '@/app/(app)/settings/notifications/notifications-client';
import { openTab } from '@/app/(app)/settings/notifications/tabs';
import { SMTP_PRESETS } from '@/lib/notify/config';
import { NOTIFICATION_EVENTS, eventsFor, householdEligibleEvents } from '@/lib/notify/events';

const detect = vi.hoisted(() => vi.fn());
vi.mock('@/app/(app)/settings/notifications/actions', () => ({
  saveSmtpAction: vi.fn(async () => ({})),
  removeSmtpAction: vi.fn(async () => ({})),
  testSmtpAction: vi.fn(async () => ({})),
  saveTelegramTargetAction: vi.fn(async () => ({})),
  saveEmailTargetAction: vi.fn(async () => ({})),
  removeTargetAction: vi.fn(async () => ({})),
  testTargetAction: vi.fn(async () => ({})),
  savePreferencesAction: vi.fn(async () => ({})),
  detectTelegramChatIdAction: detect,
  // v1.28.0 Lane 2 (family channels).
  saveHouseholdTelegramTargetAction: vi.fn(async () => ({})),
  saveHouseholdEmailTargetAction: vi.fn(async () => ({})),
  removeHouseholdTargetAction: vi.fn(async () => ({})),
  testHouseholdTargetAction: vi.fn(async () => ({})),
  saveHouseholdPreferencesAction: vi.fn(async () => ({})),
  detectHouseholdTelegramChatIdAction: vi.fn(async () => ({})),
}));

afterEach(() => {
  cleanup();
  detect.mockReset();
});

const SETTINGS = {
  comingDueDays: 14,
  budgetThresholdPct: 80,
  staleImportWeeks: 3,
  dailyHour: 8,
  digestWeekday: 1,
  digestHour: 8,
  summaryFrequency: 'weekly' as const,
};

function props(over: Partial<NotificationsPageData> = {}): NotificationsPageData {
  const role = over.role ?? 'admin';
  return {
    role,
    tab: over.tab ?? 'email',
    smtp: null,
    relayConfigured: over.smtp != null,
    targets: { telegram: null, email: null },
    events: over.events ?? eventsFor(role),
    prefs: {},
    settings: SETTINGS,
    deliveries: [],
    presets: SMTP_PRESETS,
    // v1.28.0 Lane 2 (family channels): mirrors page.tsx's own real narrowing -- a member's
    // copy carries no `targets` at all, matching how `smtp` above is withheld from one too.
    household: {
      targets: role === 'admin' ? { telegram: null, email: null } : null,
      eligibleEvents: householdEligibleEvents(),
      prefs: {},
    },
    ...over,
  };
}

function householdTargetFixture(
  over: Partial<NonNullable<NotificationsPageData['household']['targets']>['telegram']> = {},
) {
  return {
    id: 1,
    scope: 'household' as const,
    userId: null,
    createdByUserId: 1,
    channel: 'telegram' as const,
    destination: '-1001234567890',
    secretSet: false,
    enabled: true,
    verifiedAt: null,
    lastError: null,
    lastErrorAt: null,
    lastSuccessAt: null,
    ...over,
  };
}

function target(over: Partial<NonNullable<NotificationsPageData['targets']['email']>> = {}) {
  return {
    id: 1,
    userId: 1,
    channel: 'email' as const,
    destination: 'sam@example.com',
    secretSet: false,
    enabled: true,
    verifiedAt: null,
    lastError: null,
    lastErrorAt: null,
    lastSuccessAt: null,
    ...over,
  };
}

/** Email set up, Telegram not. The choices show once either is. */
const ONE = { telegram: null, email: target() };

describe('MUST-11.2: the status banner', () => {
  it('says nothing is sent when nothing is set up', () => {
    const { container } = render(<NotificationsClient {...props()} />);
    expect(container.textContent).toContain(
      'Nothing is sent to you until you set up email or Telegram.',
    );
  });

  it('with nothing set up, offers the two ways to set one up and none of the choices', () => {
    const { container, getByRole } = render(<NotificationsClient {...props({ tab: 'events' })} />);
    expect(getByRole('link', { name: 'Set up email' }).getAttribute('href')).toBe('/settings/notifications?tab=email');
    expect(getByRole('link', { name: 'Set up Telegram' }).getAttribute('href')).toBe('/settings/notifications?tab=telegram');
    expect(getByRole('navigation', { name: 'What I am told about' })).toBeTruthy();
    expect(container.querySelector('table, input, select')).toBeNull();
    expect(container.textContent).not.toContain('Tell me when');
    expect(container.textContent).not.toContain('How often and how early');
  });

  it('with one set up, shows the choices and no longer says that nothing is sent', () => {
    const { container, getByText } = render(<NotificationsClient {...props({ tab: 'events', targets: ONE })} />);
    expect(getByText('Tell me when')).toBeTruthy();
    expect(getByText('How often and how early')).toBeTruthy();
    expect(container.textContent).not.toContain('Nothing is sent to you');
  });

  it('surfaces a live last_error, naming the channel', () => {
    const { container } = render(
      <NotificationsClient
        {...props({
          targets: { telegram: null, email: target({ lastError: 'chat not found', lastErrorAt: '2026-08-17T12:00:00.000Z' }) },
        })}
      />,
    );
    expect(container.textContent).toContain('chat not found');
    expect(container.textContent).toMatch(/email/i);
  });
});

describe('MUST-11.1 / §11.3: the admin SMTP section', () => {
  it('is absent for a member and present for an admin', () => {
    expect(render(<NotificationsClient {...props({ role: 'member' })} />).container.textContent).not.toContain('Outbound email');
    cleanup();
    expect(render(<NotificationsClient {...props({ role: 'admin' })} />).container.textContent).toContain('Outbound email');
  });

  it('MUST-8.15 / MUST-11.7: changing the preset prefills host/port/security and swaps the guide', () => {
    const { container, getByLabelText } = render(<NotificationsClient {...props()} />);
    const preset = getByLabelText(/email service/i) as HTMLSelectElement;

    fireEvent.change(preset, { target: { value: 'gmail' } });
    expect((getByLabelText(/^server/i) as HTMLInputElement).value).toBe('smtp.gmail.com');
    expect((getByLabelText(/^port/i) as HTMLInputElement).value).toBe('465');
    expect((getByLabelText(/encryption/i) as HTMLSelectElement).value).toBe('tls');
    expect(container.textContent).toContain('myaccount.google.com');
    expect(container.textContent).not.toContain('smtp2go.com');

    fireEvent.change(preset, { target: { value: 'smtp2go' } });
    expect((getByLabelText(/^server/i) as HTMLInputElement).value).toBe('mail.smtp2go.com');
    expect(container.textContent).toContain('smtp2go.com');
    expect(container.textContent).not.toContain('myaccount.google.com');
  });

  it('MUST-5.6: the password field is empty with the saved placeholder, and offers no reveal', () => {
    const { getByLabelText, container } = render(
      <NotificationsClient
        {...props({
          smtp: {
            preset: 'brevo',
            host: 'smtp-relay.brevo.com',
            port: 587,
            security: 'starttls',
            username: 'me@example.com',
            fromEmail: 'me@example.com',
            fromName: 'Budget Tracker',
            enabled: true,
            passwordSet: true,
            lastError: null,
            lastErrorAt: null,
            lastSuccessAt: '2026-08-17T12:00:00.000Z',
          },
        })}
      />,
    );
    const password = getByLabelText(/^password/i) as HTMLInputElement;
    expect(password.value).toBe('');
    expect(password.placeholder).toBe('•••••••• (saved)');
    expect(password.type).toBe('password');
    expect(container.textContent).not.toMatch(/reveal|show password/i);
  });

  it('a member whose email channel has no relay sees the explanation instead of the buttons', () => {
    const { container, queryByText } = render(
      <NotificationsClient {...props({ role: 'member', smtp: null, targets: { telegram: null, email: target() } })} />,
    );
    expect(container.textContent).toContain('An admin needs to set up outbound email before this can send.');
    expect(queryByText('Send test email')).toBeNull();
  });
});

describe('MUST-11.3: the matrix is generated from the registry', () => {
  it('renders one row per event with a Telegram and an Email checkbox', () => {
    const { container } = render(<NotificationsClient {...props({ tab: 'events', targets: ONE })} />);
    for (const event of NOTIFICATION_EVENTS) {
      expect(container.textContent).toContain(event.label);
      expect(container.querySelector(`input[name="pref:${event.id}:telegram"]`)).not.toBeNull();
      expect(container.querySelector(`input[name="pref:${event.id}:email"]`)).not.toBeNull();
    }
  });

  it('MUST-4.4: an injected registry entry the component has never heard of renders a row', () => {
    const future = {
      id: 'on_pace_overshoot',
      label: 'On pace to overshoot',
      blurb: 'Spending is tracking above the month’s limit.',
      audience: 'all',
      trigger: 'tick',
      defaultEnabled: false,
      householdEligible: false,
      group: 'money',
    } as const;
    const { container } = render(<NotificationsClient {...props({ tab: 'events', targets: ONE, events: [...eventsFor('admin'), future] })} />);
    expect(container.textContent).toContain('On pace to overshoot');
    expect(container.querySelector('input[name="pref:on_pace_overshoot:email"]')).not.toBeNull();
  });

  it('MUST-4.3: admin-only rows are absent for a member', () => {
    const { container } = render(<NotificationsClient {...props({ role: 'member', tab: 'events', targets: ONE })} />);
    expect(container.textContent).toContain('Something is coming due');
    expect(container.textContent).not.toContain('The nightly backup failed');
    expect(container.textContent).not.toContain('A restore finished');
  });

  it('a column for an unconfigured channel is disabled and explains why', () => {
    const { container } = render(
      <NotificationsClient {...props({ tab: 'events', targets: { telegram: null, email: target() } })} />,
    );
    const telegram = container.querySelector('input[name="pref:coming_due:telegram"]') as HTMLInputElement;
    const email = container.querySelector('input[name="pref:coming_due:email"]') as HTMLInputElement;
    expect(telegram.disabled).toBe(true);
    // In view and not a `title`: a phone never shows a tooltip on a box that is off.
    expect(telegram.title).toBe('');
    const reason = document.getElementById(telegram.getAttribute('aria-describedby') ?? '') as HTMLElement;
    expect(reason.textContent).toBe('Not set up yet: Telegram. Its boxes can be ticked once it is.');
    expect(within(reason).getByRole('link').getAttribute('href')).toBe('/settings/notifications?tab=telegram');
    expect(email.disabled).toBe(false);
    expect(email.hasAttribute('aria-describedby')).toBe(false);
  });

  it('reflects the effective value, not the raw stored one', () => {
    const { container } = render(
      <NotificationsClient
        {...props({
          tab: 'events',
          targets: { telegram: null, email: target() },
          prefs: { 'coming_due:email': false, 'weekly_digest:email': true },
        })}
      />,
    );
    expect((container.querySelector('input[name="pref:coming_due:email"]') as HTMLInputElement).defaultChecked).toBe(false);
    expect((container.querySelector('input[name="pref:weekly_digest:email"]') as HTMLInputElement).defaultChecked).toBe(true);
    expect((container.querySelector('input[name="pref:budget_exceeded:email"]') as HTMLInputElement).defaultChecked).toBe(true);
  });

  it('MUST-11.4: the always-visible sentence about what the messages contain', () => {
    const { container } = render(<NotificationsClient {...props({ tab: 'events', targets: ONE })} />);
    expect(container.textContent).toContain(
      'Messages contain amounts, category names and store names, and are delivered by Telegram or by your email provider.',
    );
  });

  it('MUST-5.8: every view that takes a password or a token says that backups hold it', () => {
    for (const tab of ['email', 'telegram', 'family'] as const) {
      const { container } = render(<NotificationsClient {...props({ tab })} />);
      expect(container.textContent).toContain('every backup holds a copy of them');
      cleanup();
    }
  });

  it('MUST-17.2: the six v1.4.0 events render for a member with no component edit', () => {
    // The file's convention, at every one of its existing render sites: props() returns the
    // whole NotificationsPageData and is spread. There is no `data` prop.
    render(<NotificationsClient {...props({ role: 'member', tab: 'events', targets: ONE })} />);
    for (const id of [
      'budget_pace',
      'unusual_transaction',
      'subscription_creep',
      'duplicate_charge',
      'predicted_vs_actual',
      'suggested_budget_refresh',
    ]) {
      expect(document.querySelector(`input[name="pref:${id}:telegram"]`)).not.toBeNull();
      expect(document.querySelector(`input[name="pref:${id}:email"]`)).not.toBeNull();
    }
  });

  it('MUST-9.3: none of the six needs admin rights', () => {
    const memberIds = eventsFor('member').map((event) => event.id);
    for (const id of [
      'budget_pace',
      'unusual_transaction',
      'subscription_creep',
      'duplicate_charge',
      'predicted_vs_actual',
      'suggested_budget_refresh',
    ]) {
      expect(memberIds).toContain(id);
    }
  });

  it('renders every choice about how often and how early', () => {
    const { container, getByLabelText } = render(<NotificationsClient {...props({ tab: 'events', targets: ONE })} />);
    for (const name of ['comingDueDays', 'budgetThresholdPct', 'staleImportWeeks', 'dailyHour', 'digestWeekday', 'digestHour']) {
      expect(container.querySelector(`[name="${name}"]`)).not.toBeNull();
    }
    expect((getByLabelText(/days before/i) as HTMLInputElement).defaultValue).toBe('14');
    expect(container.textContent).toContain('An account can have its own under Accounts.');
  });
});

describe('MUST-11.2: Detect chat ID', () => {
  it('MUST-8.11: is disabled with its hint before a token is saved', () => {
    const { container } = render(<NotificationsClient {...props({ tab: 'telegram' })} />);
    const button = personalTelegram(container).getByText('Detect chat ID') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(container.textContent).toContain('Save your bot token first');
  });

  it('renders a radio per chat and fills the Chat ID field on selection without saving', async () => {
    detect.mockResolvedValue({
      chats: [
        { chatId: '5551234', title: 'Sam Rivera', kind: 'private', lastMessageAt: '2026-08-17T12:00:00.000Z' },
        { chatId: '-1001234567890', title: 'Morgan Family', kind: 'group', lastMessageAt: '2026-08-16T12:00:00.000Z' },
      ],
    });
    const { container } = render(
      <NotificationsClient
        {...props({
          tab: 'telegram',
          targets: { telegram: target({ channel: 'telegram', destination: '', secretSet: true }), email: null },
        })}
      />,
    );
    fireEvent.click(personalTelegram(container).getByText('Detect chat ID'));
    await waitFor(() => expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(2));
    expect(container.textContent).toContain('Morgan Family');
    expect(container.textContent).toContain('-1001234567890');

    fireEvent.click(container.querySelectorAll('input[type="radio"]')[1] as HTMLInputElement);
    expect((personalTelegram(container).getByLabelText(/chat id/i) as HTMLInputElement).value).toBe('-1001234567890');
    // Nothing is saved until Save is pressed.
    const actions = await import('@/app/(app)/settings/notifications/actions');
    expect(actions.saveTelegramTargetAction).not.toHaveBeenCalled();
  });

  it('MUST-8.10: renders the exact empty-state and error sentences', async () => {
    const withToken = props({
      tab: 'telegram',
      targets: { telegram: target({ channel: 'telegram', destination: '', secretSet: true }), email: null },
    });

    detect.mockResolvedValue({ chats: [] });
    const first = render(<NotificationsClient {...withToken} />);
    fireEvent.click(personalTelegram(first.container).getByText('Detect chat ID'));
    await waitFor(() =>
      expect(first.container.textContent).toContain(
        'No messages yet. Open Telegram, find your bot, send it any message, then press this again.',
      ),
    );
    cleanup();

    detect.mockResolvedValue({
      error: 'That bot token was rejected by Telegram. Check you pasted the whole thing, then save it again.',
    });
    const second = render(<NotificationsClient {...withToken} />);
    fireEvent.click(personalTelegram(second.container).getByText('Detect chat ID'));
    await waitFor(() =>
      expect(second.container.textContent).toContain(
        'That bot token was rejected by Telegram. Check you pasted the whole thing, then save it again.',
      ),
    );
  });
});

describe('Fix: the Chat ID field explains the token-first flow while it is still empty', () => {
  it('shows the hint when there is no destination yet, and hides it once one is saved', () => {
    const empty = render(
      <NotificationsClient
        {...props({
          tab: 'telegram',
          targets: { telegram: target({ channel: 'telegram', destination: '', secretSet: true }), email: null },
        })}
      />,
    );
    expect(empty.container.textContent).toContain('Fill this in after saving the token above');
    cleanup();

    const filled = render(
      <NotificationsClient
        {...props({
          tab: 'telegram',
          targets: { telegram: target({ channel: 'telegram', destination: '5551234', secretSet: true }), email: null },
        })}
      />,
    );
    expect(filled.container.textContent).not.toContain('Fill this in after saving the token above');
  });
});

function telegramEnabledCheckbox(container: HTMLElement): HTMLInputElement {
  const chatIdInput = container.querySelector('#telegram-chat') as HTMLInputElement;
  const form = chatIdInput.closest('form') as HTMLFormElement;
  return form.querySelector('input[name="enabled"]') as HTMLInputElement;
}

function personalTelegram(container: HTMLElement) {
  return within(container.querySelector('#telegram-channel') as HTMLElement);
}

describe('Round 2 fix (HIGH): the Telegram Enabled checkbox defaults to the saved state and is disabled without a chat ID', () => {
  it('is unchecked and disabled for a brand-new target — the exact state guides.tsx step 6 leaves the form in', () => {
    const { container } = render(<NotificationsClient {...props({ tab: 'telegram' })} />);
    const checkbox = telegramEnabledCheckbox(container);
    expect(checkbox.checked).toBe(false);
    expect(checkbox.disabled).toBe(true);
    expect(container.textContent).toContain('Enter a chat ID first.');
  });

  it('is unchecked and disabled for a saved token-only target (empty chat ID)', () => {
    const { container } = render(
      <NotificationsClient
        {...props({
          tab: 'telegram',
          targets: { telegram: target({ channel: 'telegram', destination: '', secretSet: true, enabled: false }), email: null },
        })}
      />,
    );
    const checkbox = telegramEnabledCheckbox(container);
    expect(checkbox.checked).toBe(false);
    expect(checkbox.disabled).toBe(true);
  });

  it('is enabled and reflects the saved state once a chat ID exists', () => {
    const { container } = render(
      <NotificationsClient
        {...props({
          tab: 'telegram',
          targets: { telegram: target({ channel: 'telegram', destination: '5551234', secretSet: true, enabled: true }), email: null },
        })}
      />,
    );
    const checkbox = telegramEnabledCheckbox(container);
    expect(checkbox.checked).toBe(true);
    expect(checkbox.disabled).toBe(false);
  });

  it('typing a chat ID into the field re-enables the checkbox', () => {
    const { container } = render(<NotificationsClient {...props({ tab: 'telegram' })} />);
    const chatIdInput = personalTelegram(container).getByLabelText(/chat id/i) as HTMLInputElement;
    expect(telegramEnabledCheckbox(container).disabled).toBe(true);
    fireEvent.change(chatIdInput, { target: { value: '5551234' } });
    expect(telegramEnabledCheckbox(container).disabled).toBe(false);
  });
});

describe('Round 2 fix (MED): Send test message is disabled without a saved chat ID', () => {
  it('is disabled for a token-only target and enabled once a destination is saved', () => {
    const withoutDestination = render(
      <NotificationsClient
        {...props({
          tab: 'telegram',
          targets: { telegram: target({ channel: 'telegram', destination: '', secretSet: true, enabled: false }), email: null },
        })}
      />,
    );
    expect((personalTelegram(withoutDestination.container).getByText('Send test message') as HTMLButtonElement).disabled).toBe(
      true,
    );
    cleanup();

    const withDestination = render(
      <NotificationsClient
        {...props({
          tab: 'telegram',
          targets: { telegram: target({ channel: 'telegram', destination: '5551234', secretSet: true, enabled: true }), email: null },
        })}
      />,
    );
    expect((personalTelegram(withDestination.container).getByText('Send test message') as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});

describe('MUST-11.8: the guide closing line matches the rendered button label', () => {
  it('asserts against the button, not a duplicated literal', () => {
    const { getByText, container } = render(
      <NotificationsClient
        {...props({
          tab: 'telegram',
          targets: { telegram: target({ channel: 'telegram', destination: '1', secretSet: true }), email: null },
        })}
      />,
    );
    const label = (getByText('Send test message') as HTMLButtonElement).textContent ?? '';
    expect(container.textContent).toContain(`press ${label}`);
  });
});

describe('§11.4: an email address nobody has tried', () => {
  it('says so until a test has gone through', () => {
    const unverified = render(<NotificationsClient {...props({ targets: { telegram: null, email: target() } })} />);
    expect(unverified.container.textContent).toContain('Not tested yet');
    cleanup();
    const verified = render(
      <NotificationsClient {...props({ targets: { telegram: null, email: target({ verifiedAt: '2026-08-17T12:00:00.000Z' }) } })} />,
    );
    expect(verified.container.textContent).not.toContain('Not tested yet');
  });
});

describe('§11.6: recent deliveries', () => {
  it('lists when, event, channel, status and the scrubbed error, with no retry button', () => {
    const { container, queryByText } = render(
      <NotificationsClient
        {...props({
          tab: 'deliveries',
          deliveries: [
            {
              id: 3,
              userId: 1,
              userName: 'Sam',
              channel: 'email',
              eventId: 'coming_due',
              status: 'failed',
              lastError: '550 mailbox unavailable',
              createdAt: '2026-08-17T12:00:00.000Z',
              sentAt: null,
            },
          ],
        })}
      />,
    );
    expect(container.textContent).toContain('Something is coming due');
    expect(container.textContent).toContain('550 mailbox unavailable');
    expect(queryByText(/retry/i)).toBeNull();
  });

  it('shows the household clock the server worked out, and never a raw instant', () => {
    const { container } = render(
      <NotificationsClient
        {...props({
          tab: 'deliveries',
          when: { '2026-08-17T12:35:00.000Z': '08:35' },
          deliveries: [
            {
              id: 1,
              userId: 1,
              userName: 'Sam',
              channel: 'telegram',
              eventId: 'coming_due',
              status: 'sent',
              lastError: null,
              createdAt: '2026-08-17T12:34:56.000Z',
              sentAt: '2026-08-17T12:35:00.000Z',
            },
          ],
        })}
      />,
    );
    expect(container.querySelector('ul[aria-label="Recent messages"] li')?.textContent).toBe('Something is coming dueSam, Telegram, 08:35Sent');
    expect(container.textContent).not.toContain('2026-08-17T12:35:00.000Z');
  });

  it('review fix (LOW): renders each status as a badge, distinguishing sent/failed/pending', () => {
    const row = (status: 'sent' | 'failed' | 'pending') => ({
      id: 1,
      userId: 1,
      userName: 'Sam',
      channel: 'email' as const,
      eventId: 'coming_due',
      status,
      lastError: null,
      createdAt: '2026-08-17T12:00:00.000Z',
      sentAt: null,
    });
    const sent = render(<NotificationsClient {...props({ tab: 'deliveries', deliveries: [row('sent')] })} />);
    const sentBadge = sent.container.querySelector('.badge');
    expect(sentBadge?.textContent).toBe('Sent');
    expect(sentBadge?.className).toContain('badge--green');
    cleanup();

    const failed = render(<NotificationsClient {...props({ tab: 'deliveries', deliveries: [row('failed')] })} />);
    const failedBadge = failed.container.querySelector('.badge');
    expect(failedBadge?.textContent).toBe('Failed');
    expect(failedBadge?.className).toContain('badge--red');
    cleanup();

    const pending = render(<NotificationsClient {...props({ tab: 'deliveries', deliveries: [row('pending')] })} />);
    const pendingBadge = pending.container.querySelector('.badge');
    expect(pendingBadge?.textContent).toBe('Pending');
    expect(pendingBadge?.className).toContain('badge--amber');
  });

  it('review fix (LOW): shows an EmptyState instead of an empty table when there are zero rows', () => {
    const { container, queryByText } = render(<NotificationsClient {...props({ tab: 'deliveries', deliveries: [] })} />);
    expect(container.textContent).toContain('Nothing sent yet.');
    expect(queryByText('When')).toBeNull();
  });
});

describe('review fix (MED-LOW): Detect chat ID recovers from a rejected action', () => {
  it('re-enables the button and shows an inline error instead of sticking at "Working…"', async () => {
    detect.mockRejectedValue(new Error('network dropped'));
    const { container } = render(
      <NotificationsClient
        {...props({
          tab: 'telegram',
          targets: { telegram: target({ channel: 'telegram', destination: '', secretSet: true }), email: null },
        })}
      />,
    );
    // Captured once, before the click: an exact-text query still resolves uniquely (guides.tsx's
    // "press Detect chat ID" is a different string), but re-querying by text after the click
    // would not need to change either way — grabbing the same node keeps the assertion below
    // about this element regardless of its label at that instant ("Working…" vs "Detect chat ID").
    const button = personalTelegram(container).getByText('Detect chat ID') as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(button.textContent).toBe('Detect chat ID');
    expect(container.textContent).toContain('Could not reach the server');
  });
});

describe('review fix (LOW): stale local state does not survive a Remove', () => {
  it('the SMTP form resets to preset defaults once data.smtp goes from set to null', () => {
    const configured = props({
      smtp: {
        preset: 'gmail',
        host: 'smtp.gmail.com',
        port: 465,
        security: 'tls',
        username: 'me@example.com',
        fromEmail: 'me@example.com',
        fromName: 'Budget Tracker',
        enabled: true,
        passwordSet: true,
        lastError: null,
        lastErrorAt: null,
        lastSuccessAt: null,
      },
    });
    const { getByLabelText, rerender } = render(<NotificationsClient {...configured} />);
    expect((getByLabelText(/^server/i) as HTMLInputElement).value).toBe('smtp.gmail.com');

    // Simulate the server re-render a successful Remove causes: data.smtp -> null.
    rerender(<NotificationsClient {...props({ smtp: null })} />);
    expect((getByLabelText(/^server/i) as HTMLInputElement).value).toBe(SMTP_PRESETS.brevo.host);
  });

  it('the Telegram Chat ID field clears once data.targets.telegram goes from set to null', () => {
    const configured = props({
      tab: 'telegram',
      targets: { telegram: target({ channel: 'telegram', destination: '5551234', secretSet: true }), email: null },
    });
    const { container, rerender } = render(<NotificationsClient {...configured} />);
    expect((personalTelegram(container).getByLabelText(/chat id/i) as HTMLInputElement).value).toBe('5551234');

    rerender(<NotificationsClient {...props({ tab: 'telegram', targets: { telegram: null, email: null } })} />);
    expect((personalTelegram(container).getByLabelText(/chat id/i) as HTMLInputElement).value).toBe('');
  });
});

describe('review fix (MED): the admin payload never carries a delivery subject or attempts count', () => {
  it('toDeliveryForClient (page.tsx) strips subject and attempts, keeping everything the UI renders', async () => {
    const { toDeliveryForClient } = await import('@/app/(app)/settings/notifications/page');
    const raw = {
      id: 3,
      userId: 7,
      channel: 'email' as const,
      eventId: 'coming_due',
      subject: 'Coming due: Water heater warranty',
      status: 'sent' as const,
      attempts: 1,
      lastError: null,
      createdAt: '2026-08-17T12:00:00.000Z',
      sentAt: '2026-08-17T12:00:05.000Z',
    };
    const mapped = toDeliveryForClient(raw, 'Sam');
    const serialized = JSON.stringify(mapped);
    expect(serialized).not.toMatch(/"subject"/);
    expect(serialized).not.toMatch(/"attempts"/);
    expect(mapped).toMatchObject({
      id: 3,
      userId: 7,
      channel: 'email',
      eventId: 'coming_due',
      status: 'sent',
      lastError: null,
      createdAt: '2026-08-17T12:00:00.000Z',
      sentAt: '2026-08-17T12:00:05.000Z',
      userName: 'Sam',
    });
  });
});

describe('the list of messages on a phone', () => {
  it('names the channel beside each box, and leaves the second sentence of a description out', () => {
    const { container } = render(<NotificationsClient {...props({ tab: 'events', targets: ONE })} />);
    const row = container.querySelector('input[name="pref:budget_exceeded:email"]')!.closest('tr')!;
    expect([...row.querySelectorAll('label')].map((label) => label.textContent)).toEqual(['Telegram', 'Email']);
    const more = within(row).getByText(/^Reported in the spending summary/);
    expect(more.className).toContain('max-sm:hidden');
    expect(more.parentElement!.textContent).toMatch(/^A category has spent more than its budget\. Reported/);
  });
});

describe('MUST-5.3: no credential ever reaches these props', () => {
  it('the serialized props contain no password and no token field', () => {
    const serialized = JSON.stringify(props({ targets: { telegram: target({ channel: 'telegram', secretSet: true }), email: target() } }));
    expect(serialized).not.toMatch(/"password"/);
    expect(serialized).not.toMatch(/"botToken"/);
    expect(serialized).not.toMatch(/"secretEncrypted"/);
    expect(serialized).toContain('"secretSet":true');
  });

  it('v1.28.0 Lane 2: the same holds for the family channel -- serialized props and the rendered token field', () => {
    const data = props({
      tab: 'family',
      household: {
        targets: { telegram: householdTargetFixture({ secretSet: true }), email: null },
        eligibleEvents: householdEligibleEvents(),
        prefs: {},
      },
    });
    const serialized = JSON.stringify(data);
    expect(serialized).not.toMatch(/"botToken"/);
    expect(serialized).not.toMatch(/"secretEncrypted"/);
    expect(serialized).toContain('"secretSet":true');

    const { container } = render(<NotificationsClient {...data} />);
    const tokenField = container.querySelector('#household-telegram-token') as HTMLInputElement;
    expect(tokenField.value).toBe('');
    expect(tokenField.placeholder).toBe('•••••••• (saved)');
  });
});

describe('the family channel', () => {
  const FAMILY_CHAT = { telegram: householdTargetFixture(), email: null };

  it('is one view for an admin, and none of its controls exist for a member', () => {
    const household = { targets: FAMILY_CHAT, eligibleEvents: householdEligibleEvents(), prefs: {} };
    const admin = render(<NotificationsClient {...props({ role: 'admin', tab: 'family', household })} />);
    expect(admin.container.textContent).toContain('Family Telegram');
    expect(admin.container.textContent).toContain('Family email');
    expect(admin.container.querySelector('input[name^="household-pref:"]')).not.toBeNull();
    cleanup();

    const unset = render(<NotificationsClient {...props({ role: 'admin', tab: 'family' })} />);
    expect(unset.container.querySelector('input[name^="household-pref:"]')).toBeNull();
    expect(unset.container.textContent).toContain('Set up the family chat or address above first.');
    cleanup();

    for (const tab of ['events', 'email', 'telegram', 'deliveries'] as const) {
      const member = render(<NotificationsClient {...props({ role: 'member', tab })} />);
      expect(member.container.querySelector('[id^="household-"], input[name^="household-pref:"]')).toBeNull();
      expect(member.container.textContent).not.toContain('Family');
      cleanup();
    }
  });

  it('a member sees nothing about the family channel when nothing is routed away from them -- no zero state', () => {
    const { container } = render(<NotificationsClient {...props({ role: 'member', tab: 'events' })} />);
    expect(container.textContent).not.toContain('Family channel');
  });

  it('a member sees a read-only explanation naming exactly what is routed away from them once an admin has routed something', () => {
    const eligible = householdEligibleEvents();
    const comingDue = eligible.find((event) => event.id === 'coming_due')!;
    const { container } = render(
      <NotificationsClient
        {...props({
          role: 'member',
          tab: 'events',
          household: {
            targets: null,
            eligibleEvents: eligible,
            prefs: { [comingDue.id]: { telegram: false, email: true } },
          },
        })}
      />,
    );
    expect(container.textContent).toContain('Family channel');
    expect(container.textContent).toContain(comingDue.label);
    // No controls -- read-only, per the brief's own choice of wording.
    expect(container.querySelector('input[name^="household-pref:"]')).toBeNull();
    expect(container.querySelector('#household-telegram-token')).toBeNull();
  });

  it('states the routing consequence in view, for both an admin and a member who is affected by it', () => {
    const SENTENCE =
      "Turn one of these on and that event goes to the family channel instead of to each person.";
    const admin = render(<NotificationsClient {...props({ role: 'admin', tab: 'family' })} />);
    expect(admin.container.textContent).toContain(SENTENCE);
    cleanup();

    const eligible = householdEligibleEvents();
    const comingDue = eligible.find((event) => event.id === 'coming_due')!;
    const member = render(
      <NotificationsClient
        {...props({
          role: 'member',
          tab: 'events',
          household: { targets: null, eligibleEvents: eligible, prefs: { [comingDue.id]: { telegram: false, email: true } } },
        })}
      />,
    );
    expect(member.container.textContent).toContain(SENTENCE);
  });

  it('the routing matrix lists exactly householdEligibleEvents() -- an excluded security event has no control', () => {
    const eligible = householdEligibleEvents();
    const { container } = render(
      <NotificationsClient
        {...props({ tab: 'family', household: { targets: FAMILY_CHAT, eligibleEvents: eligible, prefs: {} } })}
      />,
    );
    for (const event of eligible) {
      expect(container.querySelector(`input[name="household-pref:${event.id}:telegram"]`)).not.toBeNull();
      expect(container.querySelector(`input[name="household-pref:${event.id}:email"]`)).not.toBeNull();
    }
    // new_signin is a security event -- householdEligibleEvents() excludes it (household.ts's
    // own contract), and this asserts the matrix never invents a control it was not handed.
    expect(eligible.some((event) => event.id === 'new_signin')).toBe(false);
    expect(container.querySelector('input[name="household-pref:new_signin:telegram"]')).toBeNull();
    expect(container.querySelector('input[name="household-pref:new_signin:email"]')).toBeNull();
  });

  it('a column for an unconfigured family channel is disabled and explains why, exactly like the personal matrix', () => {
    const eligible = householdEligibleEvents();
    const comingDue = eligible.find((event) => event.id === 'coming_due')!;
    const { container } = render(
      <NotificationsClient
        {...props({
          tab: 'family',
          household: { targets: { telegram: null, email: householdTargetFixture({ channel: 'email' }) }, eligibleEvents: eligible, prefs: {} },
        })}
      />,
    );
    const telegramBox = container.querySelector(`input[name="household-pref:${comingDue.id}:telegram"]`) as HTMLInputElement;
    const emailBox = container.querySelector(`input[name="household-pref:${comingDue.id}:email"]`) as HTMLInputElement;
    expect(telegramBox.disabled).toBe(true);
    expect(document.getElementById(telegramBox.getAttribute('aria-describedby') ?? '')?.textContent).toContain('Not set up yet: Telegram');
    expect(emailBox.disabled).toBe(false);
  });

  it('removing a family channel opens a RowDialog naming what stops arriving; Cancel writes nothing, confirming calls removeHouseholdTargetAction', async () => {
    const eligible = householdEligibleEvents();
    const comingDue = eligible.find((event) => event.id === 'coming_due')!;
    const { container, getByText } = render(
      <NotificationsClient
        {...props({
          tab: 'family',
          household: {
            targets: { telegram: householdTargetFixture(), email: null },
            eligibleEvents: eligible,
            prefs: { [comingDue.id]: { telegram: true, email: false } },
          },
        })}
      />,
    );
    fireEvent.click(getByText('Delete'));
    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain(comingDue.label);

    const actionsModule = await import('@/app/(app)/settings/notifications/actions');
    fireEvent.click(within(dialog).getByText('Cancel'));
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(actionsModule.removeHouseholdTargetAction).not.toHaveBeenCalled();

    fireEvent.click(getByText('Delete'));
    const reopened = container.querySelector('[role="dialog"]') as HTMLElement;
    fireEvent.click(within(reopened).getByText('Delete'));
    await waitFor(() => expect(actionsModule.removeHouseholdTargetAction).toHaveBeenCalledTimes(1));
    const submitted = vi.mocked(actionsModule.removeHouseholdTargetAction).mock.calls[0]?.[0] as FormData;
    expect(submitted.get('channel')).toBe('telegram');
  });

  it('setting a family Telegram channel submits to saveHouseholdTelegramTargetAction', async () => {
    const { container } = render(<NotificationsClient {...props({ tab: 'family' })} />);
    const tokenField = container.querySelector('#household-telegram-token') as HTMLInputElement;
    const chatField = container.querySelector('#household-telegram-chat') as HTMLInputElement;
    fireEvent.change(tokenField, { target: { value: '123456789:AAHk3f-EXAMPLE-tokenxxxxxxxxxxxxxxxxxx' } });
    fireEvent.change(chatField, { target: { value: '-1001234567890' } });
    fireEvent.click(tokenField.closest('form')!.querySelector('button[type="submit"]')!);

    const actionsModule = await import('@/app/(app)/settings/notifications/actions');
    await waitFor(() => expect(actionsModule.saveHouseholdTelegramTargetAction).toHaveBeenCalledTimes(1));
    const submitted = vi.mocked(actionsModule.saveHouseholdTelegramTargetAction).mock.calls[0]?.[1] as FormData;
    expect(submitted.get('destination')).toBe('-1001234567890');
    expect(submitted.get('botToken')).toBe('123456789:AAHk3f-EXAMPLE-tokenxxxxxxxxxxxxxxxxxx');
  });

  it('ticking a box saves at once, with no Save button', async () => {
    const eligible = householdEligibleEvents();
    const comingDue = eligible.find((event) => event.id === 'coming_due')!;
    const { container } = render(
      <NotificationsClient
        {...props({
          tab: 'family',
          household: { targets: { telegram: null, email: householdTargetFixture({ channel: 'email' }) }, eligibleEvents: eligible, prefs: {} },
        })}
      />,
    );
    const emailBox = container.querySelector(`input[name="household-pref:${comingDue.id}:email"]`) as HTMLInputElement;
    fireEvent.click(emailBox);
    expect(emailBox.closest('form')!.querySelector('button[type="submit"]')).toBeNull();

    const actionsModule = await import('@/app/(app)/settings/notifications/actions');
    await waitFor(() => expect(actionsModule.saveHouseholdPreferencesAction).toHaveBeenCalledTimes(1));
    const submitted = vi.mocked(actionsModule.saveHouseholdPreferencesAction).mock.calls[0]?.[1] as FormData;
    expect(submitted.get(`household-pref:${comingDue.id}:email`)).toBe('on');
  });
});

describe('the views', () => {
  it('opens what the address names, and the first one for anything else', () => {
    for (const tab of ['events', 'email', 'telegram', 'family', 'deliveries']) expect(openTab(tab, 'admin')).toBe(tab);
    for (const other of ['sms', '', undefined, 42]) expect(openTab(other, 'admin')).toBe('events');
    expect(openTab('family', 'member')).toBe('events');
  });

  it('each shows its own part and none of the others', () => {
    const own = {
      events: 'Tell me when',
      email: 'My email',
      telegram: 'My Telegram',
      family: 'Send here instead',
      deliveries: 'Recent messages',
    } as const;
    for (const tab of Object.keys(own) as (keyof typeof own)[]) {
      const { container } = render(<NotificationsClient {...props({ tab, targets: ONE })} />);
      const headings = [...container.querySelectorAll('h2')].map((node) => node.textContent);
      for (const [other, heading] of Object.entries(own)) {
        expect({ tab, heading, shown: headings.includes(heading) }).toEqual({ tab, heading, shown: other === tab });
      }
      cleanup();
    }
  });

  it('are links in order, with the open one marked', () => {
    const { getByRole } = render(<NotificationsClient {...props({ tab: 'events' })} />);
    const links = within(getByRole('navigation', { name: 'What I am told about' })).getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['What and when', 'Email', 'Telegram', 'Family channel', 'Sent']);
    expect(links.map((link) => link.getAttribute('href'))).toEqual(
      ['events', 'email', 'telegram', 'family', 'deliveries'].map((tab) => `/settings/notifications?tab=${tab}`),
    );
    expect(links.filter((link) => link.getAttribute('aria-current') === 'page').map((link) => link.textContent)).toEqual([
      'What and when',
    ]);
  });
});

describe('what and when saves itself', () => {
  const withEmail = () => props({ tab: 'events', targets: { telegram: null, email: target() } });

  it('sends the whole form on a tick, so one save never drops another', async () => {
    const actions = await import('@/app/(app)/settings/notifications/actions');
    const { container, getByRole } = render(<NotificationsClient {...withEmail()} />);
    const box = (id: string) => container.querySelector(`input[name="pref:${id}:email"]`) as HTMLInputElement;
    expect(box('budget_exceeded').checked).toBe(true);

    fireEvent.click(box('budget_exceeded'));
    fireEvent.click(box('new_signin'));
    await waitFor(() => expect(actions.savePreferencesAction).toHaveBeenCalledTimes(2));
    const last = vi.mocked(actions.savePreferencesAction).mock.calls[1]![1];
    expect(last.has('pref:budget_exceeded:email')).toBe(false);
    expect(last.get('comingDueDays')).toBe('14');
    expect(last.get('summaryFrequency')).toBe('weekly');
    await waitFor(() => expect(getByRole('status').textContent).toContain('Saved'));
  });

  it('sends a typed number when the field is left, not on every key', async () => {
    const actions = await import('@/app/(app)/settings/notifications/actions');
    const { getByLabelText } = render(<NotificationsClient {...withEmail()} />);
    const days = getByLabelText(/days before/i);
    fireEvent.blur(days);
    fireEvent.change(days, { target: { value: '2' } });
    fireEvent.change(days, { target: { value: '21' } });
    expect(actions.savePreferencesAction).not.toHaveBeenCalled();
    fireEvent.blur(days);
    await waitFor(() => expect(actions.savePreferencesAction).toHaveBeenCalledTimes(1));
    expect(vi.mocked(actions.savePreferencesAction).mock.calls[0]![1].get('comingDueDays')).toBe('21');
  });

  it('says why when a number is refused', async () => {
    const actions = await import('@/app/(app)/settings/notifications/actions');
    vi.mocked(actions.savePreferencesAction).mockResolvedValueOnce({ error: 'Too big: expected number to be <=365' });
    const { getByLabelText, findByText } = render(<NotificationsClient {...withEmail()} />);
    const days = getByLabelText(/days before/i);
    fireEvent.change(days, { target: { value: '400' } });
    fireEvent.blur(days);
    expect(await findByText('Too big: expected number to be <=365')).toBeTruthy();
  });
});

describe('the preferences are grouped', () => {
  it('renders one heading per group, in order', () => {
    const { container } = render(<NotificationsClient {...props({ tab: 'events', targets: ONE })} />);
    const headings = [...container.querySelectorAll('th[scope="rowgroup"]')].map(
      (node) => node.querySelector('span')?.textContent,
    );
    expect(headings).toEqual(['Money coming and going', 'Loans and goals', 'This app and your account']);
  });

  it('files the loan and goal events under "Loans and goals"', () => {
    const { container } = render(<NotificationsClient {...props({ tab: 'events', targets: ONE })} />);
    const rows = [...container.querySelectorAll('tbody tr')];
    const start = rows.findIndex((row) => row.querySelector('th[scope="rowgroup"] span')?.textContent === 'Loans and goals');
    const end = rows.findIndex((row, index) => index > start && row.querySelector('th[scope="rowgroup"]'));
    const inGroup = rows
      .slice(start + 1, end === -1 ? rows.length : end)
      .flatMap((row) => [...row.querySelectorAll('input')].map((input) => input.getAttribute('name') ?? ''));
    for (const event of ['loan_interest_posted', 'loan_payment_missed', 'loan_reconcile_due', 'loan_paid_off', 'goal_reached', 'goal_off_pace']) {
      expect({ event, present: inGroup.some((name) => name.includes(event)) }).toEqual({ event, present: true });
    }
  });
});
