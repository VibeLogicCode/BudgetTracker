import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { applyPaymentMatchers, assignTransactionToLoan, listLoanSummaries, loanHistory, payoffProjection, saveLoanRule, setLoanAnchor } from '@/lib/loans';
import type { Viewer } from '@/lib/auth/viewer';
import { todayIso } from '@/lib/dates';
import { setupLoanTest, type LoanTestContext } from './fixtures';
import { HOUSEHOLD_VIEWER } from '@/lib/auth/viewer';

let ctx: LoanTestContext;

beforeEach(() => {
  ctx = setupLoanTest();
});
afterEach(() => {
  ctx.t.cleanup();
});

/** A household admin sees every loan -- every pre-v1.13.0 assertion in this file expects that. */
const household: Viewer = { id: 1, role: 'admin', visibility: 'household' };

/**
 * Full control over the columns listLoanSummaries() reads, beyond what the shared seedLoan fixture
 * exposes (purchase_date, billing_cycle, billing_amount_cents, expiry_date, is_lifetime).
 */
function seedLoanFull(over: {
  name?: string;
  purchaseDate?: string;
  billingCycle?: 'monthly' | 'annual' | null;
  billingAmountCents?: number | null;
  expiryDate?: string | null;
  isLifetime?: boolean;
  principalCents?: number | null;
  interestRateBps?: number | null;
  balanceCents?: number | null;
  ownerUserId?: number;
}): number {
  const balance = over.balanceCents === undefined ? 2_000_000 : over.balanceCents;
  const expiryDate = over.expiryDate ?? null;
  // CHECK (warranty_months IS NULL) = (expiry_date IS NULL) on warranty_items: the two are
  // paired. The real app computes expiry_date FROM warranty_months at write time; these
  // tests only exercise listLoanSummaries()'s read side, so any non-null placeholder satisfies it.
  const warrantyMonths = expiryDate === null ? null : 1;
  const row = ctx.t.sqlite
    .prepare(
      `insert into warranty_items
         (name, purchase_date, warranty_months, is_lifetime, expiry_date, owner_user_id, type_id, principal_cents, interest_rate_bps,
          current_balance_cents, balance_updated_at, billing_cycle, billing_amount_cents, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning id`,
    )
    .get(
      over.name ?? 'Civic',
      over.purchaseDate ?? '2024-01-15',
      warrantyMonths,
      over.isLifetime ? 1 : 0,
      expiryDate,
      over.ownerUserId ?? ctx.userId,
      ctx.typeId,
      over.principalCents ?? null,
      over.interestRateBps ?? null,
      balance,
      balance === null ? null : '2026-08-18T12:00:00.000Z',
      over.billingCycle ?? null,
      over.billingAmountCents ?? null,
      '2026-08-18T12:00:00.000Z',
      '2026-08-18T12:00:00.000Z',
    ) as { id: number };
  return row.id;
}

describe('MUST-15.4: listLoanSummaries read model', () => {
  it('payoffFraction is clamp(1 - balance/principal, 0, 1), and null when principal or balance is unset', () => {
    const partial = seedLoanFull({ name: 'Partial', principalCents: 1_000_000, balanceCents: 250_000 });
    const noPrincipal = seedLoanFull({ name: 'NoPrincipal', principalCents: null, balanceCents: 250_000 });
    const noBalance = seedLoanFull({ name: 'NoBalance', principalCents: 1_000_000, balanceCents: null });
    const zeroPrincipal = seedLoanFull({ name: 'ZeroPrincipal', principalCents: 0, balanceCents: 0 });
    const paidOff = seedLoanFull({ name: 'PaidOff', principalCents: 1_000_000, balanceCents: 0 });

    const byId = new Map(listLoanSummaries(todayIso(), household).map((loan) => [loan.itemId, loan]));
    expect(byId.get(partial)!.payoffFraction).toBe(0.75);
    expect(byId.get(noPrincipal)!.payoffFraction).toBeNull();
    expect(byId.get(noBalance)!.payoffFraction).toBeNull();
    expect(byId.get(zeroPrincipal)!.payoffFraction).toBeNull();
    expect(byId.get(paidOff)!.payoffFraction).toBe(1);
  });

  it('nextPaymentDate is the first monthly/annual date on or after today, capped at expiry', () => {
    const monthly = seedLoanFull({ name: 'Monthly', purchaseDate: '2024-01-15', billingCycle: 'monthly' });
    const annual = seedLoanFull({ name: 'Annual', purchaseDate: '2024-01-15', billingCycle: 'annual' });
    const noCycle = seedLoanFull({ name: 'NoCycle', purchaseDate: '2024-01-15', billingCycle: null });
    const alreadyPaidOff = seedLoanFull({
      name: 'AlreadyPaidOff',
      purchaseDate: '2024-01-15',
      billingCycle: 'monthly',
      expiryDate: '2026-08-20', // before the next monthly date (2026-09-15)
    });

    const byId = new Map(listLoanSummaries('2026-08-18', household).map((loan) => [loan.itemId, loan]));
    expect(byId.get(monthly)!.nextPaymentDate).toBe('2026-09-15');
    expect(byId.get(annual)!.nextPaymentDate).toBe('2027-01-15');
    expect(byId.get(noCycle)!.nextPaymentDate).toBeNull();
    expect(byId.get(alreadyPaidOff)!.nextPaymentDate).toBeNull();
  });

  it('lastPaymentAt and paymentCount come from linked loan_payments rows', () => {
    const itemId = seedLoanFull({ name: 'Civic' });
    saveLoanRule({ itemId, merchantContains: 'HONDA FIN', accountId: null, enabled: true });
    const txn1 = ctx.spend('HONDA FIN SVC', -10_000, { date: '2026-01-01' });
    applyPaymentMatchers([txn1], new Date('2026-01-02T00:00:00.000Z'));
    const txn2 = ctx.spend('HONDA FIN SVC', -10_000, { date: '2026-02-01' });
    applyPaymentMatchers([txn2], new Date('2026-02-02T00:00:00.000Z'));

    const loan = listLoanSummaries(todayIso(), household).find((row) => row.itemId === itemId)!;
    expect(loan.paymentCount).toBe(2);
    expect(loan.lastPaymentAt).toBe('2026-02-02T00:00:00.000Z');
  });

  it('a loan with no payments has paymentCount 0 and lastPaymentAt null', () => {
    const itemId = seedLoanFull({ name: 'Untouched' });
    const loan = listLoanSummaries(todayIso(), household).find((row) => row.itemId === itemId)!;
    expect(loan.paymentCount).toBe(0);
    expect(loan.lastPaymentAt).toBeNull();
  });

  it('carries ownerName from the joined user row', () => {
    const otherOwner = ctx.t.sqlite
      .prepare(`insert into users (name, username, password_hash, role, totp_enabled, is_active, created_at) values (?, ?, 'x', 'admin', 0, 1, ?) returning id`)
      .get('Bea', `bea${Math.random().toString(36).slice(2, 8)}`, '2026-08-18T12:00:00.000Z') as { id: number };
    const itemId = seedLoanFull({ name: 'Beas Loan', ownerUserId: otherOwner.id });
    const loan = listLoanSummaries(todayIso(), household).find((row) => row.itemId === itemId)!;
    expect(loan.ownerName).toBe('Bea');
  });

  it('excludes item types whose kind is not loan', () => {
    const warrantyType = ctx.t.sqlite
      .prepare(`insert into warranty_item_types (name, is_subscription, kind, created_at) values ('Dishwasher', 0, 'warranty', ?) returning id`)
      .get('2026-08-18T12:00:00.000Z') as { id: number };
    ctx.t.sqlite
      .prepare(
        `insert into warranty_items (name, purchase_date, is_lifetime, owner_user_id, type_id, created_at, updated_at)
         values ('Dell XPS', '2024-01-15', 0, ?, ?, ?, ?)`,
      )
      .run(ctx.userId, warrantyType.id, '2026-08-18T12:00:00.000Z', '2026-08-18T12:00:00.000Z');
    const loan = seedLoanFull({ name: 'Civic' });

    const names = listLoanSummaries(todayIso(), household).map((row) => row.name);
    expect(names).toEqual(['Civic']);
    expect(listLoanSummaries(todayIso(), household).map((row) => row.itemId)).toEqual([loan]);
  });

  it('orders by name', () => {
    seedLoanFull({ name: 'Zamboni Loan' });
    seedLoanFull({ name: 'Auto Loan' });
    expect(listLoanSummaries(todayIso(), household).map((row) => row.name)).toEqual(['Auto Loan', 'Zamboni Loan']);
  });
});

describe('v1.13.0 ruling R2: listLoanSummaries takes a viewer', () => {
  it('a self viewer sees only loans on items they own', () => {
    const child = ctx.t.sqlite
      .prepare(`insert into users (name, username, password_hash, role, totp_enabled, is_active, created_at) values (?, ?, 'x', 'member', 0, 1, ?) returning id`)
      .get('Kid', `kid${Math.random().toString(36).slice(2, 8)}`, '2026-08-18T12:00:00.000Z') as { id: number };
    seedLoanFull({ name: 'Family Loan', ownerUserId: ctx.userId });
    seedLoanFull({ name: 'Student loan', ownerUserId: child.id });

    const childViewer: Viewer = { id: child.id, role: 'member', visibility: 'self' };
    expect(listLoanSummaries('2026-08-27', childViewer).map((row) => row.name)).toEqual(['Student loan']);
    expect(listLoanSummaries('2026-08-27', household)).toHaveLength(2);
  });
});

/**
 * Review B6. loansTotalOwedCents was deleted: it existed to be the one definition of what the
 * household owes and had no caller at all, while the dashboard summed stored balances of its own.
 * The definition lives on the row now, as owingTodayCents, where a total cannot disagree with the
 * rows it is printed above.
 */
describe('owingTodayCents: the one "what we owe" quantity', () => {
  it('is the stored balance for a loan with no interest estimate, and null when untracked', () => {
    seedLoanFull({ name: 'A', balanceCents: 500_00 });
    seedLoanFull({ name: 'B', balanceCents: null });
    seedLoanFull({ name: 'C', balanceCents: 1_000_00 });
    const byName = new Map(listLoanSummaries('2026-08-27', HOUSEHOLD_VIEWER).map((row) => [row.name, row]));
    expect(byName.get('A')!.owingTodayCents).toBe(500_00);
    expect(byName.get('B')!.owingTodayCents).toBeNull();
    expect(byName.get('C')!.owingTodayCents).toBe(1_000_00);
    // A total the dashboard could print, summed the way the dashboard sums it.
    const total = [...byName.values()].reduce((sum, row) => sum + (row.owingTodayCents ?? 0), 0);
    expect(total).toBe(1_500_00);
  });

  it('is owing-today, interest so far included, on a loan that charges it', () => {
    const itemId = seedLoanFull({ name: 'Mortgage', balanceCents: 30_000_00 });
    ctx.t.sqlite
      .prepare("update warranty_items set interest_rate_bps = 500, interest_rate_basis = 'apr_monthly' where id = ?")
      .run(itemId);
    setLoanAnchor({
      itemId,
      asOfDate: '2026-06-01',
      balanceCents: 30_000_00,
      source: 'reconcile',
      actorUserId: ctx.userId,
      at: new Date('2026-06-01T12:00:00.000Z'),
    });

    const row = listLoanSummaries('2026-08-27', HOUSEHOLD_VIEWER).find((loan) => loan.name === 'Mortgage')!;
    expect(row.accruedCents).toBeGreaterThan(0);
    expect(row.owingTodayCents).toBe(loanHistory(itemId, '2026-08-27', HOUSEHOLD_VIEWER)!.owingCents);
    expect(row.owingTodayCents! - row.accruedCents).toBeGreaterThan(30_000_00);
  });
});

describe('direction on the read model (rulings P6, P9, P10)', () => {
  it('listLoanSummaries reports each loan’s direction', () => {
    ctx.seedLoan({ name: 'Civic', balanceCents: 200_000 });
    ctx.seedLoan({ name: 'Loan to a friend', balanceCents: 50_000, direction: 'lent' });
    const rows = listLoanSummaries('2026-08-18', household);
    expect(rows.map((row) => [row.name, row.loanDirection])).toEqual([
      ['Civic', 'owed'],
      ['Loan to a friend', 'lent'],
    ]);
  });

  /** B6: the dashboard partitions by direction and totals each side from owingTodayCents. */
  it('the owed total counts owed loans only — money lent out is not a debt', () => {
    ctx.seedLoan({ balanceCents: 200_000 });
    ctx.seedLoan({ balanceCents: 50_000, direction: 'lent' });
    const rows = listLoanSummaries('2026-08-18', HOUSEHOLD_VIEWER);
    const owed = rows.filter((row) => row.loanDirection === 'owed').reduce((sum, row) => sum + (row.owingTodayCents ?? 0), 0);
    expect(owed).toBe(200_000);
  });

  it('payoffProjection is null for a lent loan (ruling P9)', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 50_000, principalCents: 80_000, direction: 'lent' });
    const advance = ctx.spend('E TRANSFER', -10_000, { date: '2026-07-01' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: advance, itemId });
    expect(payoffProjection(itemId, '2026-08-18')).toBeNull();
  });

  it('payoffFraction is kept, and reads as "fraction repaid" (ruling P10)', () => {
    ctx.seedLoan({ name: 'Loan to a friend', balanceCents: 20_000, principalCents: 80_000, direction: 'lent' });
    const row = listLoanSummaries('2026-08-18', household).find((r) => r.name === 'Loan to a friend');
    expect(row?.payoffFraction).toBeCloseTo(0.75, 5);
  });
});

/**
 * v1.25.0 (owner-reported regression): payoffProjection's own instance of the bug
 * tests/lib/loans/debt-over-time.test.ts's own v1.25.0 block pins for debtOverTime -- a
 * payment's pace-window bucketing must key off the linked TRANSACTION's own date, never
 * loan_payments.created_at (the day the row was WRITTEN, i.e. the day a statement was
 * imported). Independent control over the transaction's date and the link row's created_at --
 * mirroring debt-over-time.test.ts's own local `link` helper -- is what lets these tests
 * simulate a late import without going through the real matcher/rule machinery. Local to this
 * file, not fixtures.ts (shared across five other loan suites) or tests/lib/loan-payoff.test.ts
 * (a sibling lane's file, not touched here).
 */
describe('v1.25.0: payoffProjection paces by the linked transaction date, not loan_payments.created_at', () => {
  const TODAY = '2026-08-15'; // thisMonth = 2026-08; the 6-month window is 2026-02 .. 2026-07.

  function insertPaymentAt(itemId: number, appliedCents: number, txnDate: string, createdAt: string): void {
    const txnId = ctx.spend('LOAN PAYMENT', -appliedCents, { date: txnDate });
    ctx.t.sqlite
      .prepare(
        `insert into loan_payments (txn_id, item_id, amount_cents, applied_cents, source, created_at)
         values (?, ?, ?, ?, 'manual', ?)`,
      )
      .run(txnId, itemId, appliedCents, appliedCents, createdAt);
  }

  it('a payment whose transaction falls inside the trailing window still counts toward the pace even when its row was created after the window closed', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 2_000_000 });
    // The payment happened in June; the statement carrying it wasn't imported (the loan_payments
    // row wasn't written) until August -- one month after the window closes.
    insertPaymentAt(itemId, 60_000, '2026-06-15', '2026-08-10T00:00:00.000Z');
    const result = payoffProjection(itemId, TODAY);
    expect(result).not.toBeNull();
    expect(result!.monthlyAppliedCents).toBe(10_000); // 60,000 / 6, exactly.
  });

  it('a payment whose transaction falls outside the trailing window is excluded even when its row was created inside the window', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 2_000_000 });
    // The payment happened in January, one month before the window opens; the row itself was
    // written (backfilled, or corrected) in June, squarely inside the window.
    insertPaymentAt(itemId, 999_999, '2026-01-15', '2026-06-10T00:00:00.000Z');
    // If this payment were wrongly included, the mean would be far from 0 and the result would
    // not be null.
    expect(payoffProjection(itemId, TODAY)).toBeNull();
  });

  it('a catch-up import of three months of statements paces identically to the same three payments imported on time', () => {
    const onTime = ctx.seedLoan({ balanceCents: 2_000_000 });
    for (const month of ['02', '03', '04']) {
      insertPaymentAt(onTime.itemId, 20_000, `2026-${month}-10`, `2026-${month}-10T00:00:00.000Z`);
    }

    // The same three payments, same three transaction months -- but every statement carrying
    // them was imported in one batch on a single later day, well inside the current
    // (in-progress, excluded) month.
    const caughtUp = ctx.seedLoan({ balanceCents: 2_000_000 });
    for (const month of ['02', '03', '04']) {
      insertPaymentAt(caughtUp.itemId, 20_000, `2026-${month}-10`, '2026-08-01T00:00:00.000Z');
    }

    const onTimeResult = payoffProjection(onTime.itemId, TODAY);
    const caughtUpResult = payoffProjection(caughtUp.itemId, TODAY);
    expect(onTimeResult).not.toBeNull();
    expect(caughtUpResult).toEqual(onTimeResult);
    expect(caughtUpResult!.monthlyAppliedCents).toBe(10_000); // (20,000 x 3) / 6, exactly.
  });
});
