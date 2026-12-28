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
  loanAssignedMessage,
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
    expect(matchingBlurbForKind('loan')).toContain('takes it off the balance');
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

  it('labels are written in the household’s voice and cover every value', () => {
    expect(LOAN_DIRECTIONS.map((d) => LOAN_DIRECTION_LABELS[d])).toEqual(['Borrowed — we owe them', 'Lent out — they owe us']);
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

describe('loanAssignedMessage (Addendum A, ruling A8)', () => {
  it('says what came off a loan the household owes', () => {
    expect(
      loanAssignedMessage({ direction: 'owed', isRepayment: true, appliedCents: 50_000, balanceAfterCents: 150_000 }),
    ).toBe('Assigned. $500.00 came off the balance.');
  });

  it('names the zero when an owed balance lands on it', () => {
    expect(
      loanAssignedMessage({ direction: 'owed', isRepayment: true, appliedCents: 50_000, balanceAfterCents: 0 }),
    ).toBe('Assigned. $500.00 came off; the balance is now $0.00.');
  });

  it('speaks in the other frame for a loan lent out (a repayment coming in)', () => {
    expect(
      loanAssignedMessage({ direction: 'lent', isRepayment: true, appliedCents: 50_000, balanceAfterCents: 50_000 }),
    ).toBe('Assigned. $500.00 came off what they owe.');
  });

  it('reports the balance going up when money went out on an owed loan (a disbursement)', () => {
    expect(
      loanAssignedMessage({ direction: 'owed', isRepayment: false, appliedCents: 50_000, balanceAfterCents: 150_000 }),
    ).toBe('Assigned. The balance went up $500.00 (money in).');
  });

  it('reports what a lent loan grows by when money goes out to them', () => {
    expect(
      loanAssignedMessage({ direction: 'lent', isRepayment: false, appliedCents: 50_000, balanceAfterCents: 50_000 }),
    ).toBe('Assigned. $500.00 added to what they owe.');
  });

  it('is honest when nothing moved', () => {
    expect(
      loanAssignedMessage({ direction: 'owed', isRepayment: false, appliedCents: 0, balanceAfterCents: null }),
    ).toBe('Assigned. The balance was unknown, so it did not move.');
    expect(
      loanAssignedMessage({ direction: 'owed', isRepayment: true, appliedCents: 0, balanceAfterCents: 0 }),
    ).toBe('Assigned. The balance was already $0.00, so nothing came off.');
  });
});
