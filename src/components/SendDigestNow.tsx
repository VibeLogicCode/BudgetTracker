'use client';

import { useActionState, useEffect, useState } from 'react';
import { FormError } from '@/components/FormError';
import { SubmitButton } from '@/components/SubmitButton';
import { RowDialog } from '@/components/ui/RowDialog';
// A RELATIVE import, deliberately -- see DismissImportForm.tsx's own comment on the identical
// line for why the client-bundle guard needs it that way for a 'use server' module.
import { sendDigestNowAction, type SendDigestState } from '../app/(app)/dashboard/actions';
import { buttonClass } from '@/components/ui/Button';

const initial: SendDigestState = {};

/**
 * The weekly summary, sent now. A dialog and not one press, because "to me" and "to everyone" are
 * different acts and the second puts a message in front of other people. The household choice is left
 * out for a person who may not make it; the action refuses it as well.
 */
export function SendDigestNow({ canNotifyHousehold }: { canNotifyHousehold: boolean }) {
  const [open, setOpen] = useState(false);
  const [state, dispatch] = useActionState(sendDigestNowAction, initial);

  // Closes when it was sent. A refusal keeps the dialog open, with the reason in it.
  useEffect(() => {
    if (state.sent !== undefined) setOpen(false);
  }, [state.sent]);

  return (
    <span className="inline-flex flex-col items-start gap-1 sm:items-end">
      <button
        type="button"
        className={buttonClass('secondary', 'sm', 'min-h-11 sm:min-h-0')}
        onClick={() => setOpen(true)}
      >
        Send me a summary now
      </button>
      {state.sent !== undefined ? (
        <span role="status" className="text-xs text-muted">
          {state.sent === 'household' ? 'Summary sent to you and the household channel.' : 'Summary sent to you.'}
        </span>
      ) : null}
      {!open && state.error !== undefined ? <span className="text-xs text-danger">{state.error}</span> : null}
      {open ? (
        <RowDialog
          dialogId="send-digest-dialog"
          title="Send a spending summary now"
          description="Sent by email or Telegram, whichever you have set up."
          onClose={() => setOpen(false)}
        >
          <div className="flex flex-col gap-3">
            <p className="text-sm text-ink">
              It covers the last seven days, ending yesterday — spending by category, top merchants,
              budget progress, and anything waiting to be reviewed.
            </p>
            <div className="flex flex-wrap gap-2">
              <form action={dispatch}>
                <input type="hidden" name="scope" value="self" />
                <SubmitButton size="sm">Just me</SubmitButton>
              </form>
              {canNotifyHousehold ? (
                <form action={dispatch}>
                  <input type="hidden" name="scope" value="household" />
                  <SubmitButton variant="secondary" size="sm">
                    Everyone in the household
                  </SubmitButton>
                </form>
              ) : null}
              <button type="button" className={buttonClass('ghost', 'sm')} onClick={() => setOpen(false)}>
                Cancel
              </button>
            </div>
            {canNotifyHousehold ? (
              <p className="text-xs text-muted">
                The household copy goes to the family channel, if an admin has set one up.
              </p>
            ) : null}
            <FormError message={state.error} />
          </div>
        </RowDialog>
      ) : null}
    </span>
  );
}
