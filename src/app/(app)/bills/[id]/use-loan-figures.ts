'use client';

import { useEffect, useState } from 'react';
import type { DayFigure, PaymentPreview } from '@/lib/loans';

/** What /api/loans/[id]/estimate answers: the loan on a day, and what a payment of that day would do. */
export interface LoanFigures extends DayFigure {
  asOf: string;
  /** Null on a loan without a balance, and not there when no payment was asked about. */
  preview?: PaymentPreview | null;
}

/**
 * Asks while somebody fills a form in, a moment after the last key. Null `query` means there is nothing to
 * ask yet. The answer only ever explains what the form will do, so one that never comes changes nothing.
 */
export function useLoanFigures(itemId: number, query: string | null): LoanFigures | null {
  const [answer, setAnswer] = useState<LoanFigures | null>(null);
  useEffect(() => {
    if (query === null) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const response = await fetch(`/api/loans/${itemId}/estimate?${query}`);
          const body = response.ok ? ((await response.json()) as LoanFigures) : null;
          if (!cancelled) setAnswer(body);
        } catch {
          if (!cancelled) setAnswer(null);
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [itemId, query]);
  return query === null ? null : answer;
}
