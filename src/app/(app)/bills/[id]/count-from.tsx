'use client';

import { ActionButton } from '@/components/ui/Said';
import { dayLabel } from '@/lib/dates';
import { countInterestFromAction } from '../loan-actions';

/** Says that a loan's first days are not charged for, with one press that counts them. */
export function CountFrom({ itemId, counted, start, today }: { itemId: number; counted: string; start: string; today: string }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-md text-muted">
      <p>Interest is only counted from {dayLabel(counted, today)}.</p>
      <ActionButton
        action={countInterestFromAction}
        fields={{ itemId, day: start }}
        undo={({ from }) => (from === undefined ? undefined : { action: countInterestFromAction, fields: { itemId, day: from } })}
      >
        Count it from {dayLabel(start, today)}
      </ActionButton>
    </div>
  );
}
