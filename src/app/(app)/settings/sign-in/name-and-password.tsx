'use client';

import { useActionState } from 'react';
import { FormError } from '@/components/FormError';
import { SubmitButton } from '@/components/SubmitButton';
import { AutoSaveTextInput } from '@/components/ui/AutoSave';
import { Field, inputClass, labelClass } from '@/components/ui/form';
import { Notice } from '@/components/ui/Notice';
import { changeNameAction, changePasswordAction, type ProfileFormState } from '../actions';

const initial: ProfileFormState = {};

/** Saved when the field is left, like every other single value in the app. */
export function NameField({ name, username, editable }: { name: string; username: string; editable: boolean }) {
  return (
    <dl className="flex flex-wrap gap-x-10 gap-y-3">
      <div className="flex flex-col gap-1.5">
        <dt className={labelClass}>Name</dt>
        <dd>
          {editable ? (
            <AutoSaveTextInput
              name="name"
              defaultValue={name}
              fields={{}}
              action={changeNameAction.bind(null, initial)}
              ariaLabel="Name"
              maxLength={80}
              className={`${inputClass} min-h-11 sm:min-h-0`}
            />
          ) : (
            name
          )}
        </dd>
      </div>
      <div className="flex flex-col gap-1.5">
        <dt className={labelClass}>You sign in as</dt>
        <dd className="flex min-h-9 items-center wrap-anywhere">{username}</dd>
      </div>
    </dl>
  );
}

export function PasswordForm() {
  const [state, action] = useActionState(changePasswordAction, initial);
  return (
    <form action={action} className="flex max-w-sm flex-col gap-4">
      <FormError message={state.error} />
      {state.message ? <Notice tone="success">{state.message}</Notice> : null}
      <Field label="Current password">
        <input name="currentPassword" type="password" autoComplete="current-password" required className={inputClass} />
      </Field>
      <Field label="New password" hint="At least 10 characters. Your other devices are signed out.">
        <input name="newPassword" type="password" autoComplete="new-password" required className={inputClass} />
      </Field>
      <SubmitButton className="w-fit">Change password</SubmitButton>
    </form>
  );
}
