// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { LoanLedger } from '@/app/(app)/bills/[id]/ledger';
import type { Ledger, LedgerRow } from '@/lib/loans/ledger';
import type { LoanDirection } from '@/lib/warranty/constants';

afterEach(cleanup);

const entry = (over: Partial<LedgerRow> & Pick<LedgerRow, 'kind' | 'date'>): LedgerRow => ({
  description: 'Engine words',
  paymentCents: null,
  interestCents: null,
  principalCents: null,
  balanceCents: 0,
  ...over,
});

/** $10,000 at 10% with $5,000 paid on the 15th, the example the engine's own tests use. */
const ROWS: LedgerRow[] = [
  entry({ kind: 'opening', date: '2026-07-01', balanceCents: 1_000_000 }),
  entry({ kind: 'payment', date: '2026-07-15', paymentCents: 500_000, balanceCents: 500_000 }),
  entry({
    kind: 'interest',
    date: '2026-08-01',
    interestCents: 6_048,
    balanceCents: 506_048,
    detail: { rateBps: 1000, basis: 'apr_monthly', averageDailyBalanceCents: 725_806, daysCounted: 31, cycleDays: 31, paidToInterestCents: 6_048 },
  }),
  entry({ kind: 'accrued', date: '2026-08-18', interestCents: 2_312, balanceCents: 508_360 }),
];

const ledger = (rows: LedgerRow[] = ROWS): Ledger => ({
  rows,
  duePostings: [],
  dueAdjustment: null,
  recutFromPeriodStart: null,
  postedBalanceCents: 506_048,
  accruedCents: 2_312,
  owingCents: 508_360,
  interestThisPeriodCents: 4_217,
  interestPaidToDateCents: 6_048,
  interestPostedSinceStartCents: 6_048,
  principalPaidToDateCents: 493_952,
  yearAtThisBalanceCents: 50_605,
});
const long = ledger(
  Array.from({ length: 250 }, (_, index) =>
    entry({ kind: 'payment', date: `2026-01-${String((index % 28) + 1).padStart(2, '0')}`, paymentCents: 1_000 + index, balanceCents: 1_000_000 - index }),
  ),
);

const show = (value = ledger(), over: { direction?: LoanDirection; interestFree?: boolean } = {}) =>
  render(<LoanLedger itemId={7} ledger={value} direction={over.direction ?? 'owed'} interestFree={over.interestFree ?? false} today="2026-08-18" />);
const textOf = (element: Element | null | undefined) => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
const dialog = () => screen.getByRole('dialog');
const rows = (inside: HTMLElement) => within(within(inside).getByRole('table')).getAllByRole('row').slice(1);
const openAll = () => fireEvent.click(screen.getByRole('button', { name: 'Show every entry' }));
const press = (name: string) => fireEvent.click(within(dialog()).getByRole('button', { name }));

describe('how the balance was worked out', () => {
  it('has a line for each month, newest first, with its payments folded in', () => {
    const { container } = show();
    expect(rows(container).map(textOf)).toEqual(['So far23.125,083.60', 'Jul 1 to Aug 15,000.0060.485,060.48']);
    expect(container.querySelector('[title]')).toBeNull();
  });

  it('talks of no interest on a loan that charges none', () => {
    const { container } = show(ledger(), { interestFree: true });
    expect(textOf(container)).toContain('No interest is charged');
    expect(screen.queryByText('Interest this month')).toBeNull();
  });

  it('downloads the entries of this loan', () => {
    show();
    expect(screen.getByRole('link', { name: 'Download as a spreadsheet' }).getAttribute('href')).toBe('/api/loans/7/ledger.csv');
  });
});

describe('every entry', () => {
  it('opens in a dialog, one table, with a name on every figure for a phone', () => {
    show();
    openAll();
    expect(rows(dialog())).toHaveLength(4);
    expect([...rows(dialog())[1]!.querySelectorAll('td')].map((cell) => cell.dataset.label)).toEqual([
      'Date',
      'What happened',
      'Payment',
      'Interest',
      'Off the loan',
      'Balance',
    ]);
    expect(textOf(dialog())).toContain('4 entries');
    expect(within(dialog()).queryByRole('button', { name: 'Next page' })).toBeNull();
  });

  it('opens on the newest page, and keeps both page buttons', () => {
    show(long);
    openAll();
    expect(rows(dialog())).toHaveLength(25);
    expect(textOf(dialog())).toContain('Page 10 of 10, 250 entries');
    expect(textOf(rows(dialog()).at(-1))).toContain('12.49');
    expect((within(dialog()).getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true);
    press('Previous page');
    expect(textOf(rows(dialog()).at(-1))).toContain('12.24');
  });

  it('never stays on a page that grouping took away', () => {
    show(long);
    openAll();
    press('Previous page');
    press('By month');
    expect(within(dialog()).queryByRole('button', { name: 'Previous page' })).toBeNull();
  });

  it('shows the working behind a charge, and offers none where there is none', () => {
    show();
    openAll();
    const [opening, , interest] = rows(dialog());
    expect(within(opening!).queryByRole('button')).toBeNull();
    fireEvent.click(within(interest!).getByRole('button'));
    expect(textOf(dialog())).toContain('On an average balance of $7,258.06 over 31 days.');
  });

  it('closes on Escape', () => {
    show();
    openAll();
    fireEvent.keyDown(dialog(), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
