'use client';

import { Fragment, useId } from 'react';
import Link from 'next/link';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { NOTIFICATION_GROUPS, type Channel, type NotificationEventDef } from '@/lib/notify/events';
import { PLACES } from '@/lib/places';
import { Section } from '../parts';
import { savePreferencesAction } from './actions';
import { CHANNEL_LABEL, CHANNELS, HOUSEHOLD_INSTEAD_OF_SENTENCE, type NotificationsPageData } from './common';
import { SavingForm } from './saving-form';
import { tabHref, type NotificationTab } from './tabs';

const PRIVACY_SENTENCE =
  'Messages contain amounts, category names and store names, and are delivered by Telegram or by your email provider.'; // MUST-11.4
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function nameList(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** Why a column cannot be ticked, once and in view: a phone never shows a tooltip on a dead box. */
export function MissingChannels({
  id,
  missing,
  setUpIn,
}: {
  id: string;
  missing: readonly Channel[];
  setUpIn: (channel: Channel) => NotificationTab;
}) {
  if (missing.length === 0) return null;
  return (
    <p id={id} className="text-sm text-muted">
      Not set up yet:{' '}
      {missing.map((channel, index) => (
        <Fragment key={channel}>
          {index > 0 ? ', ' : null}
          <Link href={tabHref(setUpIn(channel))} className="font-medium text-accent-text hover:underline">
            {CHANNEL_LABEL[channel]}
          </Link>
        </Fragment>
      ))}
      . Its boxes can be ticked once it is.
    </p>
  );
}

/** A phone has one line for a description, so what comes after its first sentence waits for more room. */
function Blurb({ text }: { text: string }) {
  const end = text.indexOf('. ') + 1;
  return (
    <span className="block font-normal text-muted max-sm:text-xs">
      {end === 0 ? text : text.slice(0, end)}
      {end === 0 ? null : <span className="max-sm:hidden">{text.slice(end)}</span>}
    </span>
  );
}

/**
 * One line per event, one box per channel. Built from the registry: no event is named here.
 * On a phone a row is its title and description, with the named boxes side by side under them.
 */
export function EventTable({
  events,
  boxName,
  boxLabel,
  checked,
  enabled,
  whyNot,
}: {
  events: readonly NotificationEventDef[];
  boxName: (eventId: string, channel: Channel) => string;
  boxLabel: (event: NotificationEventDef, channel: Channel) => string;
  checked: (event: NotificationEventDef, channel: Channel) => boolean;
  enabled: (channel: Channel) => boolean;
  /** The id of the line that says why a box is off. */
  whyNot: string;
}) {
  return (
    <table className="data-table max-sm:block">
      <thead className="max-sm:hidden">
        <tr>
          <th scope="col" className="text-left">Event</th>
          {CHANNELS.map((channel) => (
            <th key={channel} scope="col">{CHANNEL_LABEL[channel]}</th>
          ))}
        </tr>
      </thead>
      <tbody className="max-sm:block">
        {NOTIFICATION_GROUPS.map((group) => {
          const inGroup = events.filter((event) => event.group === group.id);
          if (inGroup.length === 0) return null;
          return (
            <Fragment key={group.id}>
              <tr className="max-sm:block">
                <th scope="rowgroup" colSpan={3} className="bg-surface-2 px-4 py-2 text-left max-sm:block max-sm:px-3">
                  <span className="font-semibold text-ink">{group.title}</span>
                </th>
              </tr>
              {inGroup.map((event) => (
                <tr key={event.id} className="max-sm:grid max-sm:grid-cols-[auto_1fr] max-sm:border-b max-sm:border-line max-sm:px-3 max-sm:pt-2.5">
                  <td className="text-left max-sm:col-span-2 max-sm:border-0 max-sm:p-0">
                    <span className="font-semibold text-ink">{event.label}</span>
                    <Blurb text={event.blurb} />
                  </td>
                  {CHANNELS.map((channel) => (
                    <td key={channel} className="text-center max-sm:border-0 max-sm:p-0 max-sm:text-left">
                      <label className="inline-flex min-h-11 min-w-11 items-center justify-center gap-2 max-sm:pr-6">
                        <input
                          type="checkbox"
                          name={boxName(event.id, channel)}
                          defaultChecked={checked(event, channel)}
                          disabled={!enabled(channel)}
                          aria-label={boxLabel(event, channel)}
                          aria-describedby={enabled(channel) ? undefined : whyNot}
                        />
                        <span aria-hidden className="text-sm text-muted sm:hidden">{CHANNEL_LABEL[channel]}</span>
                      </label>
                    </td>
                  ))}
                </tr>
              ))}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

function NumberField({ name, label, hint, value, min, max }: {
  name: string;
  label: string;
  hint: string;
  value: number;
  min: number;
  max: number;
}) {
  return (
    <Field label={label} htmlFor={name} hint={hint}>
      <input
        id={name}
        name={name}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        className={inputClass}
        defaultValue={String(value)}
      />
    </Field>
  );
}

function HourField({ name, label, value }: { name: string; label: string; value: number }) {
  return (
    <Field label={label} htmlFor={name}>
      <select id={name} name={name} className={selectClass} defaultValue={String(value)}>
        {Array.from({ length: 24 }, (_, hour) => (
          <option key={hour} value={String(hour)}>{`${String(hour).padStart(2, '0')}:00`}</option>
        ))}
      </select>
    </Field>
  );
}

/** A member is told what an admin sends to the family channel in place of their own copy. */
function SentToFamily({ household }: { household: NotificationsPageData['household'] }) {
  const lines = CHANNELS.map((channel) => ({
    channel,
    labels: household.eligibleEvents
      .filter((event) => household.prefs[event.id]?.[channel] ?? false)
      .map((event) => event.label),
  })).filter((line) => line.labels.length > 0);
  if (lines.length === 0) return null;
  return (
    <Section title="Family channel" description={HOUSEHOLD_INSTEAD_OF_SENTENCE}>
      {lines.map((line) => (
        <p key={line.channel} className="text-sm text-ink">
          {line.channel === 'telegram' ? 'In the family chat' : 'At the family address'}, not to you: {nameList(line.labels)}.
        </p>
      ))}
    </Section>
  );
}

export function EventsTab(data: NotificationsPageData) {
  const whyNot = useId();
  const { settings } = data;
  const isOn = (channel: Channel) => data.targets[channel]?.enabled ?? false;
  const toFamily = data.role === 'member' ? <SentToFamily household={data.household} /> : null;
  // Until something can be sent there is nothing to choose: the page itself says so and offers both ways.
  if (!CHANNELS.some(isOn)) return toFamily;

  return (
    <>
      <SavingForm label={PLACES.notifications.label} action={savePreferencesAction}>
        <Section title="Tell me when">
          <MissingChannels id={whyNot} missing={CHANNELS.filter((channel) => !isOn(channel))} setUpIn={(channel) => channel} />
          <EventTable
            events={data.events}
            boxName={(eventId, channel) => `pref:${eventId}:${channel}`}
            boxLabel={(event, channel) => `${event.label} on ${channel}`}
            checked={(event, channel) => data.prefs[`${event.id}:${channel}`] ?? event.defaultEnabled}
            enabled={isOn}
            whyNot={whyNot}
          />
          <p className="text-sm text-muted">{PRIVACY_SENTENCE}</p>
        </Section>

        <Section title="How often and how early">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Spending summary"
              htmlFor="summaryFrequency"
              hint="Sent only when transactions have arrived since the last one."
            >
              <select
                id="summaryFrequency"
                name="summaryFrequency"
                className={selectClass}
                defaultValue={settings.summaryFrequency}
              >
                <option value="daily">At most once a day</option>
                <option value="weekly">At most once a week</option>
                <option value="manual">Only when I press Send me a summary now</option>
              </select>
            </Field>
            <Field label="Weekly summary day" htmlFor="digestWeekday">
              <select id="digestWeekday" name="digestWeekday" className={selectClass} defaultValue={String(settings.digestWeekday)}>
                {WEEKDAYS.map((day, index) => (
                  <option key={day} value={String(index)}>
                    {day}
                  </option>
                ))}
              </select>
            </Field>
            <HourField name="digestHour" label="Weekly summary hour" value={settings.digestHour} />
            <HourField name="dailyHour" label="Daily message hour" value={settings.dailyHour} />
            <NumberField
              name="comingDueDays"
              label="Days before a due date"
              hint="Usually 14."
              value={settings.comingDueDays}
              min={1}
              max={365}
            />
            <NumberField
              name="budgetThresholdPct"
              label="Budget getting close, at %"
              hint="Usually 80. Going over is its own message."
              value={settings.budgetThresholdPct}
              min={1}
              max={99}
            />
            <NumberField
              name="staleImportWeeks"
              label="Weeks with nothing added"
              hint={`Usually 3. An account can have its own under ${PLACES.accounts.label}.`}
              value={settings.staleImportWeeks}
              min={1}
              max={52}
            />
          </div>
        </Section>
      </SavingForm>
      {toFamily}
    </>
  );
}
