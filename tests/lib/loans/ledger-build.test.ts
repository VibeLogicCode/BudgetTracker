import { describe, it, expect } from 'vitest';
import { buildLedger, LedgerRangeError, type LedgerInput, type StoredPosting } from '@/lib/loans/ledger';

/**
 * The whole ledger, from facts (ledger spec §6–§7).
 *
 * The A8 worked example is the owner's own loan: $10,000 at 10%, borrowed 1 July, looked at on
 * 18 September. Every figure in the first table below is pinned here, and the second table (the
 * same loan with $5,000 paid on the 15th) is pinned in the payment test.
 */
const base: LedgerInput = {
  startDate: '2026-07-01',
  startBalanceCents: 1_000_000,
  principalCents: 1_000_000,
  postingDay: 1,
  rateHistory: [{ effectiveFrom: '2026-07-01', rateBps: 1000, basis: 'apr_monthly' }],
  movements: [],
  stored: [],
  today: '2026-09-18',
};

describe('buildLedger: the worked example (A8)', () => {
  it('finds two periods due and the accrual since', () => {
    const ledger = buildLedger(base);
    expect(ledger.duePostings.map((posting) => [posting.periodEnd, posting.interestCents, posting.closingCents])).toEqual([
      ['2026-08-01', 8_333, 1_008_333],
      ['2026-09-01', 8_403, 1_016_736],
    ]);
    expect(ledger.postedBalanceCents).toBe(1_016_736);
    expect(ledger.accruedCents).toBe(4_801);
    expect(ledger.owingCents).toBe(1_021_537);
  });

  it('lays the rows out oldest first, ending on the accrued line', () => {
    const ledger = buildLedger(base);
    expect(ledger.rows.map((row) => [row.kind, row.date, row.balanceCents])).toEqual([
      ['opening', '2026-07-01', 1_000_000],
      ['interest', '2026-08-01', 1_008_333],
      ['interest', '2026-09-01', 1_016_736],
      ['accrued', '2026-09-18', 1_021_537],
    ]);
  });

  it('reports a year at this balance', () => {
    expect(buildLedger(base).yearAtThisBalanceCents).toBe(101_674);
  });

  /** The reason the engine can be called on every page load: it agrees with itself. */
  it('is idempotent -- storing what it produced leaves nothing due', () => {
    const first = buildLedger(base);
    const second = buildLedger({ ...base, stored: first.duePostings });
    expect(second.duePostings).toEqual([]);
    expect(second.dueAdjustment).toBeNull();
    expect(second.postedBalanceCents).toBe(1_016_736);
    expect(second.owingCents).toBe(1_021_537);
    expect(second.rows.map((row) => row.kind)).toEqual(['opening', 'interest', 'interest', 'accrued']);
  });
});

describe('buildLedger: payments', () => {
  const paid: LedgerInput = { ...base, today: '2026-08-02', movements: [{ date: '2026-07-15', amountCents: -500_000 }] };

  it('lowers the period it lands in (A8, second table)', () => {
    const ledger = buildLedger(paid);
    expect(ledger.duePostings).toHaveLength(1);
    expect(ledger.duePostings[0]!.interestCents).toBe(6_048);
    expect(ledger.duePostings[0]!.closingCents).toBe(506_048);
    expect(ledger.duePostings[0]!.paymentsCents).toBe(500_000);
  });

  it('shows the payment as its own row, with what had accrued by that day', () => {
    const payment = buildLedger(paid).rows.find((row) => row.kind === 'payment')!;
    expect(payment.date).toBe('2026-07-15');
    expect(payment.paymentCents).toBe(500_000);
    expect(payment.balanceCents).toBe(500_000);
    /*
      v1.49.0 (review B8): the accrued-to-day figure moved OUT of interestCents, because it is a
      subset of the posting row's figure for the same period and summing the column over-counted.
      Same number, somewhere it cannot be added up by mistake.
    */
    expect(payment.interestCents).toBeNull();
    expect(payment.detail?.accruedToDayCents).toBe(3_763); // fourteen days of the full balance
  });

  /** 2.2.1: interest is on the loan from the day it is added, so an earlier payment cannot have paid it. */
  it('is all off the loan when nothing had been added yet', () => {
    const ledger = buildLedger(paid);
    expect(ledger.rows.find((row) => row.kind === 'payment')!.detail?.paidToInterestCents).toBe(0);
    expect(ledger.interestPaidToDateCents).toBe(0);
    expect(ledger.principalPaidToDateCents).toBe(500_000);
  });

  it('covers the interest already added, from the very day it is', () => {
    const later = (date: string) => buildLedger({ ...paid, today: '2026-08-20', movements: [...paid.movements, { date, amountCents: -20_000 }] });
    for (const date of ['2026-08-01', '2026-08-19']) {
      const ledger = later(date);
      expect(ledger.rows.filter((row) => row.kind === 'payment').map((row) => row.detail?.paidToInterestCents)).toEqual([0, 6_048]);
      expect(ledger.interestPaidToDateCents).toBe(6_048);
      expect(ledger.principalPaidToDateCents).toBe(513_952);
    }
  });

  it('says on the payment what it covered, and nothing about payments on the interest', () => {
    const ledger = buildLedger({ ...paid, today: '2026-08-20', movements: [...paid.movements, { date: '2026-08-05', amountCents: -20_000 }] });
    expect(ledger.rows.filter((row) => row.kind === 'payment').map((row) => row.description)).toEqual(['Payment', 'Payment. 60.48 covered interest.']);
    expect(ledger.rows.find((row) => row.kind === 'interest')!.description).toBe('Interest posted');
  });

  it('shows an advance as its own row and adds it to the balance', () => {
    const ledger = buildLedger({ ...base, today: '2026-08-02', movements: [{ date: '2026-07-10', amountCents: 200_000 }] });
    const advance = ledger.rows.find((row) => row.kind === 'advance')!;
    expect(advance.principalCents).toBe(200_000);
    expect(advance.balanceCents).toBe(1_200_000);
    expect(ledger.duePostings[0]!.advancesCents).toBe(200_000);
  });

  it('counts a payment in the OPEN period against what is owing today', () => {
    const ledger = buildLedger({ ...base, movements: [{ date: '2026-09-10', amountCents: -16_736 }] });
    expect(ledger.postedBalanceCents).toBe(1_000_000);
    expect(ledger.rows.some((row) => row.kind === 'payment' && row.date === '2026-09-10')).toBe(true);
  });

  /** A payment that clears the lot leaves nothing owing, and nothing further accrues. */
  it('stops at zero', () => {
    const ledger = buildLedger({ ...base, today: '2026-07-20', movements: [{ date: '2026-07-02', amountCents: -1_000_000 }] });
    expect(ledger.postedBalanceCents).toBe(0);
    expect(ledger.owingCents).toBeLessThan(500);
  });
});

describe('buildLedger: corrections (K1–K3)', () => {
  const movements = [{ date: '2026-08-10', amountCents: -500_000 }];

  function withLatePayment(): { stored: StoredPosting[]; late: ReturnType<typeof buildLedger> } {
    const stored = buildLedger(base).duePostings;
    return { stored, late: buildLedger({ ...base, stored, movements }) };
  }

  it('does not reopen a closed period', () => {
    const { late } = withLatePayment();
    expect(late.duePostings).toEqual([]);
  });

  it('proposes one adjustment, dated today, naming what was recorded late', () => {
    const { late } = withLatePayment();
    expect(late.dueAdjustment).not.toBeNull();
    expect(late.dueAdjustment!.kind).toBe('adjustment');
    expect(late.dueAdjustment!.periodEnd).toBe('2026-09-18');
    expect(late.dueAdjustment!.note).toContain('2026-08-10');
    expect(late.dueAdjustment!.note).toContain('2026-09-01');
  });

  /** The point of the adjustment: after it, the ledger equals a from-scratch recomputation. */
  it('brings the balance back to what the facts alone say', () => {
    const { stored, late } = withLatePayment();
    const settled = buildLedger({ ...base, stored: [...stored, late.dueAdjustment!], movements });
    const truth = buildLedger({ ...base, movements });
    expect(settled.dueAdjustment).toBeNull();
    expect(settled.postedBalanceCents).toBe(truth.postedBalanceCents);
    expect(settled.owingCents).toBe(truth.owingCents);
  });

  it('shows the adjustment as its own row once it is stored', () => {
    const { stored, late } = withLatePayment();
    const settled = buildLedger({ ...base, stored: [...stored, late.dueAdjustment!], movements });
    const row = settled.rows.find((entry) => entry.kind === 'adjustment')!;
    expect(row.date).toBe('2026-09-18');
    expect(row.interestCents).toBe(late.dueAdjustment!.interestCents);
  });

  /** K3: undoing the late payment reverses the correction with another row, never a delete. */
  it('proposes a reversing adjustment when the late movement goes away', () => {
    const { stored, late } = withLatePayment();
    const settled = [...stored, late.dueAdjustment!];
    const undone = buildLedger({ ...base, stored: settled, movements: [] });
    expect(undone.dueAdjustment).not.toBeNull();
    expect(undone.dueAdjustment!.interestCents).toBe(-late.dueAdjustment!.interestCents);
    const afterUndo = buildLedger({ ...base, stored: [...settled, undone.dueAdjustment!], movements: [] });
    expect(afterUndo.dueAdjustment).toBeNull();
    expect(afterUndo.postedBalanceCents).toBe(buildLedger(base).postedBalanceCents);
  });

  it('proposes nothing when the stored rows already agree', () => {
    const stored = buildLedger(base).duePostings;
    expect(buildLedger({ ...base, stored }).dueAdjustment).toBeNull();
  });

  /** Nothing stored yet means nothing to correct: the periods simply post for the first time. */
  it('never proposes an adjustment before anything has been posted', () => {
    expect(buildLedger({ ...base, movements }).dueAdjustment).toBeNull();
  });
});

describe('buildLedger: rate changes (R1)', () => {
  it('applies a new rate from its own date and leaves the closed period alone', () => {
    const ledger = buildLedger({
      ...base,
      rateHistory: [...base.rateHistory, { effectiveFrom: '2026-08-01', rateBps: 1200, basis: 'apr_monthly' }],
    });
    expect(ledger.duePostings[0]!.interestCents).toBe(8_333);
    expect(ledger.duePostings[1]!.interestCents).toBe(10_083);
    expect(ledger.duePostings[0]!.rateBps).toBe(1000);
    expect(ledger.duePostings[1]!.rateBps).toBe(1200);
  });

  it('charges nothing for a period before the first rate row', () => {
    const ledger = buildLedger({ ...base, rateHistory: [{ effectiveFrom: '2026-09-01', rateBps: 1000, basis: 'apr_monthly' }] });
    expect(ledger.duePostings.map((posting) => posting.interestCents)).toEqual([0, 0]);
  });
});

describe('buildLedger: interest-free', () => {
  /** A $0 posting is still a posting: the ledger reads like a statement either way. */
  it('posts zero each period and accrues nothing', () => {
    const ledger = buildLedger({ ...base, rateHistory: [{ effectiveFrom: '2026-07-01', rateBps: 0, basis: 'none' }] });
    expect(ledger.duePostings.map((posting) => posting.interestCents)).toEqual([0, 0]);
    expect(ledger.accruedCents).toBe(0);
    expect(ledger.owingCents).toBe(1_000_000);
    expect(ledger.yearAtThisBalanceCents).toBe(0);
  });

  it('puts every payment against the principal', () => {
    const ledger = buildLedger({
      ...base,
      today: '2026-08-02',
      rateHistory: [{ effectiveFrom: '2026-07-01', rateBps: 0, basis: 'none' }],
      movements: [{ date: '2026-07-15', amountCents: -500_000 }],
    });
    expect(ledger.interestPaidToDateCents).toBe(0);
    expect(ledger.principalPaidToDateCents).toBe(500_000);
  });
});

describe('buildLedger: a statement mid-cycle (C2)', () => {
  /** The short period is charged as a fraction of the cycle, not as a whole month. */
  it('starts a short first period at the statement date', () => {
    const ledger = buildLedger({ ...base, startDate: '2026-08-20', startBalanceCents: 1_010_000, today: '2026-09-18' });
    expect(ledger.duePostings).toHaveLength(1);
    expect(ledger.duePostings[0]!.periodStart).toBe('2026-08-20');
    expect(ledger.duePostings[0]!.periodEnd).toBe('2026-09-01');
    expect(ledger.duePostings[0]!.interestCents).toBe(3_258); // 1,010,000 x 10%/12 x 12/31
  });
});

/**
 * Review findings B3, B4, B8, A4. What the card prints under the table, and what a payment row is
 * allowed to claim about interest.
 */
describe('paid to date carries arrears and counts the open period (B3, B4)', () => {
  const base: LedgerInput = {
    startDate: '2026-06-01',
    startBalanceCents: 1_000_000,
    principalCents: 1_000_000,
    postingDay: 1,
    rateHistory: [{ effectiveFrom: '2026-06-01', rateBps: 100, basis: 'per_month' }],
    movements: [],
    stored: [],
    today: '2026-08-15',
  };

  /**
   * June's $100.00 is added on Jul 1 and nobody pays it. $500 on Jul 31 clears that, and July's
   * $100.84 is not on the loan until the next day.
   */
  it('a payment clears what was added before it is called principal', () => {
    const ledger = buildLedger({ ...base, movements: [{ date: '2026-07-31', amountCents: -50_000 }] });
    expect(ledger.interestPaidToDateCents).toBe(10_000);
    expect(ledger.principalPaidToDateCents).toBe(40_000);
    expect(ledger.interestPostedSinceStartCents - ledger.interestPaidToDateCents).toBe(10_084);
  });

  it('carries what a small payment left unpaid to the next one', () => {
    const ledger = buildLedger({
      ...base,
      movements: [
        { date: '2026-07-02', amountCents: -4_000 },
        { date: '2026-07-20', amountCents: -30_000 },
      ],
    });
    expect(ledger.rows.filter((row) => row.kind === 'payment').map((row) => row.detail?.paidToInterestCents)).toEqual([4_000, 6_000]);
  });

  /** Interest that builds up after a payment used to be taken out of it, a little more every day. */
  it('never changes what a payment covered as the days go by', () => {
    const on = (today: string) =>
      buildLedger({ ...base, today, movements: [{ date: '2026-07-20', amountCents: -50_000 }] }).rows.find((row) => row.kind === 'payment')!.detail
        ?.paidToInterestCents;
    expect(['2026-07-20', '2026-07-31', '2026-08-01', '2026-08-15'].map(on)).toEqual([10_000, 10_000, 10_000, 10_000]);
  });

  it('counts a correction as interest that was added', () => {
    const stored = buildLedger({ ...base, today: '2026-07-10' }).duePostings;
    const correction = { ...stored[0]!, kind: 'adjustment' as const, periodEnd: '2026-07-10', interestCents: -4_000, paymentsCents: 0, advancesCents: 0, note: 'A change' };
    const ledger = buildLedger({ ...base, today: '2026-07-20', stored: [...stored, correction], movements: [{ date: '2026-07-15', amountCents: -50_000 }] });
    expect(ledger.interestPaidToDateCents).toBe(6_000);
  });

  it('counts a payment made in the open period', () => {
    const ledger = buildLedger({ ...base, movements: [{ date: '2026-08-10', amountCents: -50_000 }] });
    expect(ledger.interestPaidToDateCents + ledger.principalPaidToDateCents).toBe(50_000);
  });

  it('reports the interest posted since the start, separately from what was paid', () => {
    const ledger = buildLedger({ ...base, movements: [{ date: '2026-07-31', amountCents: -50_000 }] });
    // June 100.00 + July 100.84 (on the opening balance, the payment lands on the 31st).
    expect(ledger.interestPostedSinceStartCents).toBe(20_084);
  });
});

describe('the Interest column is additive (B8)', () => {
  it('leaves a payment row’s interest null and carries accrued-to-day in its detail', () => {
    const ledger = buildLedger({
      startDate: '2026-07-01',
      startBalanceCents: 1_000_000,
      principalCents: 1_000_000,
      postingDay: 1,
      rateHistory: [{ effectiveFrom: '2026-07-01', rateBps: 1000, basis: 'apr_monthly' }],
      movements: [{ date: '2026-07-15', amountCents: -500_000 }],
      stored: [],
      today: '2026-08-02',
    });
    const payment = ledger.rows.find((row) => row.kind === 'payment')!;
    expect(payment.interestCents).toBeNull();
    expect(payment.detail?.accruedToDayCents).toBe(3_763);
    // Summing the column now equals what was actually charged.
    const column = ledger.rows.reduce((total, row) => total + (row.interestCents ?? 0), 0);
    expect(column).toBe(6_048 + ledger.accruedCents);
  });
});

describe('a date range the engine cannot walk (A4)', () => {
  it('throws a typed error rather than a bare one', () => {
    expect(() =>
      buildLedger({
        startDate: '1900-01-01',
        startBalanceCents: 1,
        principalCents: null,
        postingDay: 1,
        rateHistory: [],
        movements: [],
        stored: [],
        today: '2026-09-19',
      }),
    ).toThrow(LedgerRangeError);
  });
});
