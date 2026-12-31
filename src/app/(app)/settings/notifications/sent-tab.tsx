'use client';

import { EmptyState } from '@/components/ui/EmptyState';
import { buttonClass } from '@/components/ui/Button';
import { AlertIcon, ClockIcon, ConfirmIcon, type IconComponent } from '@/components/ui/icons';
import { BellIcon } from '@/components/icons';
import { eventDef } from '@/lib/notify/events';
import type { DeliveryRow } from '@/lib/notify/outbox';
import { Row, Rows, RowText, Section } from '../parts';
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
        <Rows label="Recent messages">
          {data.deliveries.map((row) => (
            <Row key={row.id}>
              <RowText
                title={eventDef(row.eventId)?.label ?? row.eventId}
                detail={
                  <>
                    {[data.role === 'admin' ? row.userName : null, CHANNEL_LABEL[row.channel], stamp(row.sentAt ?? row.createdAt, data.when)]
                      .filter((part) => part !== null)
                      .join(', ')}
                    {row.lastError ? <span className="block">{row.lastError}</span> : null}
                  </>
                }
              />
              <Status status={row.status} />
            </Row>
          ))}
        </Rows>
      )}
    </Section>
  );
}
