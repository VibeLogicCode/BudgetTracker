'use client';

import { useActionState, useState, type ReactNode } from 'react';
import { FormError } from '@/components/FormError';
import { SubmitButton } from '@/components/SubmitButton';
import { ActionMenu } from '@/components/ui/ActionMenu';
import { AutoSaveCheckbox, AutoSaveSelect, AutoSaveTextInput } from '@/components/ui/AutoSave';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureSummary } from '@/components/ui/Disclosure';
import { Field, hintClass, inputClass, selectClass } from '@/components/ui/form';
import { Notice } from '@/components/ui/Notice';
import { RowDialog } from '@/components/ui/RowDialog';
import type { UserRecord } from '@/lib/auth/users';
import { PLACES } from '@/lib/places';
import { Row, Rows, RowText, SettingsFrame } from '../parts';
import { FormDialog, useRowActions, type FormAction } from '../row-actions';
import {
  createPersonAction,
  createUserAction,
  renamePersonAction,
  resetMfaAction,
  resetPasswordAction,
  setActiveAction,
  setCanSignInAction,
  setVisibilityAction,
} from './actions';

function detailOf(person: UserRecord): string {
  if (!person.isActive) return 'Deactivated';
  if (!person.canSignIn) return 'Does not sign in';
  return [
    person.role === 'admin' ? 'Admin' : 'Member',
    person.visibility === 'self' ? 'Sees only their own transactions' : 'Sees everything',
    person.totpEnabled ? 'Two-step sign-in on' : null,
  ]
    .filter((part) => part !== null)
    .join(' · ');
}

/** A person who signs in needs a first password and a role; one who does not needs neither. */
const addPerson: FormAction = (previous, formData) =>
  formData.get('signsIn') === 'on' ? createUserAction(previous, formData) : createPersonAction(previous, formData);

export function PeopleClient({ people }: { people: UserRecord[] }) {
  const { run, say, errorLine, note } = useRowActions();
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [leaving, setLeaving] = useState<UserRecord | null>(null);
  // By id, so the open dialog follows what each control in it has just saved.
  const editing = people.find((person) => person.id === editingId);

  return (
    <SettingsFrame
      title={PLACES.people.label}
      actions={
        <button type="button" className={buttonClass('primary')} onClick={() => setAdding(true)}>
          Add someone
        </button>
      }
    >
      {errorLine}
      <Rows label={PLACES.people.label}>
        {people.map((person) => (
          <Row key={person.id}>
            <RowText title={person.name} detail={detailOf(person)} />
            <ActionMenu
              label="More"
              subject={person.name}
              items={[
                { label: 'Edit…', onSelect: () => setEditingId(person.id) },
                person.isActive
                  ? { label: 'Deactivate…', danger: true, onSelect: () => setLeaving(person) }
                  : { label: 'Activate again', onSelect: () => run(setActiveAction, { userId: person.id, active: '1' }) },
              ]}
            />
          </Row>
        ))}
      </Rows>

      {adding ? <AddSomeone onClose={() => setAdding(false)} onDone={say} /> : null}
      {editing ? <EditPerson key={editing.id} person={editing} onClose={() => setEditingId(null)} /> : null}
      {leaving ? (
        <FormDialog
          dialogId="deactivate-person"
          title={`Deactivate ${leaving.name}?`}
          description={
            leaving.canSignIn
              ? 'They are signed out everywhere and cannot sign in. Their transactions stay, and you can activate them again.'
              : 'They leave the lists you pick from. Their transactions stay, and you can activate them again.'
          }
          action={setActiveAction}
          fields={{ userId: leaving.id, active: '0' }}
          submitLabel="Deactivate"
          danger
          onClose={() => setLeaving(null)}
          onDone={say}
        />
      ) : null}
      {note}
    </SettingsFrame>
  );
}

function AddSomeone({ onClose, onDone }: { onClose: () => void; onDone: (message: string) => void }) {
  const [signsIn, setSignsIn] = useState(true);
  return (
    <FormDialog dialogId="add-person" title="Add someone" action={addPerson} submitLabel="Add" onClose={onClose} onDone={onDone}>
      <Field label="Name">
        <input name="name" required maxLength={80} autoComplete="off" className={inputClass} />
      </Field>
      <Field label="Username">
        <input name="username" required autoComplete="off" autoCapitalize="none" spellCheck={false} className={inputClass} />
      </Field>
      <label className="flex min-h-11 items-center gap-2.5 text-ink">
        <input type="checkbox" name="signsIn" checked={signsIn} onChange={(event) => setSignsIn(event.target.checked)} />
        They will sign in
      </label>
      {signsIn ? (
        <>
          <Field label="First password" hint="At least 10 characters. They choose their own when they first sign in.">
            <input name="password" required minLength={10} autoComplete="off" spellCheck={false} className={inputClass} />
          </Field>
          <Field label="Role" hint="A member sees everything. An admin can also change the household and system settings.">
            <select name="role" defaultValue="member" className={selectClass}>
              <option value="member">Member</option>
              <option value="admin">Admin</option>
            </select>
          </Field>
        </>
      ) : (
        <p className={hintClass}>You can still say that a transaction was theirs.</p>
      )}
    </FormDialog>
  );
}

function EditPerson({ person, onClose }: { person: UserRecord; onClose: () => void }) {
  const fields = { userId: String(person.id) };
  return (
    <RowDialog dialogId="edit-person" title={`Edit ${person.name}`} onClose={onClose} maxWidthClassName="max-w-lg">
      <Field label="Name">
        <AutoSaveTextInput
          name="name"
          defaultValue={person.name}
          fields={fields}
          action={(formData) => renamePersonAction({}, formData)}
          ariaLabel="Name"
          maxLength={80}
          className={inputClass}
        />
      </Field>
      <p className={hintClass}>Signs in as {person.username}</p>
      <AutoSaveCheckbox
        name="canSignIn"
        defaultChecked={person.canSignIn}
        fields={fields}
        action={(formData) => setCanSignInAction({}, formData)}
        label="Can sign in"
      />
      {person.canSignIn ? (
        <>
          <Field label="Sees">
            <AutoSaveSelect
              name="visibility"
              defaultValue={person.visibility}
              options={[
                { value: 'household', label: 'Everything' },
                { value: 'self', label: 'Only their own transactions' },
              ]}
              fields={fields}
              ariaLabel="Sees"
              action={(formData) => setVisibilityAction({}, formData)}
              className={selectClass}
            />
          </Field>
          <SignInHelp summary="They forgot their password" action={resetPasswordAction} userId={person.id} submitLabel="Change password">
            <Field label="New password" hint="At least 10 characters. They are signed out everywhere, and choose their own when they next sign in.">
              <input name="password" required minLength={10} autoComplete="off" spellCheck={false} className={inputClass} />
            </Field>
          </SignInHelp>
          {person.totpEnabled ? (
            <SignInHelp
              summary="They lost the phone with their codes"
              action={resetMfaAction}
              userId={person.id}
              submitLabel="Turn off two-step sign-in"
            >
              <p>They are signed out everywhere, and sign in with only a password until they set it up again.</p>
            </SignInHelp>
          ) : null}
        </>
      ) : null}
      <button type="button" onClick={onClose} className={buttonClass('primary', 'md', 'self-end')}>
        Done
      </button>
    </RowDialog>
  );
}

/** Folded, because it signs the person out: opening it and reading the line is the question. */
function SignInHelp({
  summary,
  action,
  userId,
  submitLabel,
  children,
}: {
  summary: string;
  action: FormAction;
  userId: number;
  submitLabel: string;
  children: ReactNode;
}) {
  const [state, submit] = useActionState(action, {});
  return (
    <>
      <details className="group/disclosure">
        <DisclosureSummary className="min-h-11 sm:min-h-0">{summary}</DisclosureSummary>
        <form action={submit} className="mt-3 flex flex-col items-start gap-3">
          <input type="hidden" name="userId" value={userId} />
          {children}
          <SubmitButton variant="secondary">{submitLabel}</SubmitButton>
        </form>
      </details>
      <FormError message={state.error} />
      {state.message ? <Notice tone="success">{state.message}</Notice> : null}
    </>
  );
}
