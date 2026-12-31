import { describe, it, expect, afterEach } from 'vitest';
import { createSeededTestDb, insertTestAccount, insertTestUser, type TestDb } from '../../helpers/db';
import { listItemTypes } from '@/lib/warranty/types';
import { createWarrantyItem } from '@/lib/warranty/items';
import { createManualTransaction } from '@/lib/transactions';
import { assignTransactionToLoan, listLoanAnchors, listLoanSummaries, loanHistory, loanLedger, postDueInterest, setLoanAnchor } from '@/lib/loans';
import { HOUSEHOLD_VIEWER } from '@/lib/auth/viewer';

let current: TestDb | null = null;
afterEach(() => {
  current?.cleanup();
  current = null;
});

const loanTypeId = (): number => listItemTypes().find((type) => type.kind === 'loan')!.id;

function mortgage(over: Record<string, unknown> = {}): { itemId: number; user: number; accountId: number } {
  current = createSeededTestDb();
  const user = insertTestUser(current.db, { role: 'admin' });
  const accountId = insertTestAccount(current.db, { name: 'Chequing' });
  const itemId = createWarrantyItem({
    name: 'Mortgage',
    vendor: null,
    model: null,
    serial: null,
    purchaseDate: '2026-01-01',
    warrantyMonths: null,
    isLifetime: false,
    priceCents: null,
    ownerUserId: user,
    transactionId: null,
    typeId: loanTypeId(),
    notes: null,
    /*
      A rate cannot be saved without saying how it is charged, so the fixture supplies that and then
      clears it with setBasis: an older install still holds loans like that.
    */
    interestRateBps: 500, interestRateBasis: 'apr_monthly',
    ...over,
  } as Parameters<typeof createWarrantyItem>[0]);
  setBasis(itemId, null);
  return { itemId, user, accountId };
}

const setBasis = (itemId: number, basis: string | null): void => {
  current!.sqlite.prepare('update warranty_items set interest_rate_basis = ? where id = ?').run(basis, itemId);
};

const loanOf = (itemId: number, today = '2026-02-28') =>
  listLoanSummaries(today, HOUSEHOLD_VIEWER).find((loan) => loan.itemId === itemId)!;
const historyOf = (itemId: number, today = '2026-02-28') => loanHistory(itemId, today, HOUSEHOLD_VIEWER)!;

/**
 * A loan whose rate was typed before the app asked how it is charged works out NOTHING. Guessing a
 * period would understate a monthly-quoted rate twelve-fold.
 */
describe('listLoanSummaries: a loan with no basis is untouched', () => {
  it('reports no interest at all', () => {
    const { itemId, user } = mortgage();
    setLoanAnchor({ itemId, asOfDate: '2026-01-01', balanceCents: 30_000_000, source: 'form', actorUserId: user });
    expect(loanOf(itemId).accruedCents).toBe(0);
    expect(historyOf(itemId).interestPostedSinceStartCents).toBe(0);
    expect(loanOf(itemId).owingTodayCents).toBe(30_000_000);
  });

  it('still reports its balance exactly as before', () => {
    const { itemId, user } = mortgage();
    setLoanAnchor({ itemId, asOfDate: '2026-01-01', balanceCents: 30_000_000, source: 'form', actorUserId: user });
    expect(loanOf(itemId).currentBalanceCents).toBe(30_000_000);
  });
});

describe('listLoanSummaries: interest once a basis is set', () => {
  it('works out what is owed now, from the checked figure forward', () => {
    const { itemId, user, accountId } = mortgage();
    setBasis(itemId, 'apr_monthly');
    setLoanAnchor({ itemId, asOfDate: '2026-01-01', balanceCents: 30_000_000, source: 'reconcile', actorUserId: user });
    const txnId = createManualTransaction({
      accountId,
      date: '2026-01-15',
      description: 'MORTGAGE',
      amountCents: -180_000,
      categoryId: null,
      attributedUserId: user,
      userId: user,
      actorRole: 'admin',
    });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId });

    /*
      Fourteen days at 30,000,000 and sixteen at 29,820,000 (today is not over) average 29,904,000.
      A twelfth of 5% on that, for 30 of 31 days, is 120,581.
    */
    expect(loanOf(itemId, '2026-01-31').owingTodayCents).toBe(29_940_581);
  });

  /** The figure a household checks against its statement. */
  it('reports this month, and a year at the balance as it stands', () => {
    const { itemId, user } = mortgage();
    setBasis(itemId, 'apr_monthly');
    setLoanAnchor({ itemId, asOfDate: '2026-01-01', balanceCents: 30_000_000, source: 'reconcile', actorUserId: user });
    const history = historyOf(itemId, '2026-01-31');
    expect(history.interestThisPeriodCents).toBe(125_000);
    expect(history.yearAtThisBalanceCents).toBe(125_000 * 12);
  });

  /** The Canadian convention, about 1% a month below rate/12 -- the reason it is its own basis. */
  it('charges less on the semi-annual basis than on rate over twelve', () => {
    const { itemId, user } = mortgage();
    setBasis(itemId, 'apr_semiannual');
    setLoanAnchor({ itemId, asOfDate: '2026-01-01', balanceCents: 30_000_000, source: 'reconcile', actorUserId: user });
    const charge = historyOf(itemId, '2026-01-31').interestThisPeriodCents;
    expect(charge).toBeGreaterThan(123_000);
    expect(charge).toBeLessThan(125_000);
  });

  it('reports an interest-free loan as charging nothing, without hiding it', () => {
    const { itemId, user } = mortgage({ interestRateBps: 0 });
    setBasis(itemId, 'none');
    setLoanAnchor({ itemId, asOfDate: '2026-01-01', balanceCents: 30_000_000, source: 'reconcile', actorUserId: user });
    const history = historyOf(itemId);
    expect(history.interestThisPeriodCents).toBe(0);
    expect(history.owingCents).toBe(30_000_000);
    expect(loanOf(itemId).accruedCents).toBe(0);
  });

  /** No checked figure means no starting point. */
  it('reports nothing for a loan with a basis but no balance', () => {
    const { itemId } = mortgage();
    setBasis(itemId, 'apr_monthly');
    expect(loanHistory(itemId, '2026-02-28', HOUSEHOLD_VIEWER)).toBeNull();
    expect(loanOf(itemId).owingTodayCents).toBeNull();
    expect(loanOf(itemId).accruedCents).toBe(0);
  });

  /** A dashboard and a loan page printing different balances is what one walk exists to prevent. */
  it('agrees with the loan ledger, figure for figure', () => {
    const { itemId, user } = mortgage();
    setBasis(itemId, 'apr_monthly');
    setLoanAnchor({ itemId, asOfDate: '2026-01-01', balanceCents: 30_000_000, source: 'reconcile', actorUserId: user });
    current!.sqlite
      .prepare(
        `insert into loan_rate_history (item_id, effective_from, rate_bps, basis, created_at)
         values (?, '2026-01-01', 500, 'apr_monthly', '2026-01-01T00:00:00.000Z')`,
      )
      .run(itemId);
    const summary = loanOf(itemId, '2026-03-31');
    const ledger = loanLedger(itemId, '2026-03-31', HOUSEHOLD_VIEWER)!;
    expect(summary.owingTodayCents).toBe(ledger.owingCents);
    expect(historyOf(itemId, '2026-03-31').yearAtThisBalanceCents).toBe(ledger.yearAtThisBalanceCents);
  });

  it('is read only by a viewer who can open the loan (v1.64.1)', () => {
    const { itemId, user } = mortgage();
    setBasis(itemId, 'apr_monthly');
    setLoanAnchor({ itemId, asOfDate: '2026-01-01', balanceCents: 30_000_000, source: 'reconcile', actorUserId: user });
    const other = insertTestUser(current!.db, { name: 'Sam', username: 'sam', role: 'member' });
    expect(loanLedger(itemId, '2026-03-31', { id: other, role: 'member', visibility: 'self' })).toBeNull();
    expect(loanLedger(itemId, '2026-03-31', { id: other, role: 'member', visibility: 'household' })).not.toBeNull();
    expect(loanLedger(itemId, '2026-03-31', { id: user, role: 'member', visibility: 'self' })).not.toBeNull();
  });
});

/** What a screen may say about checking: the day of the newest balance, and whether it is old. */
describe('listLoanSummaries: the checked balance', () => {
  it('says which day the newest balance is for', () => {
    const { itemId, user } = mortgage();
    setLoanAnchor({ itemId, asOfDate: '2026-01-01', balanceCents: 30_000_000, source: 'form', actorUserId: user });
    expect(loanOf(itemId).checkedOn).toBe('2026-01-01');
    setLoanAnchor({ itemId, asOfDate: '2026-02-01', balanceCents: 29_900_000, source: 'reconcile', actorUserId: user });
    expect(loanOf(itemId).checkedOn).toBe('2026-02-01');
  });

  /** Two missed statements. One rule for every loan and every basis. */
  it('calls a balance old after two months', () => {
    const { itemId, user } = mortgage();
    setLoanAnchor({ itemId, asOfDate: '2026-01-01', balanceCents: 30_000_000, source: 'reconcile', actorUserId: user });
    expect(loanOf(itemId, '2026-02-15').checkIsOld).toBe(false);
    expect(loanOf(itemId, '2026-04-15').checkIsOld).toBe(true);
  });

  it('keeps the interest a statement printed with its own balance', () => {
    const { itemId, user } = mortgage();
    setLoanAnchor({ itemId, asOfDate: '2026-01-01', balanceCents: 30_000_000, source: 'reconcile', actorUserId: user });
    setLoanAnchor({ itemId, asOfDate: '2026-02-01', balanceCents: 29_950_000, source: 'reconcile', actorUserId: user, statedInterestCents: 125_104 });
    expect(listLoanAnchors(itemId).map((row) => row.statedInterestCents)).toEqual([null, 125_104]);
  });
});

/** Interest charged is counted once, and paying some of it does not make the charge larger. */
describe('the interest figures and what is owed add up', () => {
  function charged(): { itemId: number; user: number; accountId: number } {
    const made = mortgage();
    setLoanAnchor({
      itemId: made.itemId,
      asOfDate: '2026-01-01',
      balanceCents: 30_000_000,
      source: 'reconcile',
      actorUserId: made.user,
    });
    setBasis(made.itemId, 'apr_monthly');
    return made;
  }

  it('counts interest charged and unpaid once, not twice', () => {
    const { itemId } = charged();
    const history = historyOf(itemId, '2026-04-20');
    // Months have closed since the statement and nothing has been paid against any of them.
    expect(history.interestPostedSinceStartCents).toBeGreaterThan(0);
    expect(history.accruedCents).toBeGreaterThan(0);
    expect(loanOf(itemId, '2026-04-20').owingTodayCents).toBe(30_000_000 + history.interestPostedSinceStartCents + history.accruedCents);
  });

  it('reports everything charged since the statement, paid or not', () => {
    const { itemId, user, accountId } = charged();
    const txnId = createManualTransaction({
      accountId,
      date: '2026-03-10',
      description: 'MORTGAGE PAYMENT',
      amountCents: -200_000,
      categoryId: null,
      attributedUserId: user,
      userId: user,
      actorRole: 'admin',
    });
    assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId });

    const history = historyOf(itemId, '2026-04-20');
    expect(history.interestPaidToDateCents).toBeGreaterThan(0);
    expect(history.interestPaidToDateCents).toBeLessThan(history.interestPostedSinceStartCents);
    expect(history.owingCents).toBe(30_000_000 - 200_000 + history.interestPostedSinceStartCents + history.accruedCents);
  });
});

/**
 * Review A7. When a loan has a basis but no rate-history row, the item's own columns are the
 * fallback -- deliberately, because a period with no rate charges nothing and the loan would
 * otherwise stop earning interest silently. But the fallback substituted 0 for a MISSING rate,
 * which writes "this loan is interest-free" into closed periods forever. A missing rate has no
 * ledger at all.
 */
describe('a rate that is missing, not zero', () => {
  function rateless(): { itemId: number; user: number } {
    const { itemId, user } = mortgage();
    setLoanAnchor({ itemId, asOfDate: '2026-01-01', balanceCents: 30_000_000, source: 'form', actorUserId: user });
    setBasis(itemId, 'apr_monthly');
    current!.sqlite.prepare('update warranty_items set interest_rate_bps = null where id = ?').run(itemId);
    current!.sqlite.prepare('delete from loan_rate_history where item_id = ?').run(itemId);
    current!.sqlite.prepare('delete from loan_postings where item_id = ?').run(itemId);
    return { itemId, user };
  }

  it('shows no ledger rather than claiming nothing is owed in interest', () => {
    const { itemId } = rateless();
    expect(loanLedger(itemId, '2026-04-20', HOUSEHOLD_VIEWER)).toBeNull();
    expect(loanOf(itemId, '2026-04-20').accruedCents).toBe(0);
    expect(loanOf(itemId, '2026-04-20').owingTodayCents).toBe(30_000_000);
  });

  it('posts nothing into the history', () => {
    const { itemId } = rateless();
    expect(postDueInterest(itemId, '2026-04-20').posted).toEqual([]);
    expect(current!.sqlite.prepare('select count(*) as n from loan_postings where item_id = ?').get(itemId)).toEqual({
      n: 0,
    });
  });

  /** A rate of zero that somebody actually typed is a different claim, and it still computes. */
  it('still computes for a rate that really is zero', () => {
    const { itemId } = rateless();
    current!.sqlite.prepare('update warranty_items set interest_rate_bps = 0 where id = ?').run(itemId);
    expect(loanLedger(itemId, '2026-04-20', HOUSEHOLD_VIEWER)).not.toBeNull();
  });
});
