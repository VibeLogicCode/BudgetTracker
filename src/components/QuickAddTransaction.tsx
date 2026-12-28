'use client';

import { startTransition, useActionState, useEffect, useRef, useState, type FormEvent } from 'react';
import { FormError } from '@/components/FormError';
import { CategorySelect } from '@/components/transactions/CategorySelect';
import { buttonClass } from '@/components/ui/Button';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import type { CategoryLike } from '@/lib/category-order';
// Relative: tests/ops/client-bundle.test.ts follows every '@/' value import out of a client file.
import { manualEntryAction, type ActionState } from '../app/(app)/transactions/actions';

export interface QuickAddProps {
  accounts: { id: number; name: string }[];
  categories: CategoryLike[];
  people: { id: number; name: string }[];
  today: string;
  /** The account this person used last; null on their first one. */
  defaultAccountId: number | null;
  /** When it is saved. Left out, the form says so itself and is ready for the next one. */
  onAdded?: (added: { name: string; rowId: number | null }) => void;
  /** Draws a Cancel beside Add. */
  onCancel?: () => void;
}

/** The form for one transaction typed by hand: cash, an e-transfer, anything the bank will not send. */
export function QuickAddTransaction({
  accounts,
  categories,
  people,
  today,
  defaultAccountId,
  onAdded,
  onCancel,
}: QuickAddProps) {
  const form = useRef<HTMLFormElement | null>(null);
  const [state, send, pending] = useActionState<ActionState & { name?: string }, FormData>(async (previous, sent) => {
    const done = await manualEntryAction(previous, sent);
    return { ...done, name: String(sent.get('description') ?? '').trim() };
  }, {});
  const [categoryId, setCategoryId] = useState<number | null>(null);

  useEffect(() => {
    if (state.message === undefined) return;
    if (onAdded !== undefined) onAdded({ name: state.name ?? '', rowId: state.rowId ?? null });
    else {
      form.current?.reset();
      setCategoryId(null);
    }
    // The state is a new object once per finished save, the only moment to do this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  // Sent by hand: React empties a form after its own action, so a refusal would lose what was typed.
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const sent = new FormData(event.currentTarget);
    sent.set('direction', String(sent.get('amount') ?? '').trim().startsWith('+') ? 'income' : 'spend');
    sent.set('categoryId', categoryId === null ? '' : String(categoryId));
    startTransition(() => send(sent));
  }

  return (
    <form ref={form} onSubmit={submit} className="flex flex-col gap-4">
      <FormError message={state.error} />
      <div className="grid gap-3.5 sm:grid-cols-2">
        <Field label="Store or name">
          <input name="description" required maxLength={300} placeholder="Farmers market" autoComplete="off" className={inputClass} />
        </Field>
        <Field label="Amount" hint="Start with + for money in">
          <input name="amount" required inputMode="text" placeholder="25.00" autoComplete="off" className={inputClass} />
        </Field>
        <Field label="Date">
          <input type="date" name="date" required defaultValue={today} className={inputClass} />
        </Field>
        <Field label="Account">
          <select name="accountId" defaultValue={defaultAccountId ?? 'cash'} className={selectClass}>
            <option value="cash">My cash</option>
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Category">
          <CategorySelect categories={categories} value={categoryId} empty="Let the app decide" onPick={setCategoryId} className={selectClass} />
        </Field>
        <Field label="Person">
          <select name="attributedUserId" className={selectClass}>
            <option value="">Same as the account</option>
            {people.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Note" className="sm:col-span-2">
          <input name="notes" maxLength={500} autoComplete="off" className={inputClass} />
        </Field>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <p role="status" className="mr-auto text-sm text-muted">
          {onAdded === undefined && state.message !== undefined ? `${state.name} added.` : ''}
        </p>
        {onCancel === undefined ? null : (
          <button type="button" onClick={onCancel} className={buttonClass('secondary')}>
            Cancel
          </button>
        )}
        <button type="submit" disabled={pending} className={buttonClass('primary')}>
          {pending ? 'Adding…' : 'Add'}
        </button>
      </div>
    </form>
  );
}
