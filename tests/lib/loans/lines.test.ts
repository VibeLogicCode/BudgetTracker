import { describe, expect, it } from 'vitest';
import type { ItemLedgerRow, LoanAnchor } from '@/lib/loans';
import { buildHistory, type HistoryInput, type HistoryMovement } from '@/lib/loans/ledger';
import { loanLines } from '@/lib/loans/lines';

/** $1,000 owed on Nov 1, at 12% a year, a twelfth each month. */
const loan = (over: Partial<HistoryInput> = {}): HistoryInput => ({
  checks: [{ id: 1, date: '2026-11-01', balanceCents: 1_000_00, leavesOutInterest: false }],
  principalCents: 1_000_00,
  postingDay: 1,
  rateHistory: [{ effectiveFrom: '2026-11-01', rateBps: 1200, basis: 'apr_monthly' }],
  movements: [],
  today: '2026-12-15',
  ...over,
});
const paid = (id: number, date: string, cents: number, after = true): HistoryMovement => ({ id, date, amountCents: -cents, after });
const row = (txnId: number, date: string, amountCents: number, over: Partial<ItemLedgerRow> = {}): ItemLedgerRow => ({
  txnId,
  date,
  merchant: 'MAPLE LENDING',
  accountName: 'Chequing',
  accountId: 1,
  amountCents,
  wholeCents: amountCents,
  appliedCents: Math.abs(amountCents),
  source: 'manual',
  typed: false,
  notes: null,
  afterBalance: true,
  ...over,
});
const check = (id: number, asOfDate: string, balanceCents: number) => ({ id, asOfDate, balanceCents, retractedAt: null }) as LoanAnchor;
const first = check(1, '2026-11-01', 1_000_00);

describe('loanLines', () => {
  it('is the newest first, each payment with its own transaction', () => {
    const movements = [paid(8, '2026-11-20', 100_00), paid(9, '2026-12-05', 200_00)];
    const lines = loanLines({
      history: buildHistory(loan({ movements })),
      payments: [row(9, '2026-12-05', -200_00), row(8, '2026-11-20', -100_00)],
      checks: [first],
      today: '2026-12-15',
    });
    expect(lines.map((line) => [line.kind, line.date, line.changeCents, line.payment?.txnId])).toEqual([
      ['payment', '2026-12-05', -200_00, 9],
      ['interest', '2026-12-01', expect.any(Number), undefined],
      ['payment', '2026-11-20', -100_00, 8],
      ['opening', '2026-11-01', null, undefined],
    ]);
    expect(lines.at(-1)).toMatchObject({ balanceCents: 1_000_00, check: { id: 1 } });
  });

  it('adds up: each balance is the one before it and what the line did', () => {
    const movements = [paid(8, '2026-11-20', 100_00), { id: 7, date: '2026-12-02', amountCents: 50_00, after: true }, paid(9, '2026-12-05', 200_00)];
    const checks = [loan().checks[0]!, { id: 2, date: '2026-12-10', balanceCents: 777_00, leavesOutInterest: false }];
    const lines = loanLines({ history: buildHistory(loan({ movements, checks })), payments: [], checks: [first, check(2, '2026-12-10', 777_00)], today: '2026-12-15' }).reverse();
    for (let index = 1; index < lines.length; index += 1) {
      expect(lines[index - 1]!.balanceCents! + lines[index]!.changeCents!).toBe(lines[index]!.balanceCents);
    }
    expect(lines.map((line) => line.kind)).toEqual(['opening', 'payment', 'interest', 'advance', 'payment', 'interest', 'checked']);
  });

  it('leaves out the interest so far, which the page says at the top', () => {
    const history = buildHistory(loan());
    expect(history.accruedCents).toBeGreaterThan(0);
    expect(loanLines({ history, payments: [], checks: [first], today: '2026-12-15' }).map((line) => line.kind)).toEqual(['interest', 'opening']);
  });

  it('does not say that nothing was owed at the start', () => {
    const history = buildHistory(loan({ checks: [{ id: 1, date: '2026-11-01', balanceCents: 0, leavesOutInterest: false }], movements: [{ id: 5, date: '2026-11-01', amountCents: 300_00, after: true }], today: '2026-11-20' }));
    const lines = loanLines({ history, payments: [row(5, '2026-11-01', 300_00)], checks: [check(1, '2026-11-01', 0)], today: '2026-11-20' });
    expect(lines.map((line) => line.kind)).toEqual(['advance']);
    expect(lines[0]).toMatchObject({ changeCents: 300_00, balanceCents: 300_00 });
  });

  it('keeps the payments from before the first balance, without a balance of their own', () => {
    const history = buildHistory(loan({ movements: [paid(3, '2026-10-05', 40_00), paid(4, '2026-11-01', 30_00, false)] }));
    const lines = loanLines({ history, payments: [row(4, '2026-11-01', -30_00), row(3, '2026-10-05', -40_00)], checks: [first], today: '2026-12-15' });
    expect(lines.slice(-3)).toMatchObject([
      { kind: 'opening' },
      { kind: 'payment', state: 'inside', date: '2026-11-01', changeCents: -30_00, balanceCents: null },
      { kind: 'payment', state: 'inside', date: '2026-10-05', changeCents: -40_00, balanceCents: null },
    ]);
  });

  it('puts a payment whose day has not come on top, and out of the balance', () => {
    const history = buildHistory(loan({ movements: [paid(9, '2026-12-28', 200_00)] }));
    const [ahead] = loanLines({ history, payments: [row(9, '2026-12-28', -200_00)], checks: [first], today: '2026-12-15' });
    expect(ahead).toMatchObject({ kind: 'payment', state: 'ahead', changeCents: -200_00, balanceCents: null });
  });

  it('says which part of a payment covered interest', () => {
    const history = buildHistory(loan({ movements: [paid(9, '2026-12-05', 200_00)] }));
    const [line] = loanLines({ history, payments: [row(9, '2026-12-05', -200_00)], checks: [first], today: '2026-12-15' });
    expect(line).toMatchObject({ interestCents: 10_00, changeCents: -200_00 });
  });

  it('marks a payment on the day of a balance, where only a person knows which came first', () => {
    const checks = [loan().checks[0]!, { id: 2, date: '2026-12-05', balanceCents: 700_00, leavesOutInterest: false }];
    const history = buildHistory(loan({ checks, movements: [paid(8, '2026-11-20', 10_00), paid(9, '2026-12-05', 200_00)] }));
    const lines = loanLines({ history, payments: [row(9, '2026-12-05', -200_00), row(8, '2026-11-20', -10_00)], checks: [first, check(2, '2026-12-05', 700_00)], today: '2026-12-15' });
    expect(lines.filter((line) => line.kind === 'payment').map((line) => line.onCheckDay)).toEqual([true, false]);
  });

  it('lists the payments of a loan without a balance, and claims nothing about what is left', () => {
    const lines = loanLines({ history: null, payments: [row(9, '2026-12-05', -200_00), row(8, '2026-11-20', 500_00)], checks: [], today: '2026-12-15', isRepayment: (cents) => cents < 0 });
    expect(lines).toMatchObject([
      { kind: 'payment', state: 'alone', changeCents: -200_00, balanceCents: null },
      { kind: 'advance', state: 'alone', changeCents: 500_00, balanceCents: null },
    ]);
  });

  it('never drops a payment the walk did not name', () => {
    const lines = loanLines({ history: buildHistory(loan()), payments: [row(9, '2026-12-05', -200_00)], checks: [first], today: '2026-12-15', isRepayment: (cents) => cents < 0 });
    expect(lines.filter((line) => line.payment?.txnId === 9)).toHaveLength(1);
  });

  it('gives every line a key of its own', () => {
    const history = buildHistory(loan({ movements: [paid(8, '2026-12-05', 1_00), paid(9, '2026-12-05', 1_00), paid(3, '2026-10-05', 40_00)] }));
    const lines = loanLines({ history, payments: [], checks: [first], today: '2026-12-15' });
    expect(new Set(lines.map((line) => line.key)).size).toBe(lines.length);
  });
});
