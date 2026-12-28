'use client';

import { useState } from 'react';
import { buttonClass } from '@/components/ui/Button';
import type { BillRow } from '@/lib/bills-list';
import { formatCents } from '@/lib/money';
import { BillMarkButton } from './mark-buttons';

const FIRST_SHOWN = 3;

/** Charges that come back but vary, or come once a year. Nothing is counted until somebody answers. */
export function BillQuestions({ rows }: { rows: readonly BillRow[] }) {
  const [all, setAll] = useState(false);
  const asked = rows.filter((row) => row.merchant !== null);
  if (asked.length === 0) return null;
  const shown = all ? asked : asked.slice(0, FIRST_SHOWN);
  return (
    <section aria-label="Is it a bill?" className="flex flex-col gap-1">
      <ul className="border-y border-line">
        {shown.map((row, index) => (
          <li key={row.id} className="flex flex-wrap items-center gap-x-3.5 gap-y-2 border-t border-line py-3 first:border-t-0">
            <span className="min-w-0 flex-[1_1_16rem]">
              <b className="block font-semibold break-words text-ink">Is {row.name} a bill?</b>
              <span className="block text-sm text-muted">
                {why(row)} Last time {formatCents(row.amountCents)}.
              </span>
            </span>
            <span className="flex gap-2">
              <BillMarkButton merchant={row.merchant as string} name={row.name} mark="not_recurring" variant="secondary" />
              {/* One filled button on the screen: the next question's. */}
              <BillMarkButton merchant={row.merchant as string} name={row.name} mark="recurring" variant={index === 0 ? 'primary' : 'secondary'} />
            </span>
          </li>
        ))}
      </ul>
      {asked.length <= FIRST_SHOWN ? null : (
        <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className={buttonClass('text', 'sm', '-ml-2 self-start')}>
          {all ? 'Show fewer' : `Ask me about ${asked.length - FIRST_SHOWN} more`}
        </button>
      )}
    </section>
  );
}

function why(row: BillRow): string {
  if (row.cadence === 'monthly') return 'It comes back every month, but the amount changes.';
  return row.cadence === 'yearly' ? 'It comes back once a year.' : 'It has come back more than once.';
}
