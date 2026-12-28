'use client';

import { useState, useTransition, type FormEvent } from 'react';
import { CategorySelect } from '@/components/transactions/CategorySelect';
import { ActionMenu } from '@/components/ui/ActionMenu';
import { buttonClass } from '@/components/ui/Button';
import { Field, selectClass, textareaClass } from '@/components/ui/form';
import { RowDialog } from '@/components/ui/RowDialog';
import type { CategoryLike } from '@/lib/category-order';
import { saveRowsAction } from './row-actions';
import type { Named, RowsEditInput } from './row-types';
import { NO_ANSWER, SHARED } from './words';

type Edit = Omit<RowsEditInput, 'rowIds'>;

const SMALL = 'field-control field-control--sm';

/** One answer for every ticked transaction. Nothing is written until Apply, and one Undo takes all of it back. */
export function BulkBar({
  rowIds,
  categories,
  people,
  loans,
  onDone,
  onCancel,
}: {
  rowIds: number[];
  categories: CategoryLike[];
  people: Named[];
  loans: Named[];
  onDone: (message: string, changeIds: number[]) => void;
  onCancel: () => void;
}) {
  const [categoryId, setCategoryId] = useState<number | null>(null);
  const [nextTime, pickNextTime] = useState<'' | 'file' | 'ask'>('');
  // Left out is "as it is", null is Shared.
  const [personId, setPersonId] = useState<number | null | undefined>(undefined);
  const [asking, setAsking] = useState<'loan' | 'note' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, startSaving] = useTransition();

  const categoryName = categories.find((one) => one.id === categoryId)?.name;
  const nothing = categoryId === null && nextTime === '' && personId === undefined;

  function send(edit: Edit) {
    if (busy) return;
    setError(null);
    startSaving(async () => {
      const done = await saveRowsAction({ rowIds, ...edit }).catch(() => ({ ok: false as const, error: NO_ANSWER }));
      if (done.ok) onDone(done.message, done.changeIds);
      else setError(done.error);
      setAsking(null);
    });
  }

  return (
    <div role="group" aria-label="Ticked transactions" className="sticky top-2 z-10 flex flex-col gap-2 rounded-lg bg-accent-soft px-3 py-2.5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <b role="status" className="mr-1 font-semibold text-ink">
          {rowIds.length} selected
        </b>
        <CategorySelect
          label="Category for the ticked ones"
          categories={categories}
          value={categoryId}
          empty="Category"
          onPick={(picked) => {
            setCategoryId(picked);
            if (picked === null && nextTime === 'file') pickNextTime('');
          }}
          className={`${SMALL} w-auto max-w-44`}
        />
        <select
          aria-label="Next time, for their stores"
          value={nextTime}
          onChange={(event) => pickNextTime(event.target.value as typeof nextTime)}
          className={`${SMALL} w-auto max-w-44`}
        >
          <option value="">Next time</option>
          {categoryName === undefined ? null : <option value="file">File as {categoryName}</option>}
          <option value="ask">Ask me</option>
        </select>
        <select
          aria-label="Person for the ticked ones"
          value={personId === undefined ? '' : (personId ?? 'shared')}
          onChange={(event) => setPersonId(event.target.value === '' ? undefined : event.target.value === 'shared' ? null : Number(event.target.value))}
          className={`${SMALL} w-auto max-w-40`}
        >
          <option value="">Person</option>
          <option value="shared">{SHARED}</option>
          {people.map((person) => (
            <option key={person.id} value={person.id}>
              {person.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          aria-disabled={nothing || busy || undefined}
          onClick={() =>
            nothing
              ? undefined
              : send({
                  ...(categoryId === null ? {} : { categoryId }),
                  ...(personId === undefined ? {} : { personId }),
                  ...(nextTime === '' ? {} : { nextTime }),
                })
          }
          className={buttonClass('secondary', 'sm', 'aria-disabled:cursor-default aria-disabled:opacity-55')}
        >
          {busy ? 'Saving…' : 'Apply'}
        </button>
        <ActionMenu
          label="More"
          subject="the ticked ones"
          items={[
            { label: 'Mark as transfer', onSelect: () => send({ kind: 'transfer' }) },
            { label: 'Mark as spending', onSelect: () => send({ kind: 'spending' }) },
            ...(loans.length === 0 ? [] : [{ label: 'Tie to a loan…', onSelect: () => setAsking('loan') }]),
            { label: 'Add a note…', onSelect: () => setAsking('note') },
          ]}
        />
        <button type="button" onClick={onCancel} className={buttonClass('text', 'sm', 'ml-auto')}>
          Cancel
        </button>
      </div>
      {error === null ? null : (
        <p role="alert" className="text-negative">
          {error}
        </p>
      )}
      {asking === null ? null : (
        <AskDialog kind={asking} count={rowIds.length} loans={loans} busy={busy} onSend={send} onClose={() => setAsking(null)} />
      )}
    </div>
  );
}

function AskDialog({
  kind,
  count,
  loans,
  busy,
  onSend,
  onClose,
}: {
  kind: 'loan' | 'note';
  count: number;
  loans: Named[];
  busy: boolean;
  onSend: (edit: Edit) => void;
  onClose: () => void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    onSend(kind === 'loan' ? { loanId: Number(form.get('loan')) } : { note: String(form.get('note') ?? '') });
  }
  const them = count === 1 ? 'this transaction' : `these ${count} transactions`;
  return (
    <RowDialog
      dialogId="bulk-ask"
      title={kind === 'loan' ? `Tie ${them} to a loan` : `A note on ${them}`}
      onClose={onClose}
      maxWidthClassName="max-w-md"
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        {kind === 'loan' ? (
          <Field label="Loan">
            <select name="loan" className={selectClass}>
              {loans.map((loan) => (
                <option key={loan.id} value={loan.id}>
                  {loan.name}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <Field label="Note" hint="It takes the place of a note one of them has already.">
            <textarea name="note" rows={3} maxLength={500} required className={textareaClass} />
          </Field>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className={buttonClass('secondary')}>
            Cancel
          </button>
          <button type="submit" disabled={busy} className={buttonClass('primary')}>
            {busy ? 'Saving…' : kind === 'loan' ? 'Tie to it' : 'Save note'}
          </button>
        </div>
      </form>
    </RowDialog>
  );
}
