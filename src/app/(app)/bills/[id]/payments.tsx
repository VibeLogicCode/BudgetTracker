'use client';

import { useState } from 'react';
import Link from 'next/link';
import { buttonClass } from '@/components/ui/Button';
import { dayLabel } from '@/lib/dates';
import type { ItemLedgerRow } from '@/lib/loans';
import { formatCents } from '@/lib/money';
import { transactionsHref } from '@/lib/transaction-links';
import { unlinkLedgerTransactionAction } from '../item-actions';
import { ActionButton } from '@/components/ui/Said';

const FIRST_SHOWN = 6;

const ROW = 'grid grid-cols-[3.75rem_minmax(0,1fr)_auto] items-center gap-x-3 border-t border-line py-2.5 first:border-t-0 sm:grid-cols-[5rem_minmax(0,1fr)_auto_6.5rem]';

/** The transactions linked to a bill or a purchase. A loan has its history (history.tsx). */
export function Payments({
  itemId,
  rows,
  today,
  empty,
}: {
  itemId: number;
  rows: readonly ItemLedgerRow[];
  today: string;
  empty: string;
}) {
  const [all, setAll] = useState(false);
  if (rows.length === 0) return <p className="border-y border-line py-3 text-md text-muted">{empty}</p>;
  const shown = all ? rows : rows.slice(0, FIRST_SHOWN);
  return (
    <div className="flex flex-col gap-2">
      <ul className="border-y border-line">
        {shown.map((row) => {
          const amount = Math.abs(row.amountCents);
          const small = [
            row.accountName,
            row.source === 'rule' ? 'found by its name' : null,
            row.appliedCents === amount ? null : `${formatCents(row.appliedCents)} of it counted`,
          ].filter((part) => part !== null);
          return (
            <li key={row.txnId} className={ROW}>
              <span className="self-start pt-0.5 text-sm text-muted tabnum sm:self-center sm:pt-0">{dayLabel(row.date, today)}</span>
              <span className="min-w-0">
                <Link
                  href={transactionsHref({ range: null, person: null }, { kind: 'merchant', merchant: row.merchant })}
                  className="block text-md break-words text-ink underline-offset-3 hover:text-accent-text hover:underline"
                >
                  {row.merchant}
                </Link>
                <span className="block text-sm break-words text-muted">{small.join(', ')}</span>
              </span>
              <b className="tabnum text-right font-semibold text-ink sm:order-last">{formatCents(amount)}</b>
              <ActionButton
                action={unlinkLedgerTransactionAction}
                fields={{ itemId, txnId: row.txnId }}
                variant="text"
                className="col-start-2 -ml-2 justify-self-start sm:col-start-auto sm:ml-0"
                ariaLabel={`Unlink ${row.merchant}, ${dayLabel(row.date, today)}`}
              >
                Unlink
              </ActionButton>
            </li>
          );
        })}
      </ul>
      {rows.length <= FIRST_SHOWN ? null : (
        <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className={buttonClass('text', 'sm', '-ml-2 self-start')}>
          {all ? 'Show fewer' : `Show all ${rows.length}`}
        </button>
      )}
    </div>
  );
}
