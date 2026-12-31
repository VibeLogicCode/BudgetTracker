import { describe, expect, it } from 'vitest';
import { buildHistory, buildLedger, type HistoryInput, type LedgerInput } from '@/lib/loans/ledger';

/** $2,000.00 lent on Dec 10 at 6% a year worked out daily, added on the 1st. */
const daily = (over: Partial<LedgerInput> = {}): LedgerInput => ({
  startDate: '2026-12-10',
  startBalanceCents: 200_000,
  principalCents: null,
  postingDay: 1,
  rateHistory: [{ effectiveFrom: '2026-12-10', rateBps: 600, basis: 'apr_daily' }],
  movements: [],
  stored: [],
  today: '2026-12-30',
  ...over,
});

describe('paying off a loan', () => {
  // 20 days x 2,000.00 x 6% / 365 = 6.58
  it('takes what is owed today, interest so far included, and closes the loan', () => {
    const ledger = buildLedger(daily({ movements: [{ id: 7, date: '2026-12-30', amountCents: -200_658 }] }));
    expect(ledger.applied.get(7)).toBe(200_658);
    expect(ledger.owingCents).toBe(0);
    expect(ledger.postedBalanceCents).toBe(0);
    expect(ledger.expectedPostingCents).toBe(0);
    expect(ledger.rows.map((row) => [row.date, row.kind, row.balanceCents])).toEqual([
      ['2026-12-10', 'opening', 200_000],
      ['2026-12-30', 'interest', 200_658],
      ['2026-12-30', 'payment', 0],
    ]);
    expect(ledger.rows[2]!.detail?.paidToInterestCents).toBe(658);
  });

  it('adds nothing on the posting day after', () => {
    const ledger = buildLedger(daily({ movements: [{ id: 7, date: '2026-12-30', amountCents: -200_658 }], today: '2027-03-02' }));
    expect(ledger.owingCents).toBe(0);
    expect(ledger.rows.filter((row) => row.kind === 'interest')).toHaveLength(1);
    expect(ledger.interestPaidToDateCents).toBe(658);
    expect(ledger.principalPaidToDateCents).toBe(200_000);
  });

  it('takes no more than that from a larger payment', () => {
    const ledger = buildLedger(daily({ movements: [{ id: 7, date: '2026-12-30', amountCents: -250_000 }] }));
    expect(ledger.applied.get(7)).toBe(200_658);
    expect(ledger.owingCents).toBe(0);
  });

  it('leaves the rest of the interest when a payment covers only some of it', () => {
    const ledger = buildLedger(daily({ movements: [{ id: 7, date: '2026-12-30', amountCents: -200_300 }] }));
    expect(ledger.owingCents).toBe(358);
    expect(ledger.postedBalanceCents).toBe(0);
    expect(ledger.accruedCents).toBe(358);
    expect(ledger.expectedPostingCents).toBe(358);
  });

  it('starts again cleanly when more is lent after it', () => {
    const ledger = buildLedger(
      daily({
        movements: [
          { id: 7, date: '2026-12-20', amountCents: -300_000 },
          { id: 8, date: '2026-12-25', amountCents: 50_000 },
        ],
      }),
    );
    // 5 days x 500.00 x 6% / 365 = 0.41
    expect(ledger.postedBalanceCents).toBe(50_000);
    expect(ledger.accruedCents).toBe(41);
    expect(ledger.owingCents).toBe(50_041);
  });

  it('puts money lent before money paid back on the same day, whichever was linked first', () => {
    const ledger = buildLedger(
      daily({
        startBalanceCents: 0,
        movements: [
          { id: 1, date: '2026-12-12', amountCents: -5_000 },
          { id: 2, date: '2026-12-12', amountCents: 5_000 },
        ],
      }),
    );
    expect(ledger.applied.get(1)).toBe(5_000);
    expect(ledger.owingCents).toBe(0);
  });
});

describe('interest on the original amount', () => {
  const flat = (over: Partial<LedgerInput>) =>
    daily({ startDate: '2026-10-01', principalCents: 50_000, startBalanceCents: 50_000, rateHistory: [{ effectiveFrom: '2026-10-01', rateBps: 1_200, basis: 'simple_on_principal' }], ...over });

  it('stays the same while anything is owed', () => {
    const ledger = buildLedger(flat({ movements: [{ date: '2026-10-05', amountCents: -40_000 }] }));
    expect(ledger.rows.filter((row) => row.kind === 'interest').map((row) => row.interestCents)).toEqual([500, 500]);
  });

  it('stops when the loan is paid off', () => {
    const ledger = buildLedger(flat({ movements: [{ id: 1, date: '2026-11-01', amountCents: -50_500 }] }));
    expect(ledger.applied.get(1)).toBe(50_500);
    expect(ledger.owingCents).toBe(0);
    expect(ledger.expectedPostingCents).toBe(0);
    expect(ledger.yearAtThisBalanceCents).toBe(0);
  });
});

describe('what is written down follows the facts', () => {
  const first = buildLedger(daily({ startDate: '2026-10-01', today: '2026-12-05', rateHistory: [{ effectiveFrom: '2026-10-01', rateBps: 600, basis: 'apr_daily' }] }));

  it('is redone from the first month a rate change reaches, with no correction line', () => {
    const later = buildLedger(
      daily({
        startDate: '2026-10-01',
        today: '2026-12-05',
        rateHistory: [
          { effectiveFrom: '2026-10-01', rateBps: 600, basis: 'apr_daily' },
          { effectiveFrom: '2026-11-15', rateBps: 300, basis: 'apr_daily' },
        ],
        stored: first.duePostings,
      }),
    );
    expect(later.recutFromPeriodStart).toBe('2026-11-01');
    expect(later.rows.map((row) => row.kind)).toEqual(['opening', 'interest', 'interest', 'accrued']);
    // The working under a line gives the figure on it.
    const november = later.rows[2]!;
    expect(november.interestCents).toBeLessThan(first.rows[2]!.interestCents!);
  });

  it('is redone when an old correction is still stored', () => {
    const correction = { ...first.duePostings[1]!, kind: 'adjustment' as const, periodEnd: '2026-12-03', interestCents: -12 };
    expect(buildLedger(daily({ startDate: '2026-10-01', today: '2026-12-05', rateHistory: [{ effectiveFrom: '2026-10-01', rateBps: 600, basis: 'apr_daily' }], stored: [...first.duePostings, correction] })).recutFromPeriodStart).toBe('2026-11-01');
  });

  it('is redone when interest is added on another day than it was', () => {
    expect(buildLedger(daily({ startDate: '2026-10-01', postingDay: 15, today: '2026-12-05', rateHistory: [{ effectiveFrom: '2026-10-01', rateBps: 600, basis: 'apr_daily' }], stored: first.duePostings })).recutFromPeriodStart).toBe('2026-10-01');
  });
});

describe('a checked balance is a line in the history', () => {
  const history = (over: Partial<HistoryInput> = {}): HistoryInput => ({
    checks: [
      { date: '2026-10-01', balanceCents: 100_000, leavesOutInterest: false },
      { date: '2026-12-16', balanceCents: 90_000, leavesOutInterest: false },
    ],
    principalCents: null,
    postingDay: 1,
    rateHistory: [{ effectiveFrom: '2026-10-01', rateBps: 1_200, basis: 'apr_monthly' }],
    movements: [
      { id: 1, date: '2026-10-20', amountCents: -12_000, after: false },
      { id: 2, date: '2026-12-20', amountCents: -5_000, after: false },
    ],
    today: '2026-12-30',
    ...over,
  });

  it('keeps everything before it, and says how far out the app was', () => {
    const all = buildHistory(history());
    expect(all.rows.map((row) => row.kind)).toEqual(['opening', 'payment', 'interest', 'interest', 'interest', 'checked', 'payment', 'accrued']);
    const checked = all.rows[5]!;
    expect(checked.balanceCents).toBe(90_000);
    expect(all.rows[4]!.balanceCents + checked.changeCents!).toBe(90_000);
    expect(all.applied.get(1)).toBe(12_000);
    expect(all.applied.get(2)).toBe(5_000);
  });

  it('owes exactly what the newest check and what came after it say', () => {
    const all = buildHistory(history());
    const alone = buildLedger({ startDate: '2026-12-16', startBalanceCents: 90_000, principalCents: null, postingDay: 1, rateHistory: history().rateHistory, movements: [{ id: 2, date: '2026-12-20', amountCents: -5_000 }], stored: [], today: '2026-12-30' });
    expect(all.owingCents).toBe(alone.owingCents);
    expect(all.expectedPostingCents).toBe(alone.expectedPostingCents);
  });

  it('goes on counting the interest paid', () => {
    const all = buildHistory(history({ movements: [{ id: 1, date: '2026-11-20', amountCents: -12_000, after: false }] }));
    // October's 10.00 was on the loan when the November payment came.
    expect(all.interestPaidToDateCents).toBe(1_000);
    expect(all.principalPaidToDateCents).toBe(11_000);
  });

  it('keeps the interest so far running when the balance typed leaves it out', () => {
    const kept = buildHistory(history({ checks: [{ date: '2026-10-01', balanceCents: 100_000, leavesOutInterest: false }, { date: '2026-12-16', balanceCents: 90_000, leavesOutInterest: true }], movements: [] }));
    const lost = buildHistory(history({ movements: [] }));
    // Fifteen days of December on 1,020.10 at 1% a month: 4.94, added with the rest on Jan 1.
    expect(kept.expectedPostingCents - lost.expectedPostingCents).toBe(494);
    expect(kept.rows.find((row) => row.kind === 'checked')!.changeCents).toBe(90_000 - 102_010);
  });

  it('counts a payment made on the day of a balance only when it came after it', () => {
    const on = (after: boolean) => buildHistory(history({ checks: [{ date: '2026-12-30', balanceCents: 80_000, leavesOutInterest: false }], movements: [{ id: 3, date: '2026-12-30', amountCents: -10_000, after }] }));
    expect(on(true).owingCents).toBe(70_000);
    expect(on(false).owingCents).toBe(80_000);
    expect(on(false).earlier.map((row) => row.id)).toEqual([3]);
  });

  it('lists the days through a check without a gap or a repeat', () => {
    const days = buildHistory(history(), { days: true }).days.map((day) => day.date);
    expect(new Set(days).size).toBe(days.length);
    expect(days[0]).toBe('2026-10-01');
    expect(days.at(-1)).toBe('2026-12-30');
    expect(days).toContain('2026-12-16');
  });

  it('adds each month up to the balance at its end, a check inside it included', () => {
    for (const leavesOutInterest of [true, false]) {
      const all = buildHistory(history({ checks: [{ date: '2026-10-01', balanceCents: 100_000, leavesOutInterest: false }, { date: '2026-12-16', balanceCents: 90_000, leavesOutInterest }] }));
      expect(all.months.map((month) => [month.from, month.to, month.open])).toEqual([
        ['2026-10-01', '2026-11-01', false],
        ['2026-11-01', '2026-12-01', false],
        ['2026-12-01', '2026-12-30', true],
      ]);
      let balance = 100_000;
      for (const month of all.months) {
        balance += month.advancedCents - month.paidCents + month.interestCents + month.checkedCents;
        expect(month.balanceCents).toBe(balance);
      }
    }
  });

  it('adds the days up to the same balances', () => {
    for (const leavesOutInterest of [true, false]) {
      const all = buildHistory(history({ checks: [{ date: '2026-10-01', balanceCents: 100_000, leavesOutInterest: false }, { date: '2026-12-16', balanceCents: 90_000, leavesOutInterest }] }), { days: true });
      let balance = 100_000;
      for (const day of all.days) {
        balance += (day.advanceCents ?? 0) - (day.paymentCents ?? 0) + (day.addedCents ?? 0) + (day.checkedCents ?? 0);
        expect([day.date, day.balanceCents]).toEqual([day.date, balance]);
      }
    }
  });

  it('works for a loan with no interest', () => {
    const all = buildHistory(history({ rateHistory: [], movements: [{ id: 1, date: '2026-10-20', amountCents: -10_000, after: false }] }));
    expect(all.rows.map((row) => row.kind)).toEqual(['opening', 'payment', 'checked']);
    expect(all.owingCents).toBe(90_000);
  });
});
