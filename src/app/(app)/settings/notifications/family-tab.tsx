'use client';

import { useActionState, useId, useState } from 'react';
import Link from 'next/link';
import { SubmitButton } from '@/components/SubmitButton';
import { Button, buttonClass } from '@/components/ui/Button';
import { Notice } from '@/components/ui/Notice';
import { RowDialog } from '@/components/ui/RowDialog';
import { Field, hintClass, inputClass } from '@/components/ui/form';
import type { Channel } from '@/lib/notify/events';
import type { NotificationTargetRow } from '@/lib/notify/household';
import { Section } from '../parts';
import {
  detectHouseholdTelegramChatIdAction,
  removeHouseholdTargetAction,
  saveHouseholdEmailTargetAction,
  saveHouseholdPreferencesAction,
  saveHouseholdTelegramTargetAction,
  testHouseholdTargetAction,
  type NotificationsState,
} from './actions';
import {
  BACKUP_SENTENCE,
  ChannelHealth,
  CHANNELS,
  DetectChat,
  HOUSEHOLD_INSTEAD_OF_SENTENCE,
  Outcome,
  PASSWORD_PLACEHOLDER,
  type Action,
  type NotificationsPageData,
} from './common';
import { EventTable, MissingChannels } from './events-tab';
import { SavingForm } from './saving-form';
import { TAB_LABEL, tabHref } from './tabs';

/**
 * One chat and one address the whole household reads. Admins only. There is no on and off box: once a
 * channel exists, the boxes under "Send here instead" decide whether anything goes to it.
 */
export function FamilyTab(data: NotificationsPageData) {
  const whyNot = useId();
  const [removing, setRemoving] = useState<Channel | null>(null);
  const [removeState, remove] = useActionState<NotificationsState, FormData>(
    (_prev, formData) => removeHouseholdTargetAction(formData),
    {},
  );
  const telegram = data.household.targets?.telegram ?? null;
  const email = data.household.targets?.email ?? null;
  const isSet = (channel: Channel) => data.household.targets?.[channel] != null;
  const anySet = CHANNELS.some(isSet);

  return (
    <>
      <Outcome state={removeState} />
      <Section title="Family Telegram" description="One chat for the whole family.">
        <FamilyTelegram
          key={telegram ? 'set' : 'unset'}
          telegram={telegram}
          suggestedDestination={data.targets.telegram?.destination || undefined}
          when={data.when}
          onRemove={() => setRemoving('telegram')}
        />
        <p className={hintClass}>{BACKUP_SENTENCE}</p>
      </Section>
      <Section title="Family email" description="One address for the whole family.">
        <FamilyEmail
          key={email ? 'set' : 'unset'}
          email={email}
          relayConfigured={data.relayConfigured}
          when={data.when}
          onRemove={() => setRemoving('email')}
        />
      </Section>

      {data.household.eligibleEvents.length > 0 ? (
        <Section title="Send here instead" description={HOUSEHOLD_INSTEAD_OF_SENTENCE}>
          {anySet ? (
            <SavingForm label="Send here instead" action={saveHouseholdPreferencesAction}>
              <div className="flex flex-col gap-3">
                <MissingChannels id={whyNot} missing={CHANNELS.filter((channel) => !isSet(channel))} setUpIn={() => 'family'} />
                <EventTable
                  events={data.household.eligibleEvents}
                  boxName={(eventId, channel) => `household-pref:${eventId}:${channel}`}
                  boxLabel={(event, channel) => `${event.label} to the family channel on ${channel}`}
                  checked={(event, channel) => data.household.prefs[event.id]?.[channel] ?? false}
                  enabled={isSet}
                  whyNot={whyNot}
                />
              </div>
            </SavingForm>
          ) : (
            <p className="text-sm text-muted">Set up the family chat or address above first.</p>
          )}
        </Section>
      ) : null}

      {removing ? (
        <RemoveDialog channel={removing} household={data.household} remove={remove} onClose={() => setRemoving(null)} />
      ) : null}
    </>
  );
}

/** Says what stops arriving there before it does: this is everybody's channel, not one person's. */
function RemoveDialog({
  channel,
  household,
  remove,
  onClose,
}: {
  channel: Channel;
  household: NotificationsPageData['household'];
  remove: Action;
  onClose: () => void;
}) {
  const routed = household.eligibleEvents.filter((event) => household.prefs[event.id]?.[channel] ?? false);
  const one = routed.length === 1;
  return (
    <RowDialog
      dialogId="remove-household-channel-dialog"
      title={`Delete the family ${channel === 'telegram' ? 'Telegram' : 'email'} channel?`}
      onClose={onClose}
    >
      <p className="text-sm text-ink">
        {routed.length > 0
          ? `${routed.map((event) => event.label).join(', ')} ${one ? 'is' : 'are'} sent here. Once this is deleted, ${
              one ? 'it goes' : 'they go'
            } back to each person.`
          : 'Nothing is sent to it now, so deleting it changes nothing anyone receives.'}
      </p>
      <div className="flex gap-2">
        <form action={remove} onSubmit={onClose}>
          <input type="hidden" name="channel" value={channel} />
          <SubmitButton variant="danger">Delete</SubmitButton>
        </form>
        <button type="button" className={buttonClass('secondary')} onClick={onClose}>
          Cancel
        </button>
      </div>
    </RowDialog>
  );
}

function FamilyTelegram({
  telegram,
  suggestedDestination,
  when,
  onRemove,
}: {
  telegram: NotificationTargetRow | null;
  /** The admin's own chat, offered for a new channel: a bot in a shared chat is usually that one. */
  suggestedDestination?: string;
  when: NotificationsPageData['when'];
  onRemove: () => void;
}) {
  const [saveState, save] = useActionState<NotificationsState, FormData>(saveHouseholdTelegramTargetAction, {});
  const [testState, test] = useActionState<NotificationsState, FormData>(
    (_prev, formData) => testHouseholdTargetAction(formData),
    {},
  );
  const [chatId, setChatId] = useState(telegram?.destination ?? suggestedDestination ?? '');

  return (
    <>
      <Outcome state={saveState} />
      <ChannelHealth target={telegram} testLabel="Send family test message" when={when} />
      <form action={save} className="flex flex-col gap-4">
        <Field
          label="Family bot token"
          htmlFor="household-telegram-token"
          hint={telegram?.secretSet ? 'Leave blank to keep the saved token.' : undefined}
        >
          <input
            id="household-telegram-token"
            name="botToken"
            type="password"
            autoComplete="off"
            className={inputClass}
            placeholder={telegram?.secretSet ? PASSWORD_PLACEHOLDER : ''}
            defaultValue=""
          />
        </Field>
        <Field
          label="Family chat ID"
          htmlFor="household-telegram-chat"
          hint={
            telegram
              ? undefined
              : suggestedDestination
                ? 'This is your own chat. Change it if the family uses another one.'
                : 'The token and the chat ID are saved together here. To find the number, set up your own Telegram with the same bot first: it is filled in here for you.'
          }
        >
          <input
            id="household-telegram-chat"
            name="destination"
            inputMode="numeric"
            className={inputClass}
            value={chatId}
            onChange={(event) => setChatId(event.target.value)}
          />
        </Field>
        <div>
          <SubmitButton variant="secondary">Save</SubmitButton>
        </div>
      </form>

      <DetectChat
        label="Detect family chat ID"
        detect={detectHouseholdTelegramChatIdAction}
        tokenSaved={telegram?.secretSet ?? false}
        tokenFirst="Save the family bot token first"
        nothingYet="No messages yet. Add the bot to the family chat, send it any message, then press this again."
        radioName="household-detected-chat"
        onPick={setChatId}
      />

      <div className="flex flex-wrap gap-2">
        <form action={test}>
          <input type="hidden" name="channel" value="telegram" />
          <SubmitButton variant="secondary" disabled={!telegram?.destination}>
            Send family test message
          </SubmitButton>
        </form>
        {telegram ? (
          <Button variant="danger" onClick={onRemove}>
            Delete
          </Button>
        ) : null}
      </div>
      <Outcome state={testState} />
    </>
  );
}

function FamilyEmail({
  email,
  relayConfigured,
  when,
  onRemove,
}: {
  email: NotificationTargetRow | null;
  relayConfigured: boolean;
  when: NotificationsPageData['when'];
  onRemove: () => void;
}) {
  const [saveState, save] = useActionState<NotificationsState, FormData>(saveHouseholdEmailTargetAction, {});
  const [testState, test] = useActionState<NotificationsState, FormData>(
    (_prev, formData) => testHouseholdTargetAction(formData),
    {},
  );

  return (
    <>
      <Outcome state={saveState} />
      <ChannelHealth target={email} testLabel="Send family test email" when={when} />
      <form action={save} className="flex flex-col gap-4">
        <Field label="Family email address" htmlFor="household-email-destination">
          <input
            id="household-email-destination"
            name="destination"
            type="email"
            className={inputClass}
            defaultValue={email?.destination ?? ''}
          />
        </Field>
        <div>
          <SubmitButton variant="secondary">Save</SubmitButton>
        </div>
      </form>

      {relayConfigured ? (
        <div className="flex flex-wrap gap-2">
          <form action={test}>
            <input type="hidden" name="channel" value="email" />
            <SubmitButton variant="secondary" disabled={!email}>
              Send family test email
            </SubmitButton>
          </form>
          {email ? (
            <Button variant="danger" onClick={onRemove}>
              Delete
            </Button>
          ) : null}
        </div>
      ) : (
        <Notice tone="info">
          <p>
            Set up outbound email under{' '}
            <Link href={tabHref('email')} className="font-semibold underline">
              {TAB_LABEL.email}
            </Link>{' '}
            before this can send.
          </p>
        </Notice>
      )}
      <Outcome state={testState} />
    </>
  );
}
