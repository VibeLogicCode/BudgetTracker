'use client';

import { useActionState, useState } from 'react';
import { FormError } from '@/components/FormError';
import { SubmitButton } from '@/components/SubmitButton';
import { buttonClass } from '@/components/ui/Button';
import { Field, inputClass } from '@/components/ui/form';
import { Notice } from '@/components/ui/Notice';
import {
  beginTotpEnrollmentAction,
  confirmTotpEnrollmentAction,
  disableTotpAction,
  type ProfileFormState,
} from '../actions';

const initial: ProfileFormState = {};

export function TwoStep({ enabled, codesLeft }: { enabled: boolean; codesLeft: number }) {
  const [confirmed, confirmAction] = useActionState(confirmTotpEnrollmentAction, initial);
  const [turnedOff, turnOffAction] = useActionState(disableTotpAction, initial);
  const [setup, setSetup] = useState<ProfileFormState>(initial);

  if (enabled) {
    return (
      <div className="flex max-w-sm flex-col gap-4">
        <p className="text-sm text-muted">
          On. {codesLeft} recovery {codesLeft === 1 ? 'code' : 'codes'} left.
        </p>
        {/* `enabled` turns true the moment setup succeeds, so the one-time codes have to be shown
            on this side of the switch or nobody would ever see them. */}
        {confirmed.recoveryCodes ? (
          <Notice tone="warning" title="Save these recovery codes now. They are not shown again.">
            <ul className="mt-1 font-mono text-xs">
              {confirmed.recoveryCodes.map((code) => (
                <li key={code}>{code}</li>
              ))}
            </ul>
          </Notice>
        ) : null}
        <form action={turnOffAction} className="flex flex-col gap-3">
          <FormError message={turnedOff.error} />
          <Field label="Current password">
            <input name="currentPassword" type="password" autoComplete="current-password" required className={inputClass} />
          </Field>
          <Field label="Current code" hint="From your authenticator app. Lost it? Ask an admin to reset it under People.">
            <input
              name="currentCode"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123456"
              required
              className={inputClass}
            />
          </Field>
          <SubmitButton className="w-fit" variant="danger">
            Turn off
          </SubmitButton>
        </form>
      </div>
    );
  }

  if (setup.enrollment) {
    return (
      <form action={confirmAction} className="flex max-w-sm flex-col gap-3">
        <p className="text-sm text-muted">Scan this with your authenticator app, then type the code it shows.</p>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={setup.enrollment.qrDataUri}
          alt="Code to scan with your authenticator app"
          width={240}
          height={240}
          className="rounded-md bg-white p-2"
        />
        <p className="text-sm text-muted">
          No camera? Type this in instead: <code className="font-mono text-xs break-all">{setup.enrollment.secret}</code>
        </p>
        {/* The server keeps the secret itself and trusts only the code that comes back. */}
        <FormError message={confirmed.error} />
        <Field label="6-digit code">
          <input
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="123456"
            required
            className={inputClass}
          />
        </Field>
        <SubmitButton className="w-fit" variant="secondary">
          Turn on
        </SubmitButton>
      </form>
    );
  }

  return (
    <div className="flex flex-col items-start gap-3">
      <p className="text-sm text-muted">Off. When it is on, signing in also asks for a code from your phone.</p>
      {turnedOff.message ? <Notice tone="success">{turnedOff.message}</Notice> : null}
      <FormError message={setup.error} />
      <button
        type="button"
        onClick={async () => setSetup(await beginTotpEnrollmentAction())}
        className={buttonClass('secondary', 'md', 'min-h-11 sm:min-h-0')}
      >
        Set up
      </button>
    </div>
  );
}
