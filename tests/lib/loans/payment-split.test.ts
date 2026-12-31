import { describe, expect, it } from 'vitest';
import type { ItemLedgerRow } from '@/lib/loans';
import { buildLedger, type LedgerInput } from '@/lib/loans/ledger';
import { loanPaymentLines, paymentSplits } from '@/lib/loans/payment-split';

/** $10,000 at 1% a month, posted on the 1st. */
const loan = (over: Partial<LedgerInput> = {}): LedgerInput => ({
  startDate: '2026-07-01',
  startBalanceCents: 1_000_000,
  principalCents: 1_000_000,
  postingDay: 1,
  rateHistory: [{ effectiveFrom: '2026-07-01', rateBps: 1200, basis: 'apr_monthly' }],
  movements: [],
  stored: [],
  today: '2026-08-10',
  ...over,
});

const paid = (date: string, cents: number) => ({ date, amountCents: -cents });
const row = (txnId: number, date: string, amountCents: number): ItemLedgerRow => ({
  txnId,
  date,
  merchant: 'MAPLE LENDING',
  accountName: 'Chequing',
  amountCents,
  wholeCents: amountCents,
  appliedCents: Math.abs(amountCents),
  source: 'rule',
});

describe('paymentSplits', () => {
  it('takes the interest from the first payment of a period, then the rest off the loan', () => {
    const ledger = buildLedger(loan({ movements: [paid('2026-07-31', 4_000), paid('2026-07-31', 30_000)], today: '2026-08-10' }));
    const interest = ledger.rows.find((r) => r.kind === 'interest')!.detail!.paidToInterestCents!;
    expect(interest).toBeGreaterThan(4_000);
    expect(paymentSplits(ledger)).toEqual([
      { date: '2026-07-31', paymentCents: 4_000, interestCents: 4_000, principalCents: 0 },
      { date: '2026-07-31', paymentCents: 30_000, interestCents: interest - 4_000, principalCents: 34_000 - interest },
    ]);
  });

  it('adds up to the ledger over closed periods', () => {
    const ledger = buildLedger(loan({ movements: [paid('2026-07-15', 50_000), paid('2026-08-15', 50_000)], today: '2026-09-01' }));
    const splits = paymentSplits(ledger);
    expect(splits.reduce((sum, split) => sum + split.interestCents, 0)).toBe(ledger.interestPaidToDateCents);
    expect(splits.reduce((sum, split) => sum + split.principalCents, 0)).toBe(ledger.principalPaidToDateCents);
  });

  it('reads the same all through the running period', () => {
    const on = (today: string) => paymentSplits(buildLedger(loan({ movements: [paid('2026-08-03', 50_000)], today }))).at(-1);
    expect(on('2026-08-04')).toEqual(on('2026-08-30'));
    expect(on('2026-08-04')!.interestCents).toBeGreaterThan(9_000);
  });

  it('takes what will be added when the running period closes, not a month at today’s balance', () => {
    const movements = [paid('2026-08-11', 500_000)];
    const on = (today: string) => paymentSplits(buildLedger(loan({ movements, today })));
    // July's 100.00 that nobody paid, then August: ten days on 10,100.00 and the rest on 5,100.00.
    expect(on('2026-08-20')).toEqual([{ date: '2026-08-11', paymentCents: 500_000, interestCents: 16_713, principalCents: 483_287 }]);
    expect(on('2026-09-01')).toEqual(on('2026-08-20'));
  });

  it('is all off the loan when no rate is known', () => {
    const ledger = buildLedger(loan({ rateHistory: [], movements: [paid('2026-08-03', 50_000)] }));
    expect(paymentSplits(ledger)).toEqual([{ date: '2026-08-03', paymentCents: 50_000, interestCents: 0, principalCents: 50_000 }]);
  });
});

describe('loanPaymentLines', () => {
  it('puts each split on its own payment, and leaves older ones without', () => {
    const ledger = buildLedger(loan({ movements: [paid('2026-08-03', 20_000), paid('2026-08-03', 50_000)] }));
    const lines = loanPaymentLines([row(3, '2026-08-03', -50_000), row(2, '2026-08-03', -20_000), row(1, '2026-05-02', -20_000)], ledger, 'owed');
    expect(lines.map((line) => line.interestCents! + line.principalCents!)).toEqual([50_000, 20_000, 0]);
    expect(lines[2]).toMatchObject({ txnId: 1, interestCents: null, principalCents: null });
  });

  it('gives money lent out no split, and nothing at all without a ledger', () => {
    const ledger = buildLedger(loan({ movements: [paid('2026-08-03', 20_000)] }));
    expect(loanPaymentLines([row(1, '2026-08-03', 20_000)], ledger, 'owed')[0]!.interestCents).toBeNull();
    expect(loanPaymentLines([row(1, '2026-08-03', -20_000)], null, 'owed')[0]!.interestCents).toBeNull();
  });
});
