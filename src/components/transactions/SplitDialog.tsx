'use client';

import { useState } from 'react';
import { CategoryOptions, CategorySelect } from '@/components/transactions/CategorySelect';
import { buttonClass } from '@/components/ui/Button';
import { hintClass, inputClass, selectClass } from '@/components/ui/form';
import { RowDialog } from '@/components/ui/RowDialog';
import type { CategoryLike } from '@/lib/category-order';
import { dayLabel } from '@/lib/dates';
import { formatCents, parseAmountToCents, sumCents } from '@/lib/money';
import { splitPersonOf } from '@/lib/split-person';
import type { SplitRow } from '@/lib/splits';
import { LOAN_PART_CATEGORY_ERROR, loanMoneyIsSpending, type LoanDirection } from '@/lib/warranty/constants';

export interface SplitTarget {
  id: number;
  merchant: string;
  date: string;
  amountCents: number;
  personName?: string | null;
}

/** Amounts stay the text that is being typed, so a half-typed "12." is never rewritten. */
interface PartDraft {
  categoryId: number | null;
  /** The loan it is a payment on. What it was spent on stays in `categoryId`, for a loan that asks. */
  loanId: number | null;
  amount: string;
  note: string;
  /** 'follow', 'household' or a person's id. */
  person: string;
}

const BLANK: PartDraft = { categoryId: null, loanId: null, amount: '', note: '', person: 'follow' };
const FEWEST = 2;

const money = (cents: number) => formatCents(cents).replace('-', '−');

/**
 * Divides one transaction between categories and loans, and between people where a part is somebody else's.
 * Give it `key={target.id}`. `action` gets the form saveSplitsAction reads; the caller shows the answer.
 */
export function SplitDialog({
  target,
  existing,
  categories,
  loans = [],
  people,
  action,
  onClose,
}: {
  target: SplitTarget;
  /** Empty opens two blank parts. */
  existing: SplitRow[];
  /** Archived ones too, so a part filed under one still says so. */
  categories: CategoryLike[];
  loans?: { id: number; name: string; direction: LoanDirection }[];
  people: { id: number; name: string }[];
  action: (form: FormData) => void;
  onClose: () => void;
}) {
  const [parts, setParts] = useState<PartDraft[]>(() =>
    existing.length === 0
      ? [BLANK, BLANK]
      : existing.map((part) => ({
          categoryId: part.categoryId,
          loanId: part.loanItemId ?? null,
          amount: (Math.abs(part.amountCents) / 100).toFixed(2),
          note: part.note ?? '',
          person: String(splitPersonOf(part)),
        })),
  );
  const change = (index: number, patch: Partial<PartDraft>) =>
    setParts((now) => now.map((part, at) => (at === index ? { ...part, ...patch } : part)));

  // Typed as plain dollars; the transaction's own sign goes on here.
  const sign = target.amountCents < 0 ? -1 : 1;
  const cents = (part: PartDraft) => Math.abs(parseAmountToCents(part.amount) ?? 0) * sign;
  const loanOf = (part: PartDraft) => loans.find((loan) => loan.id === part.loanId);
  /** Paying back what the household owes is spending, so it is filed under something too. */
  const isSpending = (part: PartDraft) => loanMoneyIsSpending(loanOf(part)?.direction ?? 'lent', target.amountCents);
  // A part nobody gave a category or a loan is not a part yet.
  const used = parts.filter((part) => part.categoryId !== null || part.loanId !== null);
  const unanswered = used.some((part) => part.categoryId === null && isSpending(part));
  const over = sumCents(used.map(cents)) * sign - Math.abs(target.amountCents);

  function send(list: PartDraft[]) {
    const form = new FormData();
    form.set('txnId', String(target.id));
    form.set(
      'parts',
      JSON.stringify(
        list.map((part) => ({
          ...(part.loanId === null
            ? { categoryId: part.categoryId }
            : { categoryId: isSpending(part) ? part.categoryId : null, loanItemId: part.loanId }),
          amountCents: cents(part),
          note: part.note.trim() === '' ? null : part.note.trim(),
          person: part.person === 'follow' || part.person === 'household' ? part.person : Number(part.person),
        })),
      ),
    );
    action(form);
    onClose();
  }

  return (
    <RowDialog
      dialogId="split-dialog"
      title={`Split ${target.merchant}`}
      description={`${dayLabel(target.date, '')}, ${money(target.amountCents)}. The parts add up to the whole amount.`}
      onClose={onClose}
      maxWidthClassName="max-w-3xl"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          send(used);
        }}
        className="flex flex-col gap-4"
      >
        <ol className="flex flex-col">
          {parts.map((part, index) => {
            const n = index + 1;
            return (
              <li
                key={index}
                className="grid grid-cols-[minmax(0,1fr)_7rem] items-center gap-2 border-t border-line py-3 first:border-t-0 first:pt-0 md:grid-cols-[minmax(0,1.3fr)_7rem_minmax(0,1.2fr)_minmax(0,1.2fr)_auto]"
              >
                <select
                  aria-label={`${loans.length === 0 ? 'Category' : 'Category or loan'} for part ${n}`}
                  value={part.loanId === null ? (part.categoryId ?? '') : `loan:${part.loanId}`}
                  onChange={(event) => {
                    const [kind, loanId] = event.target.value.split(':');
                    if (loanId !== undefined) change(index, { loanId: Number(loanId), categoryId: null });
                    else change(index, { loanId: null, categoryId: kind === '' ? null : Number(kind) });
                  }}
                  className="field-control"
                >
                  <option value="">Pick a category</option>
                  {loans.length === 0 ? null : (
                    <optgroup label="Loans">
                      {loans.map((loan) => (
                        <option key={loan.id} value={`loan:${loan.id}`}>
                          {loan.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <CategoryOptions categories={categories} current={part.loanId === null ? part.categoryId : null} />
                </select>
                <input
                  value={part.amount}
                  onChange={(event) => change(index, { amount: event.target.value })}
                  placeholder="0.00"
                  inputMode="decimal"
                  aria-label={`Amount for part ${n}`}
                  className={`${inputClass} tabnum text-right`}
                />
                <select
                  value={part.person}
                  onChange={(event) => change(index, { person: event.target.value })}
                  aria-label={`Person for part ${n}`}
                  className={`${selectClass} max-md:col-span-2`}
                >
                  <option value="follow">Same person ({target.personName ?? 'Shared'})</option>
                  <option value="household">Shared</option>
                  {people.map((person) => (
                    <option key={person.id} value={String(person.id)}>
                      {person.name}
                    </option>
                  ))}
                </select>
                <input
                  value={part.note}
                  onChange={(event) => change(index, { note: event.target.value })}
                  placeholder="Note"
                  aria-label={`Note for part ${n}`}
                  className={inputClass}
                />
                <button
                  type="button"
                  aria-label={`Delete part ${n}`}
                  disabled={parts.length <= FEWEST}
                  onClick={() => setParts((now) => now.filter((_, at) => at !== index))}
                  className={buttonClass('text', 'sm')}
                >
                  Delete
                </button>
                {isSpending(part) ? (
                  <div className="col-span-full flex flex-col gap-1 md:col-span-1">
                    <CategorySelect
                      label={`What part ${n} was spent on`}
                      categories={categories}
                      value={part.categoryId}
                      empty="Pick a category too"
                      onPick={(categoryId) => change(index, { categoryId })}
                      className={`field-control ${part.categoryId === null ? 'field-control--need' : ''}`}
                    />
                    {part.categoryId === null ? <span className={hintClass}>{LOAN_PART_CATEGORY_ERROR}</span> : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={() => setParts((now) => [...now, BLANK])} className={buttonClass('secondary', 'sm')}>
            Add a part
          </button>
          <p role="status" className={`tabnum text-sm ${over === 0 ? 'text-muted' : 'text-warning'}`}>
            {over < 0 ? `${money(-over)} left to divide` : over > 0 ? `${money(over)} too much` : 'Adds up'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" disabled={over !== 0 || used.length < FEWEST || unanswered} className={buttonClass('primary')}>
            Save split
          </button>
          <button type="button" onClick={onClose} className={buttonClass('secondary')}>
            Cancel
          </button>
          {existing.length === 0 ? null : (
            <button type="button" onClick={() => send([])} className={buttonClass('text', 'md', 'ml-auto')}>
              Delete split
            </button>
          )}
        </div>
      </form>
    </RowDialog>
  );
}
