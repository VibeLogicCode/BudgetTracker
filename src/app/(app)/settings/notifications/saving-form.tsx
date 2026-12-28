'use client';

import { useRef, useState, useTransition, type ReactNode } from 'react';
import { AUTO_SAVE_THROW_ERROR } from '@/components/ui/AutoSave';
import { BottomNote } from '@/components/ui/BottomNote';
import type { NotificationsState } from './actions';

/**
 * A form that saves itself: a tick or a choice at once, a typed number when the field is left.
 * It sends the whole form each time, so the last change sent always holds every earlier one. It has no
 * `action`, because React empties a form after its action and would undo a tick made in between.
 */
export function SavingForm({
  label,
  action,
  children,
}: {
  label: string;
  action: (previous: NotificationsState, formData: FormData) => Promise<NotificationsState>;
  children: ReactNode;
}) {
  const [note, setNote] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const typed = useRef(false);
  const latest = useRef(0);

  function save(form: HTMLFormElement) {
    typed.current = false;
    const mine = ++latest.current;
    const formData = new FormData(form);
    // Blank first, so that a second "Saved" is announced too.
    setNote(null);
    startTransition(async () => {
      let result: NotificationsState;
      try {
        result = await action({}, formData);
      } catch {
        result = { error: AUTO_SAVE_THROW_ERROR };
      }
      if (mine === latest.current) setNote(result.error ?? 'Saved');
    });
  }

  return (
    <form
      aria-label={label}
      noValidate
      className="flex flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();
        save(event.currentTarget);
      }}
      onChange={(event) => {
        const field = event.target as unknown as HTMLInputElement | HTMLSelectElement;
        if (field.type === 'checkbox' || field.type.startsWith('select')) save(event.currentTarget);
        else typed.current = true;
      }}
      onBlur={(event) => {
        if (typed.current) save(event.currentTarget);
      }}
    >
      {children}
      <BottomNote action={{ label: 'OK', onSelect: () => setNote(null) }}>{note}</BottomNote>
    </form>
  );
}
