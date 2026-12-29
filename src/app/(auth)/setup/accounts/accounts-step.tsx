'use client';

import { useActionState, useState } from 'react';
import Link from 'next/link';
import { FormError } from '@/components/FormError';
import { SubmitButton } from '@/components/SubmitButton';
import { AuthCard } from '@/components/auth/AuthCard';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { saveSetupAccountsAction, type SetupAccountsState } from './actions';
import { buttonClass } from '@/components/ui/Button';
import { PLACES } from '@/lib/places';

interface Row {
  name: string;
  type: 'chequing' | 'credit' | 'cash';
  owner: string;
}

const initialState: SetupAccountsState = {};
const emptyRow: Row = { name: '', type: 'chequing', owner: '' };

export function AccountsStep({ admin }: { admin: { id: number; name: string } }) {
  const [state, action] = useActionState(saveSetupAccountsAction, initialState);
  const [rows, setRows] = useState<Row[]>([{ ...emptyRow }]);

  function update(index: number, patch: Partial<Row>) {
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  // A blank row is dropped, not refused: the last one is usually an afterthought.
  const filled = rows.filter((row) => row.name.trim().length > 0);

  return (
    <AuthCard
      title="Add your accounts"
      width="lg"
      description="One line for each account or card you get a statement for. Next you add the statements."
      footer="Step 2 of 2"
    >
      <form action={action} className="flex flex-col gap-5">
        <FormError message={state.error} />

        <input type="hidden" name="accounts" value={JSON.stringify(filled)} />

        <div className="flex flex-col gap-3">
          {rows.map((row, index) => (
            <div
              key={index}
              className="flex flex-wrap items-end gap-3 border-t border-line pt-3 first:border-t-0 first:pt-0"
            >
              <Field label="Name" className="min-w-40 flex-1">
                <input
                  value={row.name}
                  onChange={(event) => update(index, { name: event.target.value })}
                  placeholder="Main chequing"
                  aria-label={`Account ${index + 1} name`}
                  className={inputClass}
                />
              </Field>
              <Field label="Type">
                <select
                  value={row.type}
                  onChange={(event) => update(index, { type: event.target.value as Row['type'] })}
                  aria-label={`Account ${index + 1} type`}
                  className={selectClass}
                >
                  <option value="chequing">Chequing</option>
                  <option value="credit">Credit</option>
                  <option value="cash">Cash</option>
                </select>
              </Field>
              <Field label="Person">
                <select
                  value={row.owner}
                  onChange={(event) => update(index, { owner: event.target.value })}
                  aria-label={`Account ${index + 1} person`}
                  className={selectClass}
                >
                  <option value="">Shared</option>
                  <option value={admin.id}>{admin.name}</option>
                </select>
              </Field>
              {rows.length > 1 ? (
                <button
                  type="button"
                  onClick={() => setRows((current) => current.filter((_, i) => i !== index))}
                  className={buttonClass('text')}
                >
                  Remove{' '}<span className="sr-only">account {index + 1}</span>
                </button>
              ) : null}
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={() => setRows((current) => [...current, { ...emptyRow }])}
          className={buttonClass('secondary', 'sm', 'min-h-11 w-fit sm:min-h-0')}
        >
          Add another
        </button>

        <div className="flex flex-wrap items-center gap-4 border-t border-line pt-5">
          <SubmitButton size="lg">
            {filled.length === 0 ? 'Continue' : `Add ${filled.length} ${filled.length === 1 ? 'account' : 'accounts'}`}
          </SubmitButton>
          <Link href={PLACES.home.href} className={buttonClass('text')}>
            Skip for now
          </Link>
        </div>
      </form>
    </AuthCard>
  );
}
