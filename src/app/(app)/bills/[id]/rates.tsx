'use client';

import { dayLabel } from '@/lib/dates';
import { BASIS_LABELS } from '@/lib/loans/basis-labels';
import type { RateInForce } from '@/lib/loans/ledger';
import { yearlyRateWords } from '../words';
import { Part } from './section';

/** Every rate a loan has had, newest first. */
export function Rates({ rates, today }: { rates: readonly RateInForce[]; today: string }) {
  // One rate that never changed is already in the line under the figure.
  if (rates.length < 2) return null;
  return (
    <Part title="Rates">
      <ul className="border-y border-line">
        {[...rates].reverse().map((rate, index) => (
          <li key={`${rate.effectiveFrom}-${index}`} className="flex flex-wrap items-baseline gap-x-3 border-t border-line py-2.5 first:border-t-0">
            <span className="w-24 shrink-0 text-sm text-muted tabnum">{dayLabel(rate.effectiveFrom, today)}</span>
            <span className="font-semibold text-ink tabnum">{rate.basis === 'none' ? 'No interest' : yearlyRateWords(rate.rateBps, rate.basis)}</span>
            {rate.basis === 'none' ? null : <span className="min-w-0 text-sm text-muted">{BASIS_LABELS[rate.basis]}</span>}
          </li>
        ))}
      </ul>
    </Part>
  );
}
