'use client';

import { dayLabel } from '@/lib/dates';
import type { LoanAnchor } from '@/lib/loans';
import { BASIS_LABELS } from '@/lib/loans/basis-labels';
import type { RateInForce } from '@/lib/loans/ledger';
import { formatCents } from '@/lib/money';
import { retractLoanAnchorAction } from '../item-actions';
import { ActionButton } from '@/components/ui/Said';
import { rateWords } from '../words';
import { Part } from './section';

/** Every balance a person has given this loan, newest first, and how far the estimate was out each time. */
export function Balances({ itemId, balances, today }: { itemId: number; balances: readonly LoanAnchor[]; today: string }) {
  if (balances.length === 0) return null;
  return (
    <Part title="Balances from statements">
      <ul className="border-y border-line">
        {[...balances].reverse().map((balance) => {
          const withdrawn = balance.retractedAt !== null;
          return (
            <li
              key={balance.id}
              className="grid grid-cols-[3.75rem_minmax(0,1fr)_auto] items-center gap-x-3 border-t border-line py-2 first:border-t-0 sm:grid-cols-[6rem_minmax(0,1fr)_auto_7.5rem]"
            >
              <span className="self-start pt-0.5 text-sm text-muted tabnum sm:self-center sm:pt-0">{dayLabel(balance.asOfDate, today)}</span>
              <span className="min-w-0 text-sm break-words text-muted">{balanceWords(balance)}</span>
              <span className={`tabnum text-right font-semibold sm:order-last ${withdrawn ? 'text-muted line-through' : 'text-ink'}`}>
                {formatCents(balance.balanceCents)}
              </span>
              {withdrawn ? (
                <span className="col-start-2 text-sm text-muted sm:col-start-auto">Withdrawn</span>
              ) : (
                <ActionButton
                  action={retractLoanAnchorAction}
                  fields={{ itemId, anchorId: balance.id }}
                  variant="text"
                  className="col-start-2 -ml-2 justify-self-start sm:col-start-auto sm:ml-0"
                  ariaLabel={`Withdraw the balance of ${dayLabel(balance.asOfDate, today)}`}
                >
                  Withdraw
                </ActionButton>
              )}
            </li>
          );
        })}
      </ul>
    </Part>
  );
}

function balanceWords(balance: LoanAnchor): string {
  const gap = balance.differenceCents;
  const words = [
    balance.prefilledFrom === null ? null : 'Read from a file.',
    gap === null ? null : gap === 0 ? 'The estimate was right.' : `The estimate was ${formatCents(Math.abs(gap))} too ${gap > 0 ? 'low' : 'high'}.`,
    balance.statedInterestCents === null ? null : `${formatCents(balance.statedInterestCents)} interest on the statement.`,
    balance.note,
  ].filter((part) => part !== null);
  return words.length === 0 ? 'Typed in.' : words.join(' ');
}

export function Rates({ rates, today }: { rates: readonly RateInForce[]; today: string }) {
  // One rate that never changed is already in the line under the figure.
  if (rates.length < 2) return null;
  return (
    <Part title="Rates">
      <ul className="border-y border-line">
        {[...rates].reverse().map((rate, index) => (
          <li key={`${rate.effectiveFrom}-${index}`} className="flex flex-wrap items-baseline gap-x-3 border-t border-line py-2.5 first:border-t-0">
            <span className="w-24 shrink-0 text-sm text-muted tabnum">{dayLabel(rate.effectiveFrom, today)}</span>
            <span className="font-semibold text-ink tabnum">{rateWords(rate.rateBps)}</span>
            <span className="min-w-0 text-sm text-muted">{BASIS_LABELS[rate.basis]}</span>
          </li>
        ))}
      </ul>
    </Part>
  );
}
