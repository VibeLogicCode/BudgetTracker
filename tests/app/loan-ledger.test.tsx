// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { LoanLedger } from '@/app/(app)/bills/[id]/ledger';
import type { Ledger, LedgerDay, LedgerRow } from '@/lib/loans/ledger';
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

const day = (over: Partial<LedgerDay> & Pick<LedgerDay, 'date'>): LedgerDay => ({
  paymentCents: null,
  advanceCents: null,
  addedCents: null,
  interestCents: 0,
  unpostedCents: 0,
  balanceCents: 0,
  ...over,
});
const DAYS: LedgerDay[] = [
  day({ date: '2026-08-01', addedCents: 6_048, interestCents: 136, unpostedCents: 136, balanceCents: 506_048 }),
  day({ date: '2026-08-02', advanceCents: 20_000, interestCents: 141, unpostedCents: 277, balanceCents: 526_048 }),
  day({ date: '2026-08-03', paymentCents: 20_000, interestCents: 136, unpostedCents: 413, balanceCents: 506_048 }),
  day({ date: '2026-08-04', interestCents: null, unpostedCents: 413, balanceCents: 506_048 }),
];

const ledger = (rows: LedgerRow[] = ROWS, days: LedgerDay[] = DAYS): Ledger => ({
  rows,
  days,
  nextPostingDate: '2026-09-01',
  expectedPostingCents: 4_301,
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
    expect(screen.queryByText(/will be added/i)).toBeNull();
  });

  it('says what will be added next, and when', () => {
    show();
    expect(textOf(screen.getByText('Will be added on Sep 1').parentElement)).toBe('Will be added on Sep 1$43.01');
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

  it('has a line for each day, with what it cost and what is unposted by then', () => {
    show();
    openAll();
    press('By day');
    expect(within(dialog()).getByRole('button', { name: 'By day' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(dialog()).getAllByRole('columnheader').map(textOf)).toEqual(['Date', 'Interest', 'Unposted', 'Balance']);
    expect(rows(dialog()).map((row) => [...row.querySelectorAll('td')].map(textOf))).toEqual([
      ['Aug 1Interest added $60.48', '1.36', '1.36', '5,060.48'],
      ['Aug 2Advance $200.00', '1.41', '2.77', '5,260.48'],
      ['Aug 3Payment $200.00', '1.36', '4.13', '5,060.48'],
      ['Aug 4', '', '4.13', '5,060.48'],
    ]);
    // A year of days has to stay one line each on a phone, not a card each.
    expect(within(dialog()).getByRole('table').className).not.toContain('data-table--stack');
    expect(textOf(dialog())).toContain('4 days');
    expect(textOf(dialog())).toContain('Today is counted once it is over.');
    press('One by one');
    expect(rows(dialog())).toHaveLength(4);
    expect(textOf(dialog())).toContain('4 entries');
  });

  it('reads the other way round for money lent out', () => {
    show(ledger(), { direction: 'lent' });
    openAll();
    press('By day');
    expect(textOf(rows(dialog())[1])).toContain('Lent out $200.00');
    expect(textOf(rows(dialog())[2])).toContain('They paid $200.00');
  });

  it('opens on a full page of the latest days, whatever is left over for the first one', () => {
    const many = Array.from({ length: 28 }, (_, index) => day({ date: `2026-07-${String(index + 1).padStart(2, '0')}`, balanceCents: 1_000 }));
    show(ledger(ROWS, many));
    openAll();
    press('By day');
    expect(textOf(dialog())).toContain('Page 2 of 2, 28 days');
    expect(rows(dialog()).map((row) => textOf(row.querySelector('td'))).filter((_, index, all) => index === 0 || index === all.length - 1)).toEqual(['Jul 4', 'Jul 28']);
    press('Previous page');
    expect(rows(dialog()).map((row) => textOf(row.querySelector('td')))).toEqual(['Jul 1', 'Jul 2', 'Jul 3']);
  });

  it('offers no days on a loan that has none', () => {
    show(ledger(ROWS, []));
    openAll();
    expect(within(dialog()).queryByRole('button', { name: 'By day' })).toBeNull();
  });

  it('closes on Escape', () => {
    show();
    openAll();
    fireEvent.keyDown(dialog(), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
