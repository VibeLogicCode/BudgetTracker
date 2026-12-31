import { describe, expect, it } from 'vitest';
import { buildLedger, periodCharge, type LedgerInput, type RateInForce } from '@/lib/loans/ledger';

/** $2,000 lent on the 6th, $800 of it back on the 11th, at 12% a year. The record opens the day before. */
const base: LedgerInput = {
  startDate: '2026-03-05',
  startBalanceCents: 0,
  principalCents: 200_000,
  postingDay: 1,
  rateHistory: [{ effectiveFrom: '2026-03-05', rateBps: 1200, basis: 'apr_monthly' }],
  movements: [
    { date: '2026-03-06', amountCents: 200_000 },
    { date: '2026-03-11', amountCents: -80_000 },
  ],
  stored: [],
  today: '2026-03-21',
};
const rateFrom = (effectiveFrom: string, rateBps = 1200, basis: RateInForce['basis'] = 'apr_monthly'): RateInForce => ({ effectiveFrom, rateBps, basis });

describe('a rate counts from its own day, wherever in the month that is', () => {
  it('costs the same from the day the money moved as from the day the record opened', () => {
    const opened = buildLedger(base);
    const moved = buildLedger({ ...base, rateHistory: [rateFrom('2026-03-06')] });
    expect(opened.accruedCents).toBe(710);
    expect(moved.accruedCents).toBe(710);
    expect(moved.owingCents).toBe(120_710);
  });

  it('charges only the days it was in force when it starts late', () => {
    const late = { ...base, rateHistory: [rateFrom('2026-03-20')] };
    // One day of $1,200 at 1% a month, then the twelve days to the 1st.
    expect(buildLedger(late).accruedCents).toBe(39);
    expect(buildLedger({ ...late, today: '2026-04-01' }).duePostings.map((row) => row.interestCents)).toEqual([465]);
  });

  it('works the same way for a rate charged by the day', () => {
    const daily = { ...base, rateHistory: [rateFrom('2026-03-06', 1200, 'apr_daily')] };
    expect(buildLedger(daily).accruedCents).toBe(723);
  });

  it('charges each side of a change at its own rate, and rounds once', () => {
    const charge = periodCharge({
      start: '2026-07-01',
      end: '2026-08-01',
      openingCents: 1_000_000,
      principalCents: null,
      movements: [],
      rate: [rateFrom('2026-01-01', 1000), rateFrom('2026-07-15', 1200)],
    });
    // 14 days at 10% and 17 at 12%, each a twelfth of a year over 31 days.
    expect(charge.interestCents).toBe(9_247);
  });

  it('writes down the rate in force when the month closed, and the day it began', () => {
    const ledger = buildLedger({ ...base, today: '2026-04-02', rateHistory: [rateFrom('2026-01-01', 1000), rateFrom('2026-03-20')] });
    expect(ledger.duePostings[0]).toMatchObject({ rateBps: 1200, basis: 'apr_monthly' });
    const posted = ledger.rows.find((row) => row.kind === 'interest')!;
    expect(posted.detail).toMatchObject({ rateBps: 1200, rateFrom: '2026-03-20' });
    expect(buildLedger({ ...base, today: '2026-04-02' }).rows.find((row) => row.kind === 'interest')!.detail!.rateFrom).toBeUndefined();
  });

  it('says what the month will cost when it closes, as things stand', () => {
    // Until the 1st nothing more moves, so this is what the 1st will add.
    expect(buildLedger(base).expectedPostingCents).toBe(1_135);
    expect(buildLedger({ ...base, today: '2026-04-01' }).duePostings[0]!.interestCents).toBe(1_135);
    // Four days at twice the rate, already known about on the 21st.
    expect(buildLedger({ ...base, rateHistory: [rateFrom('2026-03-05'), rateFrom('2026-03-28', 2400)] }).expectedPostingCents).toBe(1_290);
  });

  it('looks ahead at the rate in force today', () => {
    // 27 of 31 days at $1,200: the record opened on the 5th.
    expect(buildLedger({ ...base, rateHistory: [rateFrom('2026-03-20')] }).interestThisPeriodCents).toBe(1_045);
    expect(buildLedger({ ...base, rateHistory: [rateFrom('2026-03-05'), rateFrom('2026-03-28', 2400)] }).interestThisPeriodCents).toBe(1_045);
  });

  /** The interest that was missed while a month closed at the wrong rate. */
  it('settles a closed month with one correction that does not blame the payments', () => {
    const wrong = { ...base, today: '2026-04-02', rateHistory: [rateFrom('2026-03-20')] };
    const stored = buildLedger(wrong).duePostings;
    const put = buildLedger({ ...wrong, stored, rateHistory: [rateFrom('2026-03-06')] });
    expect(put.dueAdjustment).toMatchObject({ kind: 'adjustment', interestCents: 1_135 - 465 });
    expect(put.dueAdjustment!.note).toBe('A change recorded after the 2026-04-01 posting. Interest +6.70.');
    const settled = buildLedger({ ...wrong, stored: [...stored, put.dueAdjustment!], rateHistory: [rateFrom('2026-03-06')] });
    expect(settled.dueAdjustment).toBeNull();
    expect(settled.postedBalanceCents).toBe(121_135);
  });
});

describe('the interest of each day', () => {
  const days = (over: Partial<LedgerInput> = {}) => buildLedger({ ...base, ...over }, { days: true }).days;
  const sum = (list: ReturnType<typeof days>) => list.reduce((total, day) => total + (day.interestCents ?? 0), 0);

  it('is only worked out when asked for', () => {
    expect(buildLedger(base).days).toEqual([]);
  });

  it('has a line a day from the first money to today, and leaves today open', () => {
    const list = days();
    expect(list[0]).toEqual({ date: '2026-03-06', paymentCents: null, advanceCents: 200_000, addedCents: null, interestCents: 65, unpostedCents: 65, balanceCents: 200_000 });
    expect(list.at(-1)).toEqual({ date: '2026-03-21', paymentCents: null, advanceCents: null, addedCents: null, interestCents: null, unpostedCents: 710, balanceCents: 120_000 });
    expect(list).toHaveLength(16);
    expect(list.find((day) => day.date === '2026-03-11')).toMatchObject({ paymentCents: 80_000, balanceCents: 120_000 });
  });

  it('adds up to the cent', () => {
    expect(sum(days())).toBe(710);
    expect(sum(days({ rateHistory: [rateFrom('2026-03-20')] }))).toBe(39);
  });

  it('shows the interest joining the balance on the day it is added', () => {
    const list = days({ today: '2026-04-03' });
    const first = list.find((day) => day.date === '2026-04-01')!;
    expect(first).toMatchObject({ addedCents: 1_135, balanceCents: 121_135 });
    expect(first.unpostedCents).toBe(first.interestCents);
    expect(list.find((day) => day.date === '2026-03-31')).toMatchObject({ unpostedCents: 1_135, balanceCents: 120_000 });
    expect(list.at(-1)!.unpostedCents).toBe(buildLedger({ ...base, today: '2026-04-03' }).accruedCents);
  });

  it('says so on the very day it is added, with nothing unposted yet', () => {
    expect(days({ today: '2026-04-01' }).at(-1)).toMatchObject({ date: '2026-04-01', addedCents: 1_135, interestCents: null, unpostedCents: 0, balanceCents: 121_135 });
  });

  /** The correction is one line in the entries; the days say which of them it was for. */
  it('puts what a correction settled on the days it was for', () => {
    const wrong = { ...base, today: '2026-04-02', rateHistory: [rateFrom('2026-03-20')] };
    const right = { ...wrong, rateHistory: [rateFrom('2026-03-06')] };
    const list = days(settled(right, buildLedger(wrong).duePostings));
    expect(list.find((day) => day.date === '2026-04-01')).toMatchObject({ addedCents: 1_135, balanceCents: 121_135 });
    expect(list.filter((day) => day.date < '2026-04-01').reduce((sum, day) => sum + (day.interestCents ?? 0), 0)).toBe(1_135);
  });

  it('stops where a loan is paid off, and goes back a year at most', () => {
    const paidOff = days({ movements: [{ date: '2026-03-06', amountCents: 200_000 }, { date: '2026-03-06', amountCents: -200_000 }] });
    expect(paidOff.map((day) => day.date)).toEqual(['2026-03-06']);
    const long = days({ today: '2028-03-21' });
    expect(long[0]!.date).toBe('2027-03-01');
  });

  it('never takes off more than is owed', () => {
    const list = days({ movements: [{ date: '2026-03-06', amountCents: 200_000 }, { date: '2026-03-11', amountCents: -900_000 }] });
    expect(list.find((day) => day.date === '2026-03-11')).toMatchObject({ paymentCents: 200_000, balanceCents: 0 });
  });

  it('knows the day the interest is added next', () => {
    expect(buildLedger(base).nextPostingDate).toBe('2026-04-01');
    expect(buildLedger({ ...base, postingDay: 15, today: '2026-03-15' }).nextPostingDate).toBe('2026-04-15');
  });
});

/** What the nightly posting does: whatever is due is written down, and then it looks again. */
function settled(input: LedgerInput, stored = input.stored): LedgerInput {
  const { duePostings, dueAdjustment } = buildLedger({ ...input, stored });
  return { ...input, stored: [...stored, ...duePostings, ...(dueAdjustment === null ? [] : [dueAdjustment])] };
}

/** The first rate was dated late, two months closed without interest, and then the day was put right. */
describe('a correction is settled once', () => {
  const lent = (over: Partial<LedgerInput> = {}): LedgerInput => ({
    ...base,
    startDate: '2026-03-01',
    startBalanceCents: 200_000,
    movements: [{ date: '2026-05-11', amountCents: -80_000 }],
    ...over,
  });
  const late = settled(lent({ today: '2026-05-20', rateHistory: [rateFrom('2026-05-12')] }));
  const rateHistory = [rateFrom('2026-03-01')];

  it('and every posting after it is what the balance costs, with nothing to put right', () => {
    let now = settled({ ...late, rateHistory });
    expect(now.stored.map((row) => [row.kind, row.interestCents])).toEqual([['posting', 0], ['posting', 0], ['adjustment', 4_020]]);
    for (const today of ['2026-06-01', '2026-06-02', '2026-07-01', '2026-07-02', '2026-08-01']) {
      const ledger = buildLedger({ ...now, today });
      expect(ledger.dueAdjustment, today).toBeNull();
      now = settled({ ...now, today });
    }
    const never = settled(lent({ today: '2026-08-01', rateHistory }));
    expect(buildLedger(now).postedBalanceCents).toBe(buildLedger(never).postedBalanceCents);
    expect(now.stored.filter((row) => row.periodEnd >= '2026-06-01').map((row) => row.interestCents)).toEqual(never.stored.slice(2).map((row) => row.interestCents));
  });

  it('and the page says beforehand what will be posted, on the balance it is worked out from', () => {
    const now = settled({ ...late, rateHistory });
    const expected = buildLedger(now).expectedPostingCents;
    const closed = buildLedger(settled({ ...now, today: '2026-06-01' }));
    const posted = closed.rows.filter((row) => row.kind === 'interest').at(-1)!;
    expect(posted.interestCents).toBe(expected);
    expect(closed.rows.map((row) => row.kind)).toEqual(['opening', 'interest', 'interest', 'adjustment', 'payment', 'interest', 'accrued']);
    // $2,040.20 for ten days of May and $1,240.20 for the rest.
    expect(posted.detail!.averageDailyBalanceCents).toBe(149_826);
  });

  it('and the days add up to what was added', () => {
    const now = settled({ ...settled({ ...late, rateHistory }), today: '2026-06-01' });
    const ledger = buildLedger(now, { days: true });
    const added = now.stored.reduce((sum, row) => sum + row.interestCents, 0);
    expect(ledger.days.reduce((sum, day) => sum + (day.interestCents ?? 0), 0)).toBe(added);
    expect(ledger.days.at(-1)!.balanceCents).toBe(ledger.postedBalanceCents);
  });
});
