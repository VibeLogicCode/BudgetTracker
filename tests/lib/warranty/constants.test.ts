import { describe, it, expect } from 'vitest';
import {
  BILLING_CYCLES,
  ITEM_KINDS,
  ITEM_KIND_LABELS,
  billingAllowedForKind,
  expiryPhraseForKind,
  isBillingCycle,
  isItemKind,
  loanFieldsAllowedForKind,
  productFieldsAllowedForKind,
  openEndedDisplayLabel,
  installmentsAllowedForKind,
  matchingAllowedForKind,
  INSTALLMENT_KIND_ERROR,
  MATCHING_KIND_ERROR,
  matchingBlurbForKind,
  LOAN_DIRECTIONS,
  LOAN_DIRECTION_LABELS,
  isLoanDirection,
  loanSignedDelta,
  isLoanRepayment,
  LOAN_LENT_FIRST_ENTRY_ERROR,
  LOAN_ALREADY_LINKED_ERROR,
  loanSavedWords,
} from '@/lib/warranty/constants';

describe('item kinds (v1.2.2 — Contracts & Coverage)', () => {
  it('lists the five kinds and recognises them with the guard', () => {
    expect(ITEM_KINDS).toEqual(['warranty', 'subscription', 'contract', 'loan', 'bill']);
    for (const kind of ITEM_KINDS) expect(isItemKind(kind)).toBe(true);
    expect(isItemKind('lease')).toBe(false);
  });

  it('has a human label for every kind, for the admin select', () => {
    expect(ITEM_KIND_LABELS).toEqual({
      warranty: 'Warranty',
      subscription: 'Subscription',
      contract: 'Contract',
      loan: 'Loan',
      bill: 'Bill',
    });
  });

  it('builds the expiry phrase for every kind', () => {
    expect(expiryPhraseForKind('warranty', '2027-03-01')).toBe('expires 2027-03-01');
    expect(expiryPhraseForKind('subscription', '2027-03-01')).toBe('cancel by 2027-03-01');
    expect(expiryPhraseForKind('contract', '2027-03-01')).toBe('ends on 2027-03-01');
    expect(expiryPhraseForKind('loan', '2027-03-01')).toBe('paid off by 2027-03-01');
    expect(expiryPhraseForKind('bill', '2027-03-01')).toBe('ends on 2027-03-01');
  });
});

// v1.3.0 user request: billing cycle + amount for subscriptions/contracts, and a per-kind
// open-ended DISPLAY label.
describe('billing cycle constants (v1.3.0)', () => {
  it('lists exactly monthly and annual, recognised by the guard', () => {
    expect(BILLING_CYCLES).toEqual(['monthly', 'annual']);
    expect(isBillingCycle('monthly')).toBe(true);
    expect(isBillingCycle('annual')).toBe(true);
    expect(isBillingCycle('weekly')).toBe(false);
  });

  // v1.3.1: widened to include 'loan' -- see the MUST-12.1 describe block below for the
  // full matrix.
  it('allows billing for subscription, contract and loan kinds, still not warranty', () => {
    expect(billingAllowedForKind('subscription')).toBe(true);
    expect(billingAllowedForKind('contract')).toBe(true);
    expect(billingAllowedForKind('loan')).toBe(true);
    expect(billingAllowedForKind('warranty')).toBe(false);
  });
});

describe('open-ended DISPLAY label per kind (v1.3.0)', () => {
  it('matches the user-approved matrix', () => {
    expect(openEndedDisplayLabel('warranty')).toBe('Lifetime');
    expect(openEndedDisplayLabel('subscription')).toBe('Lifetime');
    expect(openEndedDisplayLabel('contract')).toBe('Ongoing');
    expect(openEndedDisplayLabel('loan')).toBe('Open-ended');
    expect(openEndedDisplayLabel('bill')).toBe('Ongoing');
  });
});

describe('MUST-12.1 … MUST-12.4: the widened rule and the wording matrix', () => {
  it('billingAllowedForKind is true for loan and still false for warranty', () => {
    expect(billingAllowedForKind('loan')).toBe(true);
    expect(billingAllowedForKind('subscription')).toBe(true);
    expect(billingAllowedForKind('contract')).toBe(true);
    expect(billingAllowedForKind('warranty')).toBe(false);
  });

  it('loanFieldsAllowedForKind is true for loan alone', () => {
    expect(ITEM_KINDS.filter((kind) => loanFieldsAllowedForKind(kind))).toEqual(['loan']);
  });
});

describe('client safety (Ruling P4)', () => {
  it('imports nothing from the database layer', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const source = fs.readFileSync(path.join(process.cwd(), 'src/lib/warranty/constants.ts'), 'utf8');
    // A client component imports this module; a db import would pull better-sqlite3
    // into the browser bundle.
    expect(source).not.toMatch(/from '@\/db\//);
    expect(source).not.toMatch(/better-sqlite3|drizzle-orm/);
  });
});

describe('v1.10.2: product-field applicability', () => {
  it('confines model, serial and price to a physical purchase', () => {
    expect(productFieldsAllowedForKind('warranty')).toBe(true);
    for (const kind of ['subscription', 'contract', 'loan'] as const) {
      expect(productFieldsAllowedForKind(kind)).toBe(false);
    }
  });
});

/**
 * v1.12.0: five kinds against five gates, written as a TABLE rather than as five assertions.
 * The table is the point. billingAllowedForKind used to read `kind !== 'warranty'`, and a
 * negative gate silently admits every kind nobody has thought of yet -- adding 'bill' under it
 * would have handed a bill the cadence fields ruling C4 forbids. A table fails loudly the moment
 * a sixth kind is added without a decision about each gate (ruling B4).
 */
describe('the five kinds against the five applicability gates', () => {
  const expected: Record<
    string,
    { billing: boolean; loan: boolean; product: boolean; installments: boolean; matching: boolean }
  > = {
    warranty: { billing: false, loan: false, product: true, installments: false, matching: false },
    subscription: { billing: true, loan: false, product: false, installments: false, matching: false },
    contract: { billing: true, loan: false, product: false, installments: false, matching: false },
    loan: { billing: true, loan: true, product: false, installments: false, matching: true },
    bill: { billing: false, loan: false, product: false, installments: true, matching: true },
  };

  it('has a row for every kind and a kind for every row', () => {
    expect([...ITEM_KINDS].sort()).toEqual(Object.keys(expected).sort());
  });

  for (const kind of ITEM_KINDS) {
    it(`${kind}`, () => {
      const row = expected[kind];
      expect({
        billing: billingAllowedForKind(kind),
        loan: loanFieldsAllowedForKind(kind),
        product: productFieldsAllowedForKind(kind),
        installments: installmentsAllowedForKind(kind),
        matching: matchingAllowedForKind(kind),
      }).toEqual(row);
    });
  }

  it('every Record<ItemKind, ...> matrix is total, which is what the compiler enforces', () => {
    for (const kind of ITEM_KINDS) {
      expect(typeof ITEM_KIND_LABELS[kind]).toBe('string');
      expect(ITEM_KIND_LABELS[kind].length).toBeGreaterThan(0);
      expect(typeof openEndedDisplayLabel(kind)).toBe('string');
    }
    expect(Object.keys(ITEM_KIND_LABELS)).toHaveLength(5);
  });

  it('names both refusals and both matching blurbs in one place (MUST-19.11)', () => {
    expect(MATCHING_KIND_ERROR).toBe('Payment matching only applies to loans and bills.');
    expect(INSTALLMENT_KIND_ERROR).toBe('A due-date schedule only applies to bills.');
    expect(matchingBlurbForKind('loan')).toContain('counts as a payment on this loan');
    // Only money that goes out is found by name, and on money we lent that is lending more.
    expect(matchingBlurbForKind('loan', 'lent')).toContain('is added to this loan');
    expect(matchingBlurbForKind('loan', 'lent')).toContain('Link what they pay back in Transactions');
    expect(matchingBlurbForKind('bill')).toContain('next unpaid installment');
    expect(matchingBlurbForKind('bill')).not.toContain('balance');
    // Both blurbs must keep the budget promise MUST-14.6 requires above the rules table.
    expect(matchingBlurbForKind('loan')).toContain('still counts in your budget');
    expect(matchingBlurbForKind('bill')).toContain('still counts in your budget');
  });
});

describe('loanSignedDelta (spec BU, ruling P4)', () => {
  it('is the identity for an owed loan, so today’s behaviour is unchanged by construction', () => {
    expect(loanSignedDelta('owed', -50_000)).toBe(-50_000);
    expect(loanSignedDelta('owed', 50_000)).toBe(50_000);
    expect(loanSignedDelta('owed', 0)).toBe(0);
  });

  it('negates for a lent loan: money out lends more, money in repays', () => {
    expect(loanSignedDelta('lent', -50_000)).toBe(50_000);
    expect(loanSignedDelta('lent', 50_000)).toBe(-50_000);
    expect(loanSignedDelta('lent', 0)).toBe(0);
  });

  it('isLoanRepayment reads "this balance goes down" in either frame', () => {
    expect(isLoanRepayment('owed', -50_000)).toBe(true);
    expect(isLoanRepayment('owed', 50_000)).toBe(false);
    expect(isLoanRepayment('lent', -50_000)).toBe(false);
    expect(isLoanRepayment('lent', 50_000)).toBe(true);
  });

  it('labels answer “Who owes” and cover every value', () => {
    expect(LOAN_DIRECTIONS.map((d) => LOAN_DIRECTION_LABELS[d])).toEqual(['We owe', 'They owe us']);
    expect(isLoanDirection('owed')).toBe(true);
    expect(isLoanDirection('lent')).toBe(true);
    expect(isLoanDirection('given')).toBe(false);
  });
});

describe('Addendum A refusal wording (rulings A2, A7)', () => {
  it('is exactly the sentence the Interfaces block pins', () => {
    expect(LOAN_LENT_FIRST_ENTRY_ERROR).toBe('A loan you lent out starts with money going out.');
    expect(LOAN_ALREADY_LINKED_ERROR).toBe('That transaction is already assigned to a loan.');
  });
});

describe('loanSavedWords (v2.3.0)', () => {
  /** $500.00 paid back on a loan the household owes, which leaves something owing. */
  const say = (over: Partial<Parameters<typeof loanSavedWords>[0]> = {}) =>
    loanSavedWords({
      direction: 'owed',
      isRepayment: true,
      amountCents: 50_000,
      appliedCents: 50_000,
      owingCents: 150_000,
      insideBalanceOf: null,
      day: 'Mar 9',
      isAhead: false,
      ...over,
    });

  it.each([
    ['paid back', {}, 'Saved. $500.00 came off what you owe.'],
    ['paid back to us', { direction: 'lent' }, 'Saved. $500.00 came off what they owe.'],
    ['borrowed', { isRepayment: false }, 'Saved. $500.00 was added to what you owe.'],
    ['lent', { direction: 'lent', isRepayment: false }, 'Saved. $500.00 was added to what they owe.'],
    ['the last of it', { owingCents: 0 }, 'Saved. $500.00 came off, and the loan is paid off.'],
    ['more than was owed', { appliedCents: 20_000, owingCents: 0 }, 'Saved. $200.00 of the $500.00 came off, because that was all that was owed. The loan is paid off.'],
    ['more than was owed then, and more lent since', { appliedCents: 20_000 }, 'Saved. $200.00 of the $500.00 came off, because that was all that was owed.'],
    ['nothing owed that day', { appliedCents: 0, owingCents: 0 }, 'Saved. Nothing was owed on Mar 9, so nothing came off.'],
    ['in the balance already', { appliedCents: 0, insideBalanceOf: 'Mar 10' }, 'Saved. It is already in the balance of Mar 10, so what is owed stays the same.'],
    ['a day to come', { appliedCents: 0, day: 'Apr 2', isAhead: true }, 'Saved. It counts from Apr 2.'],
    ['no balance', { appliedCents: 0, owingCents: null }, 'Saved. This loan has no balance yet, so nothing moved.'],
  ] as const)('%s', (_when, over, words) => {
    expect(say(over)).toBe(words);
  });
});
