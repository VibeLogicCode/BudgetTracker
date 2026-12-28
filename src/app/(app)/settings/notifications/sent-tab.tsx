'use client';

import { EmptyState } from '@/components/ui/EmptyState';
import { TableWrap } from '@/components/ui/Table';
import { buttonClass } from '@/components/ui/Button';
import { AlertIcon, ClockIcon, ConfirmIcon, type IconComponent } from '@/components/ui/icons';
import { BellIcon } from '@/components/icons';
import { eventDef } from '@/lib/notify/events';
import type { DeliveryRow } from '@/lib/notify/outbox';
import { Section } from '../parts';
import { CHANNEL_LABEL, stamp, type NotificationsPageData } from './common';
import { tabHref } from './tabs';

const STATUS: Record<DeliveryRow['status'], { label: string; className: string; Icon: IconComponent }> = {
  sent: { label: 'Sent', className: 'badge--green', Icon: ConfirmIcon },
  failed: { label: 'Failed', className: 'badge--red', Icon: AlertIcon },
  pending: { label: 'Pending', className: 'badge--amber', Icon: ClockIcon },
};

function Status({ status }: { status: DeliveryRow['status'] }) {
  const { label, className, Icon } = STATUS[status];
  return (
    <span className={`badge ${className}`}>
      <Icon aria-hidden="true" className="mr-1 inline size-3" />
      {label}
    </span>
  );
}

/** §11.6: read only. There is no retry button, because failed messages are retried without one. */
export function SentTab(data: NotificationsPageData) {
  return (
    <Section title="Recent messages" description="The last twenty this app tried to send.">
      {data.deliveries.length === 0 ? (
        <EmptyState
          icon={BellIcon}
          title="Nothing sent yet."
          action={
            <a href={tabHref('email')} className={buttonClass('primary', 'sm')}>
              Set up email
            </a>
          }
        >
          Messages appear here once email or Telegram is set up.
        </EmptyState>
      ) : (
        <TableWrap responsive bare>
          <thead>
            <tr>
              <th scope="col" className="text-left">When</th>
              {data.role === 'admin' ? <th scope="col" className="text-left">Who</th> : null}
              <th scope="col" className="text-left">Event</th>
              <th scope="col" className="text-left">Channel</th>
              <th scope="col" className="text-left">Status</th>
            </tr>
          </thead>
          <tbody>
            {data.deliveries.map((row) => (
              <tr key={row.id}>
                <td data-label="When">{stamp(row.sentAt ?? row.createdAt, data.when)}</td>
                {data.role === 'admin' ? <td data-label="Who">{row.userName}</td> : null}
                <td className="cell-stack-headline" data-label="Event">
                  {eventDef(row.eventId)?.label ?? row.eventId}
                </td>
                <td data-label="Channel">{CHANNEL_LABEL[row.channel]}</td>
                <td data-label="Status">
                  <Status status={row.status} />
                  {row.lastError ? <span className="block wrap-anywhere text-muted">{row.lastError}</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </TableWrap>
      )}
    </Section>
  );
}
