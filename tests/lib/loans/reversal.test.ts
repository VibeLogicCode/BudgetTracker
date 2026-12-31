import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { commitImport, undoImport, type CommitResult } from '@/lib/import/commit';
import { computeRowHashes } from '@/lib/import/dedup';
import type { CandidateRow } from '@/lib/import/parse';
import {
  applyPaymentMatchers,
  assignTransactionToLoan,
  loanLedger,
  loanLinksForTransactions,
  reverseLoanLinksForTransactions,
  saveLoanRule,
  setLoanAnchor,
  unassignTransactionFromLoan,
} from '@/lib/loans';
import { deleteTransaction } from '@/lib/transactions';
import { setupLoanTest, type LoanTestContext } from './fixtures';
import { HOUSEHOLD_VIEWER } from '@/lib/auth/viewer';

let ctx: LoanTestContext;

beforeEach(() => {
  ctx = setupLoanTest();
});
afterEach(() => {
  ctx.t.cleanup();
});

describe('MUST-11.14 / MUST-13.12: unassign restores the exact balance', () => {
  it.each([
    ['ordinary', 2_000_000, 45_000, 1_955_000],
    ['clamped', 30_000, 45_000, 0],
    ['zero balance', 0, 45_000, 0],
  ])('%s', (_label, start, payment, afterLink) => {
    const { itemId } = ctx.seedLoan({ balanceCents: start });
    const txnId = ctx.spend('HONDA FIN SVC', -payment);
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId });
    expect(ctx.balanceOf(itemId)).toBe(afterLink);
    expect(unassignTransactionFromLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId })).toBe(true);
    expect(ctx.balanceOf(itemId)).toBe(start);
  });
});

describe('MUST-13.14 / MUST-13.15: import undo', () => {
  /** Builds a one-row CSV-shaped commit input, hashed the same way import/commit.ts expects. */
  function candidateRow(over: { rawDescription: string; amountCents: number; date?: string }): CandidateRow {
    return {
      rowIndex: 0,
      rawDate: over.date ?? '2026-08-01',
      date: over.date ?? '2026-08-01',
      rawDescription: over.rawDescription,
      amountCents: over.amountCents,
      // Hand-built loan fixture, not a real CSV row with a mapped balance column (v1.8.0).
      balanceCents: null,
      cells: [],
    };
  }

  function commitOne(filename: string, row: CandidateRow): CommitResult {
    const hashed = computeRowHashes(ctx.accountId, [row]);
    return commitImport({ accountId: ctx.accountId, profileId: null, filename, importedBy: ctx.userId, rows: hashed, errors: [] });
  }

  it('restores balances for sole transactions and leaves shared ones linked', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 2_000_000 });
    saveLoanRule({ itemId, merchantContains: 'HONDA FIN', accountId: null, enabled: true });
    const startBalance = 2_000_000;
    const sharedPayment = 45_000;

    // Import A: two matching rows, one of which import B will also pick up (dedup by hash).
    const sharedRow = candidateRow({ rawDescription: 'HONDA FIN SVC', amountCents: -sharedPayment, date: '2026-08-01' });
    const soleRow = candidateRow({ rawDescription: 'HONDA FIN SVC', amountCents: -30_000, date: '2026-08-02' });
    const hashedA = computeRowHashes(ctx.accountId, [sharedRow, soleRow]);
    const first = commitImport({ accountId: ctx.accountId, profileId: null, filename: 'a.csv', importedBy: ctx.userId, rows: hashedA, errors: [] });
    const [sharedTxnId, soleTxnId] = first.insertedTransactionIds;

    // Import B duplicate-hits the shared row only, making it associated with two imports.
    commitOne('b.csv', sharedRow);

    expect(applyPaymentMatchers(first.insertedTransactionIds)).toBe(2);
    expect(ctx.balanceOf(itemId)).toBe(startBalance - sharedPayment - 30_000);

    const result = undoImport(first.importId);
    expect(result.loanLinksReversed).toBe(1);
    expect(ctx.balanceOf(itemId)).toBe(startBalance - sharedPayment);
    expect(loanLinksForTransactions([sharedTxnId]).get(sharedTxnId)).toHaveLength(1);
    expect(loanLinksForTransactions([soleTxnId]).get(soleTxnId)).toBeUndefined();
  });

  it('R8: import -> match -> undo -> re-import -> match leaves the balance exactly where it started', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 2_000_000 });
    saveLoanRule({ itemId, merchantContains: 'HONDA FIN', accountId: null, enabled: true });
    const row = candidateRow({ rawDescription: 'HONDA FIN SVC', amountCents: -45_000 });

    const start = ctx.balanceOf(itemId);
    const first = commitOne('r8.csv', row);
    applyPaymentMatchers(first.insertedTransactionIds);
    const moved = ctx.balanceOf(itemId);
    expect(moved).toBeLessThan(start!);

    undoImport(first.importId);
    expect(ctx.balanceOf(itemId)).toBe(start);

    const second = commitOne('r8-again.csv', row);
    applyPaymentMatchers(second.insertedTransactionIds);
    expect(ctx.balanceOf(itemId)).toBe(moved);
  });

  it('F8: undoing an import whose match CLAMPED restores the balance exactly, including the zero it clamped to', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 30_000 });
    saveLoanRule({ itemId, merchantContains: 'HONDA FIN', accountId: null, enabled: true });
    const row = candidateRow({ rawDescription: 'HONDA FIN SVC', amountCents: -45_000 });

    const start = ctx.balanceOf(itemId);
    const first = commitOne('clamped.csv', row);
    expect(applyPaymentMatchers(first.insertedTransactionIds)).toBe(1);
    expect(ctx.balanceOf(itemId)).toBe(0);
    const link = loanLinksForTransactions(first.insertedTransactionIds).get(first.insertedTransactionIds[0])![0]!;
    expect(link.amountCents).toBe(45_000);
    expect(link.appliedCents).toBe(30_000);

    const result = undoImport(first.importId);
    expect(result.loanLinksReversed).toBe(1);
    expect(ctx.balanceOf(itemId)).toBe(start);
  });
});

describe('MUST-13.11 / MUST-11.16: manual assign', () => {
  it('moves the transaction to a second loan and refuses a second link to the same loan', () => {
    const car = ctx.seedLoan({ name: 'Car', balanceCents: 2_000_000 });
    const boat = ctx.seedLoan({ name: 'Boat', balanceCents: 500_000 });
    const txnId = ctx.spend('COMBINED PAYMENT', -60_000);
    expect(assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: car.itemId })).toMatchObject({ linked: true, appliedCents: 60_000 });
    expect(assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: car.itemId })).toMatchObject({ linked: false, appliedCents: 0 });
    // The refused second attempt must not have moved the balance again.
    expect(ctx.balanceOf(car.itemId)).toBe(1_940_000);
    expect(assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: boat.itemId })).toMatchObject({ linked: true, appliedCents: 60_000 });
    expect([ctx.balanceOf(car.itemId), ctx.balanceOf(boat.itemId)]).toEqual([2_000_000, 440_000]);
    expect(loanLinksForTransactions([txnId]).get(txnId)!.map((link) => link.itemId)).toEqual([boat.itemId]);
  });

  it('does not require a negative amount — a disbursement or an adjustment may be recorded', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 2_000_000 });
    const txnId = ctx.spend('LOAN DISBURSEMENT', 60_000);
    expect(assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId }).linked).toBe(true);
  });
});

describe('F1: sign-aware apply — a disbursement/adjustment INCREMENTS the balance', () => {
  it('a positive transaction increments the balance by its full magnitude, with no clamp', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 20_000_00 });
    const txnId = ctx.spend('LOAN DISBURSEMENT', 600_00);
    expect(assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId })).toMatchObject({ linked: true, appliedCents: 600_00 });
    expect(ctx.balanceOf(itemId)).toBe(20_600_00);
  });

  it('unassigning a disbursement link restores the balance by subtracting it back', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 20_000_00 });
    const txnId = ctx.spend('LOAN DISBURSEMENT', 600_00);
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId });
    expect(ctx.balanceOf(itemId)).toBe(20_600_00);
    expect(unassignTransactionFromLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId })).toBe(true);
    expect(ctx.balanceOf(itemId)).toBe(20_000_00);
  });

  it('a clamped payment is unchanged by the sign-aware refactor', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 30_000 });
    const txnId = ctx.spend('HONDA FIN SVC', -45_000);
    expect(assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId })).toMatchObject({ linked: true, appliedCents: 30_000 });
    expect(ctx.balanceOf(itemId)).toBe(0);
    expect(unassignTransactionFromLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId })).toBe(true);
    expect(ctx.balanceOf(itemId)).toBe(30_000);
  });
});

describe('F2: reverse paths never fabricate a balance out of NULL', () => {
  it('unassign leaves an unknown balance unknown', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 2_000_000 });
    const txnId = ctx.spend('HONDA FIN SVC', -45_000);
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId });
    expect(ctx.balanceOf(itemId)).toBe(1_955_000);

    // Simulate the balance being cleared back to "unknown" directly (e.g. a later edit that
    // clears principal/balance), independent of the loans.ts write paths.
    ctx.t.sqlite.prepare('update warranty_items set current_balance_cents = null, balance_updated_at = null where id = ?').run(itemId);
    expect(ctx.balanceOf(itemId)).toBeNull();

    expect(unassignTransactionFromLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId })).toBe(true);
    expect(ctx.balanceOf(itemId)).toBeNull();
  });

  it('import-undo leaves an unknown balance unknown', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 2_000_000 });
    saveLoanRule({ itemId, merchantContains: 'HONDA FIN', accountId: null, enabled: true });
    const row: CandidateRow = {
      rowIndex: 0,
      rawDate: '2026-08-01',
      date: '2026-08-01',
      rawDescription: 'HONDA FIN SVC',
      amountCents: -45_000,
      balanceCents: null,
      cells: [],
    };
    const hashed = computeRowHashes(ctx.accountId, [row]);
    const first = commitImport({ accountId: ctx.accountId, profileId: null, filename: 'f2.csv', importedBy: ctx.userId, rows: hashed, errors: [] });
    applyPaymentMatchers(first.insertedTransactionIds);
    expect(ctx.balanceOf(itemId)).toBe(1_955_000);

    ctx.t.sqlite.prepare('update warranty_items set current_balance_cents = null, balance_updated_at = null where id = ?').run(itemId);
    expect(ctx.balanceOf(itemId)).toBeNull();

    const result = undoImport(first.importId);
    expect(result.loanLinksReversed).toBe(1);
    expect(ctx.balanceOf(itemId)).toBeNull();
  });
});

describe('taking a disbursement off after a payment has spent it', () => {
  /** A loan with a real first balance, dated before the money moves. */
  function startedAt(balanceCents: number): number {
    const { itemId } = ctx.seedLoan({ balanceCents: null });
    setLoanAnchor({ itemId, asOfDate: '2026-07-31', balanceCents, source: 'form', actorUserId: ctx.userId, at: new Date('2026-07-31T12:00:00.000Z') });
    return itemId;
  }
  const appliedFor = (txnId: number) =>
    (ctx.t.sqlite.prepare('select applied_cents as a from loan_payments where txn_id = ?').get(txnId) as { a: number }).a;

  it('10,000 +60,000 then -70,000: without the +60,000 the payment takes 10,000 and nothing is owed', () => {
    const itemId = startedAt(10_000);
    const disbTxn = ctx.spend('HONDA FIN DISBURSEMENT', 60_000);
    expect(assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: disbTxn, itemId })).toMatchObject({ linked: true, appliedCents: 60_000 });
    expect(ctx.balanceOf(itemId)).toBe(70_000);

    const paymentTxn = ctx.spend('HONDA FIN PAYMENT', -70_000);
    expect(assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: paymentTxn, itemId })).toMatchObject({ linked: true, appliedCents: 70_000 });
    expect(ctx.balanceOf(itemId)).toBe(0);

    expect(unassignTransactionFromLoan({ viewer: HOUSEHOLD_VIEWER, txnId: disbTxn, itemId })).toBe(true);
    expect(ctx.balanceOf(itemId)).toBe(0);
    expect(appliedFor(paymentTxn)).toBe(10_000);
  });

  it('the same shape inside undoImport completes instead of aborting the whole undo', () => {
    const itemId = startedAt(10_000);
    saveLoanRule({ itemId, merchantContains: 'HONDA FIN', accountId: null, enabled: true });

    const disbRow: CandidateRow = {
      rowIndex: 0,
      rawDate: '2026-08-01',
      date: '2026-08-01',
      rawDescription: 'HONDA FIN DISBURSEMENT',
      amountCents: 60_000,
      balanceCents: null,
      cells: [],
    };
    // A rule never auto-links a positive transaction (F1 ruling) -- assign it manually, the
    // same way a person would, then let the rule pick up the payment on import.
    const disbHashed = computeRowHashes(ctx.accountId, [disbRow]);
    const disbCommit = commitImport({ accountId: ctx.accountId, profileId: null, filename: 'disb.csv', importedBy: ctx.userId, rows: disbHashed, errors: [] });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: disbCommit.insertedTransactionIds[0], itemId });
    expect(ctx.balanceOf(itemId)).toBe(70_000);

    const paymentRow: CandidateRow = {
      rowIndex: 0,
      rawDate: '2026-08-02',
      date: '2026-08-02',
      rawDescription: 'HONDA FIN PAYMENT',
      amountCents: -70_000,
      balanceCents: null,
      cells: [],
    };
    const paymentHashed = computeRowHashes(ctx.accountId, [paymentRow]);
    const paymentCommit = commitImport({ accountId: ctx.accountId, profileId: null, filename: 'payment.csv', importedBy: ctx.userId, rows: paymentHashed, errors: [] });
    applyPaymentMatchers(paymentCommit.insertedTransactionIds);
    expect(ctx.balanceOf(itemId)).toBe(0);

    // The sole disbursement row is deleted with its import.
    const result = undoImport(disbCommit.importId);
    expect(result.deleted).toBe(1);
    expect(result.loanLinksReversed).toBe(1);
    expect(ctx.balanceOf(itemId)).toBe(0);
    expect(appliedFor(paymentCommit.insertedTransactionIds[0])).toBe(10_000);
    expect(
      ctx.t.sqlite.prepare('select count(*) as n from transactions where id = ?').get(disbCommit.insertedTransactionIds[0]) as { n: number },
    ).toEqual({ n: 0 });
  });
});

describe('NEW-2 fix-round: an unknown balance cannot be moved in either direction', () => {
  it('the exact probe: NULL balance, +50,000 assign, anchor to 100,000, unassign leaves 100,000', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: null });
    expect(ctx.balanceOf(itemId)).toBeNull();

    const txnId = ctx.spend('LOAN DISBURSEMENT', 50_000);
    // Recorded (linked: true), but nothing was actually applied -- the balance is unknown.
    expect(assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId })).toMatchObject({ linked: true, appliedCents: 0 });
    expect(ctx.balanceOf(itemId)).toBeNull();

    // A person later anchors the balance -- independent of the assign above.
    ctx.t.sqlite
      .prepare("update warranty_items set current_balance_cents = 100000, balance_updated_at = '2026-08-18T00:00:00.000Z' where id = ?")
      .run(itemId);
    expect(ctx.balanceOf(itemId)).toBe(100_000);

    // The old bug: unassign would subtract the phantom 50,000 off the real anchored figure.
    expect(unassignTransactionFromLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId })).toBe(true);
    expect(ctx.balanceOf(itemId)).toBe(100_000);
  });

  it('a payment against an unknown balance also records applied_cents = 0', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: null });
    const txnId = ctx.spend('HONDA FIN SVC', -45_000);
    expect(assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId })).toMatchObject({ linked: true, appliedCents: 0 });
    expect(ctx.balanceOf(itemId)).toBeNull();
  });
});

describe('reversal on a lent loan (spec BU)', () => {
  it('unassigning an advance takes the balance back down', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 0, direction: 'lent' });
    const advance = ctx.spend('E TRANSFER', -50_000);
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: advance, itemId });
    expect(ctx.balanceOf(itemId)).toBe(50_000);

    expect(unassignTransactionFromLoan({ viewer: HOUSEHOLD_VIEWER, txnId: advance, itemId })).toBe(true);
    expect(ctx.balanceOf(itemId)).toBe(0);
  });

  it('unassigning a repayment puts it back on', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 50_000, direction: 'lent' });
    const repayment = ctx.spend('E TRANSFER', 20_000);
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: repayment, itemId });
    expect(ctx.balanceOf(itemId)).toBe(30_000);

    unassignTransactionFromLoan({ viewer: HOUSEHOLD_VIEWER, txnId: repayment, itemId });
    expect(ctx.balanceOf(itemId)).toBe(50_000);
  });

  it('reverseLoanLinksForTransactions restores both signs in one batch', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: 0, direction: 'lent' });
    const advance = ctx.spend('E TRANSFER', -80_000);
    const repayment = ctx.spend('E TRANSFER', 30_000);
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: advance, itemId });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: repayment, itemId });
    expect(ctx.balanceOf(itemId)).toBe(50_000);

    expect(reverseLoanLinksForTransactions([advance, repayment])).toBe(2);
    expect(ctx.balanceOf(itemId)).toBe(0);
  });

  it('a NULL balance stays NULL through a reversal (F2 guard, unchanged)', () => {
    const { itemId } = ctx.seedLoan({ balanceCents: null, direction: 'lent' });
    const advance = ctx.spend('E TRANSFER', -50_000);
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: advance, itemId });
    unassignTransactionFromLoan({ viewer: HOUSEHOLD_VIEWER, txnId: advance, itemId });
    expect(ctx.balanceOf(itemId)).toBeNull();
  });
});

/** A payment taken off or deleted walks the loan again, so the stored months agree at once. */
describe('a reversal leaves the ledger settled', () => {
  const TODAY = '2026-09-18';

  /** A loan that charges interest, with a statement to run from and periods already written down. */
  function interestBearing(over: { name?: string; balanceCents?: number; rateBps?: number } = {}): number {
    const { itemId } = ctx.seedLoan({
      name: over.name,
      balanceCents: over.balanceCents ?? 2_000_000,
      principalCents: over.balanceCents ?? 2_000_000,
    });
    ctx.t.sqlite
      .prepare("update warranty_items set interest_rate_bps = ?, interest_rate_basis = 'apr_monthly' where id = ?")
      .run(over.rateBps ?? 600, itemId);
    setLoanAnchor({
      itemId,
      asOfDate: '2026-06-01',
      balanceCents: over.balanceCents ?? 2_000_000,
      source: 'reconcile',
      actorUserId: ctx.userId,
      at: new Date('2026-06-01T12:00:00.000Z'),
    });
    return itemId;
  }

  it('deleting a linked payment settles the postings it had been counted in', () => {
    const itemId = interestBearing();
    const txnId = ctx.spend('HONDA FIN SVC', -45_000, { date: '2026-07-15' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId, at: new Date('2026-07-15T12:00:00.000Z') });
    expect(loanLedger(itemId, TODAY, HOUSEHOLD_VIEWER)!.rows.some((row) => row.kind === 'interest')).toBe(true);

    expect(
      deleteTransaction({
        txnId,
        userId: ctx.userId,
        viewer: HOUSEHOLD_VIEWER,
        at: new Date(TODAY + 'T12:00:00.000Z'),
      }),
    ).toEqual({ ok: true });

    const ledger = loanLedger(itemId, TODAY, HOUSEHOLD_VIEWER)!;
    expect(ledger.recutFromPeriodStart).toBeNull();
    expect(ledger.duePostings).toEqual([]);
    expect(ctx.balanceOf(itemId)).toBe(ledger.postedBalanceCents);
  });

  it('walks every loan an undo touched', () => {
    const first = interestBearing();
    const second = interestBearing({ name: 'Truck', balanceCents: 3_000_000, rateBps: 900 });
    const at = new Date(TODAY + 'T12:00:00.000Z');

    const firstTxn = ctx.spend('HONDA FIN SVC', -45_000, { date: '2026-07-15' });
    const secondTxn = ctx.spend('FORD CREDIT', -60_000, { date: '2026-07-20' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: firstTxn, itemId: first, at: new Date('2026-07-15T12:00:00.000Z') });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId: secondTxn, itemId: second, at: new Date('2026-07-20T12:00:00.000Z') });

    expect(reverseLoanLinksForTransactions([firstTxn, secondTxn], at)).toBe(2);
    for (const itemId of [first, second]) {
      const ledger = loanLedger(itemId, TODAY, HOUSEHOLD_VIEWER)!;
      expect(ledger.recutFromPeriodStart).toBeNull();
      expect(ledger.duePostings).toEqual([]);
      expect(ledger.rows.filter((row) => row.kind === 'payment')).toEqual([]);
      expect(ctx.balanceOf(itemId)).toBe(ledger.postedBalanceCents);
    }
  });

  it('replays the loan instead of adding the payment back on', () => {
    const itemId = interestBearing();
    const txnId = ctx.spend('HONDA FIN SVC', -45_000, { date: '2026-07-15' });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId, at: new Date('2026-07-15T12:00:00.000Z') });

    expect(unassignTransactionFromLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId, at: new Date(TODAY + 'T12:00:00.000Z') })).toBe(true);
    const ledger = loanLedger(itemId, TODAY, HOUSEHOLD_VIEWER)!;
    expect(ledger.recutFromPeriodStart).toBeNull();
    expect(ledger.duePostings).toEqual([]);
    expect(ctx.balanceOf(itemId)).toBe(ledger.postedBalanceCents);
  });
});

/**
 * A rule that matches many transactions walks the loan once: the rows go in first. Walking once per
 * row is quadratic, on the path an import runs.
 */
describe('a batch of links replays the loan once', () => {
  /**
   * How many times the loan's movements are read while linking `count` transactions. better-sqlite3
   * exposes no counter, so it is counted through the driver's own prepare.
   */
  function reads(merchant: string, count: number): number {
    const { itemId } = ctx.seedLoan({ balanceCents: 50_000_000 });
    saveLoanRule({ itemId, merchantContains: merchant, accountId: null, enabled: true });
    const txnIds: number[] = [];
    for (let index = 0; index < count; index += 1) {
      const day = String((index % 28) + 1).padStart(2, '0');
      txnIds.push(ctx.spend(merchant, -45_000, { date: `2026-08-${day}` }));
    }

    let seen = 0;
    const original = ctx.t.sqlite.prepare.bind(ctx.t.sqlite);
    const spy = vi.spyOn(ctx.t.sqlite, 'prepare').mockImplementation(((text: string) => {
      if (/"loan_payments"\."after_balance" from "loan_payments" inner join "transactions"/.test(text)) seen += 1;
      return original(text);
    }) as typeof ctx.t.sqlite.prepare);
    expect(applyPaymentMatchers(txnIds, new Date('2026-09-01T12:00:00.000Z'))).toBe(count);
    spy.mockRestore();
    return seen;
  }

  it('reads the movements as often for fifty rows as for one', () => {
    const one = reads('ALPHA FINANCE', 1);
    expect(one).toBeGreaterThan(0);
    expect(reads('BRAVO FINANCE', 50)).toBe(one);
  });
});
