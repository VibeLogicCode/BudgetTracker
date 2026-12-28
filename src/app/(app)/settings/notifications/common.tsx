'use client';

import { useState } from 'react';
import { Notice } from '@/components/ui/Notice';
import { buttonClass } from '@/components/ui/Button';
import { hintClass } from '@/components/ui/form';
import type { SMTP_PRESETS, SmtpRecord, TargetRecord, UserSettings } from '@/lib/notify/config';
import type { Channel, NotificationEventDef } from '@/lib/notify/events';
import type { NotificationTargetRow } from '@/lib/notify/household';
import type { DeliveryRow } from '@/lib/notify/outbox';
import type { DetectChatIdState, NotificationsState } from './actions';
import type { NotificationTab } from './tabs';

export interface NotificationsPageData {
  role: 'admin' | 'member';
  tab: NotificationTab;
  /** Admins only: a member never receives the mail server's details (§11.3). */
  smtp: SmtpRecord | null;
  /** Everyone: whether email can go out at all, so a member's email view explains itself. */
  relayConfigured: boolean;
  targets: { telegram: TargetRecord | null; email: TargetRecord | null };
  events: readonly NotificationEventDef[];
  /** Effective values, keyed `${eventId}:${channel}` (MUST-3.7, resolved on the server). */
  prefs: Record<string, boolean>;
  settings: UserSettings;
  /**
   * `subject` and `attempts` are left out by page.tsx's `toDeliveryForClient`: neither is shown, and
   * in an admin's view of everyone a subject would carry other people's item and category names.
   */
  deliveries: (Omit<DeliveryRow, 'subject' | 'attempts'> & { userName: string })[];
  presets: typeof SMTP_PRESETS;
  household: {
    /** Withheld from a member, who has no controls for it. They learn only what is sent there. */
    targets: { telegram: NotificationTargetRow | null; email: NotificationTargetRow | null } | null;
    /** Narrowed on the server to what this person's own role could ever receive. */
    eligibleEvents: readonly NotificationEventDef[];
    /** False where nobody has ever chosen. */
    prefs: Record<string, { telegram: boolean; email: boolean }>;
  };
  /** The household's own clock for each instant on this page, worked out on the server. */
  when?: Readonly<Record<string, string>>;
}

export const CHANNELS = ['telegram', 'email'] as const;
export const CHANNEL_LABEL: Record<Channel, string> = { telegram: 'Telegram', email: 'Email' };
export const PASSWORD_PLACEHOLDER = '•••••••• (saved)'; // MUST-5.6
export const NO_RELAY = 'An admin needs to set up outbound email before this can send.'; // §11.3
export const BACKUP_SENTENCE =
  'Passwords and bot tokens are stored encrypted, and every backup holds a copy of them. Keep your backups somewhere private.'; // MUST-5.8
/** Shown wherever a message can be moved to the family channel, and to a member it was moved from. */
export const HOUSEHOLD_INSTEAD_OF_SENTENCE =
  "Turn one of these on and that event goes to the family channel instead of to each person's own notifications — not both.";

const DETECT_UNREACHABLE = 'Could not reach the server. Check your connection and try again.';
/** §11.4: the kind shown beside a chat that was found. */
const KIND_LABEL = { private: 'Private chat', group: 'Group', supergroup: 'Group', channel: 'Channel' } as const;

export type Action = (formData: FormData) => void;

export function stamp(iso: string, when: NotificationsPageData['when'] = {}): string {
  return when[iso] ?? iso.slice(0, 16).replace('T', ' ');
}

/** What the last press said. */
export function Outcome({ state }: { state: NotificationsState }) {
  if (state.error) return <Notice tone="error">{state.error}</Notice>;
  if (state.message) return <Notice tone="success">{state.message}</Notice>;
  return null;
}

/** Whether a channel has been proved to work, and what went wrong or right last. */
export function ChannelHealth({
  target,
  testLabel,
  when,
}: {
  target: Pick<TargetRecord, 'verifiedAt' | 'lastError' | 'lastErrorAt' | 'lastSuccessAt'> | null;
  testLabel: string;
  when: NotificationsPageData['when'];
}) {
  if (!target) return null;
  return (
    <>
      {target.verifiedAt === null ? <p className={hintClass}>Not tested yet. Use {testLabel} to see that it works.</p> : null}
      {target.lastError ? (
        <Notice tone="error">
          {target.lastError}
          {target.lastErrorAt ? ` (${stamp(target.lastErrorAt, when)})` : null}
        </Notice>
      ) : null}
      {target.lastSuccessAt ? <p className={hintClass}>Last sent: {stamp(target.lastSuccessAt, when)}</p> : null}
    </>
  );
}

/** §11.4: ask Telegram which chats the bot has heard from, and pick one. Picking only fills the field. */
export function DetectChat({
  label,
  detect,
  tokenSaved,
  tokenFirst,
  nothingYet,
  radioName,
  onPick,
}: {
  label: string;
  detect: () => Promise<DetectChatIdState>;
  tokenSaved: boolean;
  tokenFirst: string;
  nothingYet: string;
  radioName: string;
  onPick: (chatId: string) => void;
}) {
  const [found, setFound] = useState<DetectChatIdState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function ask() {
    setBusy(true);
    setError(null);
    try {
      setFound(await detect());
    } catch {
      setError(DETECT_UNREACHABLE);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={buttonClass('secondary', 'md', 'min-h-11 sm:min-h-0')}
          disabled={!tokenSaved || busy}
          onClick={ask}
        >
          {busy ? 'Working…' : label}
        </button>
        {tokenSaved ? null : <span className={hintClass}>{tokenFirst}</span>}
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {found?.error ? <Notice tone="error">{found.error}</Notice> : null}
      {found?.chats?.length === 0 ? <Notice tone="info">{nothingYet}</Notice> : null}
      {found?.chats && found.chats.length > 0 ? (
        <ul className="flex flex-col">
          {found.chats.map((chat) => (
            <li key={chat.chatId}>
              <label className="flex min-h-11 flex-wrap items-center gap-2 text-sm text-ink">
                <input type="radio" name={radioName} value={chat.chatId} onChange={() => onPick(chat.chatId)} />
                <span className="font-semibold wrap-anywhere">{chat.title}</span>
                <span className="text-muted">{KIND_LABEL[chat.kind]}</span>
                <span className="text-muted">{chat.chatId}</span>
                {chat.lastMessageAt ? <span className="text-muted">last message {stamp(chat.lastMessageAt)}</span> : null}
              </label>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
