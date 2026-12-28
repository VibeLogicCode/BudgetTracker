'use client';

import { useActionState, useState } from 'react';
import { SubmitButton } from '@/components/SubmitButton';
import { Field, hintClass, inputClass } from '@/components/ui/form';
import type { TargetRecord } from '@/lib/notify/config';
import { Section } from '../parts';
import {
  detectTelegramChatIdAction,
  removeTargetAction,
  saveTelegramTargetAction,
  testTargetAction,
  type NotificationsState,
} from './actions';
import {
  BACKUP_SENTENCE,
  ChannelHealth,
  DetectChat,
  Outcome,
  PASSWORD_PLACEHOLDER,
  type Action,
  type NotificationsPageData,
} from './common';
import { SetupGuide, TelegramGuide } from './guides';

export function TelegramTab(data: NotificationsPageData) {
  const telegram = data.targets.telegram;
  const [saveState, save] = useActionState<NotificationsState, FormData>(saveTelegramTargetAction, {});
  const [testState, test] = useActionState<NotificationsState, FormData>((_prev, formData) => testTargetAction(formData), {});
  const [removeState, remove] = useActionState<NotificationsState, FormData>(
    (_prev, formData) => removeTargetAction(formData),
    {},
  );

  return (
    <Section id="telegram-channel" title="My Telegram" description="Your own bot, writing to your own chat.">
      <Outcome state={saveState} />
      <ChannelHealth target={telegram} testLabel="Send test message" when={data.when} />
      {/* Keyed, so that a Remove or a first Save starts the fields again from what is stored. */}
      <TelegramFields key={telegram ? 'set' : 'unset'} telegram={telegram} save={save} test={test} remove={remove} />
      <Outcome state={testState} />
      <Outcome state={removeState} />
      <p className={hintClass}>{BACKUP_SENTENCE}</p>
      {/* MUST-11.7: open until a token is saved. */}
      <SetupGuide open={!telegram?.secretSet}>
        <TelegramGuide />
      </SetupGuide>
    </Section>
  );
}

function TelegramFields({
  telegram,
  save,
  test,
  remove,
}: {
  telegram: TargetRecord | null;
  save: Action;
  test: Action;
  remove: Action;
}) {
  const [chatId, setChatId] = useState(telegram?.destination ?? '');
  const noChat = chatId.trim().length === 0;

  return (
    <>
      <form action={save} className="flex flex-col gap-4">
        <Field
          label="Bot token"
          htmlFor="telegram-token"
          hint={telegram?.secretSet ? 'Leave blank to keep the saved token.' : undefined}
        >
          <input
            id="telegram-token"
            name="botToken"
            type="password"
            autoComplete="off"
            className={inputClass}
            placeholder={telegram?.secretSet ? PASSWORD_PLACEHOLDER : ''}
            defaultValue=""
          />
        </Field>
        <Field
          label="Chat ID"
          htmlFor="telegram-chat"
          hint={
            telegram?.destination
              ? undefined
              : 'Fill this in after saving the token above — use Detect chat ID, or type it in yourself.'
          }
        >
          <input
            id="telegram-chat"
            name="destination"
            inputMode="numeric"
            className={inputClass}
            value={chatId}
            onChange={(event) => setChatId(event.target.value)}
          />
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex min-h-11 items-center gap-2 text-sm text-ink sm:min-h-0">
            {/* Starts from what is saved, and is off without a chat ID: a disabled box is not sent, so
                the server never turns on a channel that has nowhere to send to. */}
            <input type="checkbox" name="enabled" defaultChecked={telegram?.enabled ?? false} disabled={noChat} />
            Send me messages on Telegram
          </label>
          {noChat ? <span className={hintClass}>Enter a chat ID first.</span> : null}
        </div>
        <div>
          <SubmitButton>Save</SubmitButton>
        </div>
      </form>

      <DetectChat
        label="Detect chat ID"
        detect={detectTelegramChatIdAction}
        tokenSaved={telegram?.secretSet ?? false}
        tokenFirst="Save your bot token first"
        nothingYet="No messages yet. Open Telegram, find your bot, send it any message, then press this again."
        radioName="detected-chat"
        onPick={setChatId}
      />

      <div className="flex flex-wrap gap-2">
        <form action={test}>
          <input type="hidden" name="channel" value="telegram" />
          {/* On what is saved, not what is typed: a token alone has nowhere to send to. */}
          <SubmitButton variant="secondary" disabled={!telegram?.destination}>
            Send test message
          </SubmitButton>
        </form>
        {telegram ? (
          <form action={remove}>
            <input type="hidden" name="channel" value="telegram" />
            <SubmitButton variant="danger">Remove</SubmitButton>
          </form>
        ) : null}
      </div>
    </>
  );
}
