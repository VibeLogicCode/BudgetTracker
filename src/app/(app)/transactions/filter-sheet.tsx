'use client';

import { useState, useTransition, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { buttonClass } from '@/components/ui/Button';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { FilterIcon } from '@/components/ui/icons';
import { Sheet } from '@/components/ui/Sheet';
import { categorySelectOptions, type CategoryLike } from '@/lib/category-order';
import { RANGE_PRESETS, type ResolvedRange } from '@/lib/date-range';
import { addressOf, FILED_BY, filedByOf, KINDS, kindOf, NO_CATEGORY, PHONE_SORTS, without, withoutAny, type Query } from './address';
import type { Named } from './row-types';
import { SHARED } from './words';

export interface FilterProps {
  query: Query;
  range: ResolvedRange | null;
  today: string;
  /** How many are on, the search box left out. */
  on: number;
  total: number;
  accounts: Named[];
  categories: CategoryLike[];
  /** Empty for a self-only member, whose list is always their own. */
  people: Named[];
  /** Ask in words, while the local AI can answer. */
  ask?: ReactNode;
}

/** One button for every filter. Each choice applies at once, so the list behind it is already the answer. */
export function FilterButton(props: FilterProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)} className={buttonClass('secondary')}>
        <FilterIcon aria-hidden="true" className="size-4" />
        Filter{props.on > 0 ? ` (${props.on})` : ''}
      </button>
      {open ? <FilterSheet {...props} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

const options = (words: Readonly<Record<string, string>>) =>
  Object.entries(words).map(([value, label]) => (
    <option key={value} value={value}>
      {label}
    </option>
  ));

function FilterSheet({ query, range, today, on, total, accounts, categories, people, ask, onClose }: FilterProps & { onClose: () => void }) {
  const router = useRouter();
  const [busy, startGoing] = useTransition();
  const go = (changes: Record<string, string | null>) => startGoing(() => router.push(addressOf(query, changes), { scroll: false }));

  // The preset shows at once; custom dates wait for both of them.
  const asked = range?.preset ?? '';
  const [preset, setPreset] = useState<string>(asked);
  const [seen, setSeen] = useState(asked);
  if (seen !== asked) {
    setSeen(asked);
    setPreset(asked);
  }
  const sort = `${query.sort ?? 'date'}:${query.dir ?? 'desc'}`;

  return (
    <Sheet
      sheetId="transaction-filter"
      title="Filter"
      onClose={onClose}
      footer={
        <div className="flex items-center justify-between gap-2">
          <button type="button" disabled={on === 0} onClick={() => go({ ...withoutAny(), q: query.q ?? null, by: query.by ?? null })} className={buttonClass('text')}>
            Clear
          </button>
          <button type="button" onClick={onClose} className={buttonClass('primary')}>
            {/* Read out as it changes: the list itself is behind the sheet. */}
            <span role="status">{busy ? 'Looking…' : `Show ${total.toLocaleString('en-CA')}`}</span>
          </button>
        </div>
      }
    >
      <div className="flex flex-col gap-4 p-4 sm:px-5">
        {ask}
        <Field label="Account">
          <select value={query.account ?? ''} onChange={(event) => go({ account: event.target.value })} className={selectClass}>
            <option value="">Any</option>
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Category">
          <select value={query.category ?? ''} onChange={(event) => go({ category: event.target.value, exact: null })} className={selectClass}>
            <option value="">Any</option>
            <option value="waiting">{NO_CATEGORY.waiting}</option>
            {query.category === 'uncategorized' ? <option value="uncategorized">{NO_CATEGORY.uncategorized}</option> : null}
            {categorySelectOptions(categories, { kind: 'filter' }).map((option) =>
              'options' in option ? (
                <optgroup key={option.label} label={option.label}>
                  {option.options.map((one) => (
                    <option key={one.value} value={one.value}>
                      {one.label}
                    </option>
                  ))}
                </optgroup>
              ) : (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ),
            )}
          </select>
        </Field>
        {people.length > 0 ? (
          <Field label="Person">
            <select value={query.person ?? ''} onChange={(event) => go({ person: event.target.value })} className={selectClass}>
              <option value="">Any</option>
              <option value="unattributed">{SHARED}</option>
              {people.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const dates = new FormData(event.currentTarget);
            go({ range: 'custom', from: String(dates.get('from') ?? ''), to: String(dates.get('to') ?? '') });
          }}
        >
          <Field label="Dates">
            <select
              value={preset}
              onChange={(event) => {
                setPreset(event.target.value);
                if (event.target.value !== 'custom') go({ ...without('dates'), range: event.target.value });
              }}
              className={selectClass}
            >
              <option value="">Any</option>
              {RANGE_PRESETS.map((one) => (
                <option key={one.id} value={one.id}>
                  {one.label}
                </option>
              ))}
            </select>
          </Field>
          {preset === 'custom' ? (
            <div className="flex flex-wrap items-end gap-2">
              <Field label="From" className="min-w-0 flex-1">
                <input type="date" name="from" required defaultValue={range?.from} max={today} className={inputClass} />
              </Field>
              <Field label="To" className="min-w-0 flex-1">
                <input type="date" name="to" required defaultValue={range?.to ?? today} className={inputClass} />
              </Field>
              <button type="submit" className={buttonClass('secondary')}>
                Use dates
              </button>
            </div>
          ) : null}
        </form>
        <Field label="Kind">
          <select
            value={kindOf(query) ?? (query.spend === '1' ? 'budget' : '')}
            onChange={(event) => go({ ...without('kind'), kind: event.target.value })}
            className={selectClass}
          >
            <option value="">Any</option>
            {options(KINDS)}
            {query.spend === '1' ? <option value="budget">Counts in the budget</option> : null}
          </select>
        </Field>
        <Field label="Filed by">
          <select value={filedByOf(query) ?? ''} onChange={(event) => go({ source: event.target.value })} className={selectClass}>
            <option value="">Any</option>
            {options(FILED_BY)}
          </select>
        </Field>
        {/* Anywhere wider, the headings sort. */}
        <Field label="Sort" className="sm:hidden">
          <select
            value={PHONE_SORTS.some((one) => one.value === sort) ? sort : ''}
            onChange={(event) => {
              const [by, direction] = event.target.value.split(':');
              go({ sort: by, dir: direction });
            }}
            className={selectClass}
          >
            {PHONE_SORTS.some((one) => one.value === sort) ? null : (
              <option value="" disabled>
                Another order
              </option>
            )}
            {PHONE_SORTS.map((one) => (
              <option key={one.value} value={one.value}>
                {one.label}
              </option>
            ))}
          </select>
        </Field>
      </div>
    </Sheet>
  );
}
