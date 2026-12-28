'use client';

import { useCallback, useId, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { FormError } from '@/components/FormError';
import { BackLink } from '@/components/ui/BackLink';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureSummary } from '@/components/ui/Disclosure';
import { Field, inputClass, selectClass, textareaClass } from '@/components/ui/form';
import type { StagedFile, SuggestionSource } from '@/components/warranty/ReceiptUploader';
import { createWarrantyAction } from '../item-actions';
import { useKeptForm } from '@/components/ui/Said';
import { stagedField } from '../staged';

export type Person = { id: number; name: string };

/** What the page read from the transaction somebody started from. */
export interface Prefill {
  transactionId: number;
  date: string;
  amountCents: number;
  store: string;
}

export interface AddFormProps {
  people: Person[];
  currentUserId: number;
  today: string;
  prefill: Prefill | null;
}

type Entry = { value: string; from: 'typed' | SuggestionSource | null };

export interface SuggestedFields<K extends string> {
  values: Readonly<Record<K, Entry>>;
  /** Typed by a person, or tapped, which is the same: a later read leaves it alone. */
  type: (key: K, value: string) => void;
  /** Fills a field nobody has typed in. False when it was left alone. */
  suggest: (key: K, value: string, source: SuggestionSource) => boolean;
  clear: (key: K) => void;
}

/**
 * The fields a receipt can fill. A read finishes seconds later, often after somebody has started
 * typing, so what is typed always stands. Read from a ref, because that answer lands between renders.
 */
export function useSuggestedFields<K extends string>(
  /** From the transaction somebody started from: as good as typed. */
  known: Record<K, string>,
  /** A starting value a receipt may still replace. */
  defaults: Partial<Record<K, string>> = {},
): SuggestedFields<K> {
  const [values, setValues] = useState(() => {
    const start = {} as Record<K, Entry>;
    for (const key of Object.keys(known) as K[]) {
      start[key] = known[key] === '' ? { value: defaults[key] ?? '', from: null } : { value: known[key], from: 'typed' };
    }
    return start;
  });
  const now = useRef(values);
  const put = useCallback((key: K, entry: Entry) => {
    now.current = { ...now.current, [key]: entry };
    setValues(now.current);
  }, []);
  const type = useCallback((key: K, value: string) => put(key, { value, from: 'typed' }), [put]);
  const clear = useCallback((key: K) => put(key, { value: '', from: null }), [put]);
  const suggest = useCallback(
    (key: K, value: string, source: SuggestionSource) => {
      if (now.current[key].from === 'typed') return false;
      put(key, { value, from: source });
      return true;
    },
    [put],
  );
  return { values, type, suggest, clear };
}

/** A field that says so when the app filled it in, with a way to empty it. */
export function SuggestedInput<K extends string>({
  fields,
  field,
  label,
  className,
  ...input
}: {
  fields: SuggestedFields<K>;
  field: K;
  label: string;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'>) {
  const id = useId();
  const { value, from } = fields.values[field];
  const note =
    from === 'receipt' || from === 'ai' ? (
      <span className="flex items-center gap-1.5">
        {from === 'ai' ? 'Suggested by the AI.' : 'From the receipt.'}
        <button
          type="button"
          onClick={() => fields.clear(field)}
          aria-label={`Clear ${label.toLowerCase()}`}
          className="min-h-11 font-medium text-accent-text hover:underline sm:min-h-0"
        >
          Clear
        </button>
      </span>
    ) : null;
  return (
    <Field label={label} htmlFor={id} hint={note} className={className}>
      <input {...input} id={id} value={value} onChange={(event) => fields.type(field, event.target.value)} className={inputClass} />
    </Field>
  );
}

export function PersonField({ people, currentUserId }: { people: Person[]; currentUserId: number }) {
  return (
    <Field label="Person">
      <select name="ownerUserId" defaultValue={String(currentUserId)} className={selectClass}>
        {people.map((person) => (
          <option key={person.id} value={person.id}>
            {person.name}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function NotesField() {
  return (
    <Field label="Notes">
      <textarea name="notes" maxLength={2000} rows={3} className={textareaClass} />
    </Field>
  );
}

/** What most people leave alone. Its fields are sent whether it is open or not. */
export function More({ children }: { children: ReactNode }) {
  return (
    <details className="group/disclosure border-t border-line pt-2">
      <DisclosureSummary className="min-h-11">More</DisclosureSummary>
      <div className="flex flex-col gap-4 pt-2 pb-2">{children}</div>
    </details>
  );
}

export function AddForm({
  title,
  intro,
  back,
  kind,
  submitLabel,
  prefill,
  staged,
  children,
}: {
  title: string;
  intro?: string;
  back: { href: string; label: string };
  /** Which form this is decides what is made. */
  kind: 'subscription' | 'bill' | 'loan' | 'warranty';
  submitLabel: string;
  prefill: Prefill | null;
  staged: readonly StagedFile[];
  children: ReactNode;
}) {
  const { state, pending, onSubmit } = useKeptForm(createWarrantyAction);
  return (
    <div className="flex w-full max-w-xl min-w-0 flex-col gap-5">
      <div className="flex flex-col gap-3">
        <BackLink href={back.href}>{back.label}</BackLink>
        <h1 className="text-2xl font-semibold tracking-tight text-ink sm:text-display">{title}</h1>
        {intro === undefined ? null : <p className="text-md text-muted">{intro}</p>}
      </div>
      <form onSubmit={onSubmit} className="flex flex-col gap-4">
        <input type="hidden" name="kind" value={kind} />
        <input type="hidden" name="staged" value={stagedField(staged)} />
        <input type="hidden" name="transactionId" value={prefill?.transactionId ?? ''} />
        {children}
        <FormError message={state.error} />
        <button type="submit" disabled={pending} className={buttonClass('primary', 'md', 'self-start')}>
          {pending ? 'Working…' : submitLabel}
        </button>
      </form>
    </div>
  );
}
