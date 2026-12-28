'use client';

import { useActionState, useState } from 'react';
import { SubmitButton } from '@/components/SubmitButton';
import { Notice } from '@/components/ui/Notice';
import { Field, hintClass, inputClass, selectClass } from '@/components/ui/form';
import type { SMTP_PRESETS, SmtpPreset, SmtpRecord } from '@/lib/notify/config';
import { Section } from '../parts';
import {
  removeSmtpAction,
  removeTargetAction,
  saveEmailTargetAction,
  saveSmtpAction,
  testSmtpAction,
  testTargetAction,
  type NotificationsState,
} from './actions';
import {
  BACKUP_SENTENCE,
  ChannelHealth,
  NO_RELAY,
  Outcome,
  PASSWORD_PLACEHOLDER,
  stamp,
  type Action,
  type NotificationsPageData,
} from './common';
import { EmailGuide, SetupGuide } from './guides';

export function EmailTab(data: NotificationsPageData) {
  const email = data.targets.email;
  const [saveState, save] = useActionState<NotificationsState, FormData>(saveEmailTargetAction, {});
  const [testState, test] = useActionState<NotificationsState, FormData>((_prev, formData) => testTargetAction(formData), {});
  const [removeState, remove] = useActionState<NotificationsState, FormData>(
    (_prev, formData) => removeTargetAction(formData),
    {},
  );

  return (
    <>
      <Section title="My email">
        <Outcome state={saveState} />
        <ChannelHealth target={email} testLabel="Send test email" when={data.when} />
        <form action={save} className="flex flex-col gap-4">
          <Field label="Email address" htmlFor="email-destination">
            <input
              id="email-destination"
              name="destination"
              type="email"
              autoComplete="email"
              className={inputClass}
              defaultValue={email?.destination ?? ''}
            />
          </Field>
          <label className="flex min-h-11 items-center gap-2 text-sm text-ink sm:min-h-0">
            <input type="checkbox" name="enabled" defaultChecked={email?.enabled ?? true} />
            Send me messages by email
          </label>
          <div>
            <SubmitButton>Save</SubmitButton>
          </div>
        </form>

        {/* §11.3: with no mail server there is nothing to test, for anybody. */}
        {data.relayConfigured ? (
          <div className="flex flex-wrap gap-2">
            <form action={test}>
              <input type="hidden" name="channel" value="email" />
              <SubmitButton variant="secondary" disabled={!email}>
                Send test email
              </SubmitButton>
            </form>
            {email ? (
              <form action={remove}>
                <input type="hidden" name="channel" value="email" />
                <SubmitButton variant="danger">Delete</SubmitButton>
              </form>
            ) : null}
          </div>
        ) : (
          <Notice tone="info">{data.role === 'admin' ? 'Set up outbound email below before this can send.' : NO_RELAY}</Notice>
        )}
        <Outcome state={testState} />
        <Outcome state={removeState} />
      </Section>

      {/* §11.3: admins only. */}
      {data.role === 'admin' ? <OutboundEmail smtp={data.smtp} presets={data.presets} when={data.when} /> : null}
    </>
  );
}

function OutboundEmail({
  smtp,
  presets,
  when,
}: {
  smtp: SmtpRecord | null;
  presets: typeof SMTP_PRESETS;
  when: NotificationsPageData['when'];
}) {
  const [saveState, save] = useActionState<NotificationsState, FormData>(saveSmtpAction, {});
  const [testState, test] = useActionState<NotificationsState, FormData>(() => testSmtpAction(), {});
  const [removeState, remove] = useActionState<NotificationsState, FormData>(() => removeSmtpAction(), {});

  return (
    <Section title="Outbound email" description="The account this app sends everyone’s email from.">
      <Outcome state={saveState} />
      {/* Keyed, so that a Remove or a first Save starts the fields again from what is stored. */}
      <SmtpFields key={smtp ? 'set' : 'unset'} smtp={smtp} presets={presets} save={save} test={test} remove={remove} />
      <Outcome state={testState} />
      <Outcome state={removeState} />
      {smtp?.lastSuccessAt ? <p className={hintClass}>Last sent: {stamp(smtp.lastSuccessAt, when)}</p> : null}
      <p className={hintClass}>{BACKUP_SENTENCE}</p>
    </Section>
  );
}

function SmtpFields({
  smtp,
  presets,
  save,
  test,
  remove,
}: {
  smtp: SmtpRecord | null;
  presets: typeof SMTP_PRESETS;
  save: Action;
  test: Action;
  remove: Action;
}) {
  const [preset, setPreset] = useState<SmtpPreset>(smtp?.preset ?? 'brevo');
  const [host, setHost] = useState(smtp?.host ?? presets.brevo.host);
  const [port, setPort] = useState(String(smtp?.port ?? presets.brevo.port));
  const [security, setSecurity] = useState(smtp?.security ?? presets.brevo.security);

  // MUST-8.15: the choice fills the fields in; every one stays editable afterwards.
  function choosePreset(next: SmtpPreset) {
    setPreset(next);
    setHost(presets[next].host);
    setPort(String(presets[next].port));
    setSecurity(presets[next].security);
  }

  return (
    <>
      <form action={save} className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Email service" htmlFor="smtp-preset">
            <select
              id="smtp-preset"
              name="preset"
              className={selectClass}
              value={preset}
              onChange={(event) => choosePreset(event.target.value as SmtpPreset)}
            >
              <option value="brevo">Brevo</option>
              <option value="smtp2go">SMTP2GO</option>
              <option value="gmail">Gmail</option>
              <option value="custom">Custom SMTP</option>
            </select>
          </Field>
          <Field label="Encryption" htmlFor="smtp-security">
            <select
              id="smtp-security"
              name="security"
              className={selectClass}
              value={security}
              onChange={(event) => setSecurity(event.target.value as typeof security)}
            >
              <option value="starttls">STARTTLS</option>
              <option value="tls">TLS</option>
              <option value="none">None</option>
            </select>
          </Field>
        </div>
        {/* MUST-8.16 */}
        {security === 'none' ? (
          <Notice tone="warning">
            Credentials and message contents will cross the network unencrypted. Only use this for a relay on your own LAN.
          </Notice>
        ) : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Server" htmlFor="smtp-host">
            <input id="smtp-host" name="host" className={inputClass} value={host} onChange={(event) => setHost(event.target.value)} />
          </Field>
          <Field label="Port" htmlFor="smtp-port">
            <input
              id="smtp-port"
              name="port"
              inputMode="numeric"
              className={inputClass}
              value={port}
              onChange={(event) => setPort(event.target.value)}
            />
          </Field>
          <Field label="Username" htmlFor="smtp-username">
            <input
              id="smtp-username"
              name="username"
              autoComplete="off"
              className={inputClass}
              defaultValue={smtp?.username ?? ''}
            />
          </Field>
          <Field
            label="Password"
            htmlFor="smtp-password"
            hint={smtp?.passwordSet ? 'Leave blank to keep the saved password.' : undefined}
          >
            <input
              id="smtp-password"
              name="password"
              type="password"
              autoComplete="new-password"
              className={inputClass}
              placeholder={smtp?.passwordSet ? PASSWORD_PLACEHOLDER : ''}
              defaultValue=""
            />
          </Field>
          <Field label="From address" htmlFor="smtp-from">
            <input id="smtp-from" name="fromEmail" className={inputClass} defaultValue={smtp?.fromEmail ?? ''} />
          </Field>
          <Field label="From name" htmlFor="smtp-from-name">
            <input
              id="smtp-from-name"
              name="fromName"
              className={inputClass}
              defaultValue={smtp?.fromName ?? 'Budget Tracker'}
            />
          </Field>
        </div>
        <label className="flex min-h-11 items-center gap-2 text-sm text-ink sm:min-h-0">
          <input type="checkbox" name="enabled" defaultChecked={smtp?.enabled ?? true} />
          Let this app send email
        </label>
        <div>
          <SubmitButton variant="secondary">Save</SubmitButton>
        </div>
      </form>
      <div className="flex flex-wrap gap-2">
        <form action={test}>
          <SubmitButton variant="secondary">Send test email</SubmitButton>
        </form>
        {smtp ? (
          <form
            action={remove}
            onSubmit={(event) => {
              if (!window.confirm('Delete the outbound email settings? No email is sent to anyone until it is set up again.')) {
                event.preventDefault();
              }
            }}
          >
            <SubmitButton variant="danger">Delete outbound email</SubmitButton>
          </form>
        ) : null}
      </div>
      {/* MUST-11.7: only the chosen service's guide is ever shown. */}
      <SetupGuide open={smtp === null}>
        <EmailGuide preset={preset} />
      </SetupGuide>
    </>
  );
}
