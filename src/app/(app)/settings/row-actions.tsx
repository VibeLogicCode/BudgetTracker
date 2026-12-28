'use client';

import { useActionState, useEffect, useState, useTransition, type ReactNode } from 'react';
import { FormError } from '@/components/FormError';
import { SubmitButton } from '@/components/SubmitButton';
import { AUTO_SAVE_THROW_ERROR } from '@/components/ui/AutoSave';
import { BottomNote } from '@/components/ui/BottomNote';
import { buttonClass } from '@/components/ui/Button';
import { RowDialog } from '@/components/ui/RowDialog';

export interface FormState {
  error?: string;
  message?: string;
  /** What Undo has to send back. Given, the line at the foot offers it. */
  undo?: string;
}

export type FormAction = (previous: FormState, formData: FormData) => Promise<FormState>;

type Fields = Readonly<Record<string, string | number>>;

/**
 * The one-tap items of a row's menu, and what the page says after one: an error above the list, or a
 * line at the foot. `undoAction` takes a change back; it is sent the `undo` the change answered with.
 */
export function useRowActions(undoAction?: FormAction) {
  const [note, setNote] = useState<{ words: string; undo?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const run = (action: FormAction, fields: Fields) =>
    startTransition(async () => {
      const formData = new FormData();
      for (const [key, value] of Object.entries(fields)) formData.set(key, String(value));
      let result: FormState;
      try {
        result = await action({}, formData);
      } catch {
        result = { error: AUTO_SAVE_THROW_ERROR };
      }
      setError(result.error ?? null);
      setNote(result.message === undefined ? null : { words: result.message, undo: result.undo });
    });

  const say = (message: string, undo?: string) => {
    setError(null);
    setNote({ words: message, undo });
  };

  const undo = note?.undo;
  const action =
    undoAction !== undefined && undo !== undefined
      ? { label: 'Undo', onSelect: () => run(undoAction, { undo }) }
      : { label: 'OK', onSelect: () => setNote(null) };

  return {
    run,
    say,
    pending,
    errorLine: <FormError message={error} />,
    note: <BottomNote action={action}>{note?.words ?? null}</BottomNote>,
  };
}

/**
 * React empties a form after its action, a refused one too, and what was typed is still needed then.
 * A listener of our own, because React runs no `onReset` for the reset it does itself.
 */
function keepTyped(form: HTMLFormElement | null) {
  const keep = (event: Event) => event.preventDefault();
  form?.addEventListener('reset', keep);
  return () => form?.removeEventListener('reset', keep);
}

/** A dialog that is one form. It closes when the save goes through and stays open, saying why, when it does not. */
export function FormDialog({
  dialogId,
  title,
  description,
  action,
  fields = {},
  submitLabel = 'Save',
  danger = false,
  wide = false,
  onClose,
  onDone,
  children,
}: {
  dialogId: string;
  title: ReactNode;
  description?: ReactNode;
  action: FormAction;
  /** Sent along with what the person filled in, e.g. the row's id. */
  fields?: Fields;
  submitLabel?: string;
  /** For a dialog that asks before it takes something away. */
  danger?: boolean;
  /** For a form of many short fields. */
  wide?: boolean;
  onClose: () => void;
  onDone: (message: string, undo?: string) => void;
  children?: ReactNode;
}) {
  const [state, submit] = useActionState(action, {});

  useEffect(() => {
    if (state.message === undefined) return;
    onDone(state.message, state.undo);
    onClose();
    // The state is a new object once per finished save, which is the only moment to close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  return (
    <RowDialog
      dialogId={dialogId}
      title={title}
      description={description}
      onClose={onClose}
      maxWidthClassName={wide ? 'max-w-3xl' : 'max-w-lg'}
    >
      <form ref={keepTyped} action={submit} className="flex flex-col gap-4">
        <FormError message={state.error} />
        {Object.entries(fields).map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
        {children}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className={buttonClass('secondary')}>
            Cancel
          </button>
          <SubmitButton variant={danger ? 'danger' : 'primary'}>{submitLabel}</SubmitButton>
        </div>
      </form>
    </RowDialog>
  );
}
