'use client';

import type { ButtonVariant } from '@/components/ui/Button';
import { setBillMarkAction, undoBillMarkAction, type MarkState } from './mark-actions';
import { ActionButton } from '@/components/ui/Said';

/** Keep it as a bill, or stop counting it as one. */
export function BillMarkButton({
  merchant,
  name,
  mark,
  variant,
  className,
}: {
  merchant: string;
  name: string;
  mark: 'recurring' | 'not_recurring';
  variant: ButtonVariant;
  className?: string;
}) {
  const words = mark === 'recurring' ? 'Keep' : 'Not a bill';
  return (
    <ActionButton<MarkState>
      action={setBillMarkAction}
      fields={{ merchant, mark }}
      undo={({ changeId }) => (changeId === undefined ? undefined : { action: undoBillMarkAction, fields: { changeId } })}
      variant={variant}
      className={className}
      ariaLabel={`${words}: ${name}`}
    >
      {words}
    </ActionButton>
  );
}
