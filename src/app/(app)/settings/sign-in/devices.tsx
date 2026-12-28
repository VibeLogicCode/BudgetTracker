'use client';

import { useActionState } from 'react';
import { FormError } from '@/components/FormError';
import { SubmitButton } from '@/components/SubmitButton';
import { Pill } from '@/components/ui/Pill';
import { signOutSessionAction, type ProfileFormState } from '../actions';
import { Row, Rows, RowText } from '../parts';

/** `id` is the stored hash of the session, never the token that signs anybody in. */
export interface DeviceView {
  id: string;
  name: string;
  detail: string;
  isCurrent: boolean;
}

const initial: ProfileFormState = {};

export function Devices({ devices }: { devices: DeviceView[] }) {
  const [state, action] = useActionState(signOutSessionAction, initial);
  return (
    <>
      <FormError message={state.error} />
      <Rows>
        {devices.map((device) => (
          <Row key={device.id}>
            <RowText
              title={
                <>
                  {device.name}
                  {device.isCurrent ? <Pill className="ml-2">This device</Pill> : null}
                </>
              }
              detail={device.detail}
            />
            <form action={action}>
              <input type="hidden" name="sessionId" value={device.id} />
              <SubmitButton
                variant="secondary"
                size="sm"
                className="min-h-11 sm:min-h-0"
                ariaLabel={device.isCurrent ? 'Sign out this device' : `Sign out ${device.name}`}
              >
                Sign out
              </SubmitButton>
            </form>
          </Row>
        ))}
      </Rows>
      <p role="status" className="sr-only">
        {state.message}
      </p>
    </>
  );
}
