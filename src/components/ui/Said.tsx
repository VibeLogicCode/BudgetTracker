'use client';

import {
  createContext,
  startTransition,
  useActionState,
  useCallback,
  useContext,
  useEffect,
  useState,
  useTransition,
  type FormEvent,
  type ReactNode,
} from 'react';
import { FormError } from '@/components/FormError';
import { AUTO_SAVE_THROW_ERROR } from '@/components/ui/AutoSave';
import { BottomNote } from '@/components/ui/BottomNote';
import { buttonClass, type ButtonVariant } from '@/components/ui/Button';
import { RowDialog } from '@/components/ui/RowDialog';

/** What every action on these pages answers with, plus whatever its Undo needs. */
export interface Said {
  error?: string;
  message?: string;
}

export type SaidAction<S extends Said = Said> = (previous: S, formData: FormData) => Promise<S>;
export type Fields = Readonly<Record<string, string | number>>;

export interface UndoStep {
  action: SaidAction;
  fields: Fields;
}

type Say = (line: string, undo?: UndoStep) => void;

const SayContext = createContext<Say>(() => undefined);

/** Puts one line at the foot of the page, with an Undo when there is one. */
export const useSay = (): Say => useContext(SayContext);

const SHOWN_MS = 8000;

async function post<S extends Said>(action: SaidAction<S>, fields: Fields): Promise<S | Said> {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) formData.set(key, String(value));
  try {
    return await action({} as S, formData);
  } catch {
    return { error: AUTO_SAVE_THROW_ERROR };
  }
}

/** Holds the line for every page under /bills, so it outlives the row or dialog that caused it. */
export function SaidHere({ children }: { children: ReactNode }) {
  const [said, setSaid] = useState<{ line: string; undo?: UndoStep } | null>(null);
  const [, startUndo] = useTransition();
  const say = useCallback<Say>((line, undo) => setSaid({ line, undo }), []);

  // A line that offers an Undo waits for it; the others leave by themselves.
  useEffect(() => {
    if (said === null || said.undo !== undefined) return;
    const timer = setTimeout(() => setSaid(null), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [said]);

  const undo = said?.undo;
  return (
    <SayContext value={say}>
      {children}
      <BottomNote
        action={
          undo === undefined
            ? undefined
            : {
                label: 'Undo',
                onSelect: () =>
                  startUndo(async () => {
                    const result = await post(undo.action, undo.fields);
                    say(result.error ?? result.message ?? 'Undone.');
                  }),
              }
        }
      >
        {said?.line ?? null}
      </BottomNote>
    </SayContext>
  );
}

/**
 * A form's state and its submit. React empties every plain field once a form's own action answers,
 * refusals included, so the form is sent by hand and keeps what was typed.
 */
export function useKeptForm<S extends Said = Said>(action: SaidAction<S>) {
  // React's Awaited<S> on the state is S itself: no answer here is ever a promise.
  const [state, send, pending] = useActionState(action as unknown as SaidAction, {});
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => send(formData));
  };
  return { state: state as S, pending, onSubmit };
}

/** One press, one action: it says what happened at the foot of the page. */
export function ActionButton<S extends Said = Said>({
  action,
  fields,
  undo,
  variant = 'secondary',
  className = '',
  ariaLabel,
  children,
}: {
  action: SaidAction<S>;
  fields: Fields;
  /** How to take it back, from what the action answered. */
  undo?: (result: S) => UndoStep | undefined;
  variant?: ButtonVariant;
  className?: string;
  /** Where the visible words repeat down a list: starts with them, then names the row. */
  ariaLabel?: string;
  children: ReactNode;
}) {
  const say = useSay();
  const [pending, start] = useTransition();
  return (
    <button
      type="button"
      disabled={pending}
      aria-label={ariaLabel}
      className={buttonClass(variant, 'sm', `shrink-0 ${className}`.trim())}
      onClick={() =>
        start(async () => {
          const result = await post(action, fields);
          if (result.error !== undefined) say(result.error);
          else if (result.message !== undefined) say(result.message, undo?.(result as S));
        })
      }
    >
      {pending ? 'Working…' : children}
    </button>
  );
}

/** A dialog that is one form: it closes when the save goes through and stays, saying why, when it does not. */
export function FormDialog<S extends Said = Said>({
  dialogId,
  title,
  description,
  action,
  fields = {},
  submitLabel,
  busy = false,
  danger = false,
  extra,
  undo,
  onClose,
  maxWidthClassName = 'max-w-lg',
  children,
}: {
  dialogId: string;
  title: ReactNode;
  description?: ReactNode;
  action: SaidAction<S>;
  /** Sent along with what was filled in, like the row's id. */
  fields?: Fields;
  submitLabel: string;
  /** Something in the form is still being filled in for them. */
  busy?: boolean;
  /** For the one question before something goes for good. */
  danger?: boolean;
  /** One more thing to do to the same thing, apart from the save, at the far end. */
  extra?: { label: string; onSelect: () => void };
  undo?: (result: S) => UndoStep | undefined;
  onClose: () => void;
  maxWidthClassName?: string;
  children?: ReactNode;
}) {
  const say = useSay();
  const { state, pending, onSubmit } = useKeptForm(action);

  useEffect(() => {
    if (state.message === undefined) return;
    say(state.message, undo?.(state));
    onClose();
    // The state is a new object once per finished save, the only moment to close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  return (
    <RowDialog dialogId={dialogId} title={title} description={description} onClose={onClose} maxWidthClassName={maxWidthClassName}>
      <form onSubmit={onSubmit} className="flex flex-col gap-4">
        <FormError message={state.error} />
        {Object.entries(fields).map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
        {children}
        <div className="flex flex-wrap justify-end gap-2">
          {extra === undefined ? null : (
            <button type="button" onClick={extra.onSelect} className={buttonClass('text', 'md', 'mr-auto text-negative')}>
              {extra.label}
            </button>
          )}
          <button type="button" onClick={onClose} className={buttonClass('secondary')}>
            Cancel
          </button>
          <button type="submit" disabled={pending || busy} className={buttonClass(danger ? 'danger' : 'primary')}>
            {pending ? 'Working…' : submitLabel}
          </button>
        </div>
      </form>
    </RowDialog>
  );
}
