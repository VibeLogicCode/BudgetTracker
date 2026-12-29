'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { buttonClass } from '@/components/ui/Button';
import { dayLabel } from '@/lib/dates';
import type { ItemLedgerRow } from '@/lib/loans';
import type { LoanPaymentLine } from '@/lib/loans/payment-split';
import { formatCents, wholeDollars } from '@/lib/money';
import { transactionsHref } from '@/lib/transaction-links';
import { isLoanRepayment, type LoanDirection } from '@/lib/warranty/constants';
import { unlinkLedgerTransactionAction } from '../item-actions';
import { ActionButton } from '@/components/ui/Said';

const FIRST_SHOWN = 6;

const ROW = 'grid grid-cols-[3.75rem_minmax(0,1fr)_auto] items-center gap-x-3 border-t border-line py-2.5 first:border-t-0 sm:grid-cols-[5rem_minmax(0,1fr)_auto_6.5rem]';

/** What each linked transaction did. A loan's say how much was interest; anything else has no split. */
export function Payments({
  itemId,
  rows,
  loan,
  today,
  empty,
  emptyAction,
}: {
  itemId: number;
  rows: readonly (ItemLedgerRow | LoanPaymentLine)[];
  /** Which way the loan points, for a loan. */
  loan?: LoanDirection;
  today: string;
  empty: string;
  /** The likeliest way to fill it, beside those words. */
  emptyAction?: ReactNode;
}) {
  const [all, setAll] = useState(false);
  if (rows.length === 0) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-y border-line py-3">
        <p className="text-md text-muted">{empty}</p>
        {emptyAction}
      </div>
    );
  }
  const shown = all ? rows : rows.slice(0, FIRST_SHOWN);
  return (
    <div className="flex flex-col gap-2">
      <ul className="border-y border-line">
        {shown.map((row) => {
          const amount = Math.abs(row.amountCents);
          const store = (
            <Link
              href={transactionsHref({ range: null, person: null }, { kind: 'merchant', merchant: row.merchant })}
              className="underline-offset-3 hover:text-accent-text hover:underline"
            >
              {row.merchant}
            </Link>
          );
          const split = loan === undefined ? null : splitWords(row, loan);
          const small = [
            row.accountName,
            row.source === 'rule' ? 'found by its name' : null,
            row.appliedCents === amount ? null : `${formatCents(row.appliedCents)} of it counted`,
          ].filter((part) => part !== null);
          return (
            <li key={row.txnId} className={ROW}>
              <span className="self-start pt-0.5 text-sm text-muted tabnum sm:self-center sm:pt-0">{dayLabel(row.date, today)}</span>
              <span className="min-w-0">
                <span className="block text-md break-words text-ink">{split ?? store}</span>
                <span className="block text-sm break-words text-muted">
                  {split === null ? null : <>{store}, </>}
                  {small.join(', ')}
                </span>
              </span>
              <b className="tabnum text-right font-semibold text-ink sm:order-last">
                {loan !== undefined && !isLoanRepayment(loan, row.amountCents) ? '+' : ''}
                {formatCents(amount)}{' '}
                {/* Only part of this transaction is on the loan. */}
                {Math.abs(row.wholeCents) === amount ? null : <span className="block text-sm font-normal text-muted">of {formatCents(Math.abs(row.wholeCents))}</span>}
              </b>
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

/** "$1,398 interest, $747 off the loan", or null where the interest was not being worked out. */
function splitWords(row: ItemLedgerRow | LoanPaymentLine, loan: LoanDirection): string | null {
  if (!isLoanRepayment(loan, row.amountCents)) return loan === 'lent' ? 'Lent out' : 'Added to the loan';
  if (!('interestCents' in row) || row.interestCents === null || row.principalCents === null) return null;
  if (row.interestCents === 0) return `${wholeDollars(row.principalCents)} off the loan`;
  return `${wholeDollars(row.interestCents)} interest, ${wholeDollars(row.principalCents)} off the loan`;
}
