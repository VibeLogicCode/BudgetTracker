'use client';

import { useEffect, useState } from 'react';
import { buttonClass } from '@/components/ui/Button';
import { dayLabel } from '@/lib/dates';
import { formatCents } from '@/lib/money';
import { categoryTransactionsAction, type CategoryPanelRow } from './category-transactions-action';
import type { BudgetOf } from './lines';

export type OpenPurchase = Pick<CategoryPanelRow, 'id' | 'merchant'>;

const FIRST = 10;

/** Read again for every category the row adds up, as one list, newest first. */
async function readPurchases(of: BudgetOf, categoryIds: number[]): Promise<CategoryPanelRow[] | string> {
  try {
    const lists = await Promise.all(categoryIds.map((categoryId) => categoryTransactionsAction({ ...of, categoryId })));
    const rows: CategoryPanelRow[] = [];
    for (const list of lists) {
      if ('error' in list) return list.error;
      rows.push(...list.rows);
    }
    return rows.sort((a, b) => (a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1));
  } catch {
    return 'Could not load these. The app may be busy.';
  }
}

/** The purchases behind one row's figure. Each opens beside the list. */
export function Purchases({
  of,
  name,
  categoryIds,
  spentCents,
  opened,
  onOpen,
  round,
}: {
  of: BudgetOf;
  name: string;
  categoryIds: number[];
  /** A different figure means different purchases. */
  spentCents: number;
  opened: OpenPurchase | null;
  onOpen: (purchase: OpenPurchase) => void;
  round: number;
}) {
  const [rows, setRows] = useState<CategoryPanelRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [again, setAgain] = useState(0);
  const { scope, userId, month } = of;
  const ids = categoryIds.join(',');

  useEffect(() => {
    let gone = false;
    void readPurchases({ scope, userId, month }, ids.split(',').map(Number)).then((read) => {
      if (gone) return;
      setError(typeof read === 'string' ? read : null);
      if (typeof read !== 'string') setRows(read);
    });
    return () => {
      gone = true;
    };
  }, [scope, userId, month, ids, spentCents, round, again]);

  if (error !== null) {
    return (
      <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-negative">
        {error}
        <button type="button" onClick={() => setAgain(again + 1)} className={buttonClass('text', 'sm')}>
          Try again
        </button>
      </p>
    );
  }
  if (rows === null) {
    return (
      <p role="status" className="py-1.5 text-sm text-muted">
        Loading…
      </p>
    );
  }
  if (rows.length === 0) return <p className="py-1.5 text-sm text-muted">Nothing spent this month.</p>;

  const shown = all ? rows : rows.slice(0, FIRST);
  return (
    <>
      <ul aria-label={`${name} this month`}>
        {shown.map((row) => (
          <li key={`${row.id}-${row.splitId ?? ''}`} className="border-t border-block-line first:border-t-0">
            <button
              type="button"
              onClick={() => onOpen({ id: row.id, merchant: row.merchant })}
              aria-current={opened?.id === row.id ? 'true' : undefined}
              className={`flex min-h-11 w-full items-center gap-3 rounded-xs px-2 text-left text-sm hover:bg-block-bar sm:min-h-9 ${opened?.id === row.id ? 'bg-block-bar' : ''}`}
            >
              <span className="w-12 shrink-0 text-muted tabnum">{dayLabel(row.date, row.date)}</span>
              <span className="min-w-0 flex-1 truncate">
                {row.merchant}
                {row.splitId === null ? null : (
                  <span className="text-muted">, {row.onLoanInPart ? `part of ${formatCents(Math.abs(row.parentAmountCents))}` : 'part of a split'}</span>
                )}
              </span>
              <span className="shrink-0 text-right tabnum">{formatCents(row.amountCents, { showSign: true }).replace('-', '−')}</span>
            </button>
          </li>
        ))}
      </ul>
      {rows.length > shown.length ? (
        <button type="button" onClick={() => setAll(true)} className={buttonClass('text', 'sm')}>
          Show all {rows.length}
        </button>
      ) : null}
    </>
  );
}
