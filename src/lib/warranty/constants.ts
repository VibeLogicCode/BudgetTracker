import { formatCents } from '@/lib/money';

/**
 * Client-safe warranty constants and wording helpers (Ruling P4): this module is imported
 * by client components, so it must stay PURE -- no @/db import, no native db driver, no I/O.
 *
 * Subscription wording (spec section 19.6). An item is a subscription when its TYPE has
 * is_subscription = 1. That flag changes only the words on screen; status derivation stays
 * in src/lib/warranty/expiry.ts and knows nothing about subscriptions (MUST-19.12).
 *
 * What a page or form calls a field lives beside it, in src/app/(app)/bills/words.ts.
 */

/** v1.2.2: the kinds an item type can be. Loans are dates + documents only -- no
 * balance math (spec section 17, decision recorded there). v1.12.0 adds a fifth, `bill`: an
 * item whose reminder data is an explicit SCHEDULE of due dates (bill_installments) rather
 * than a cadence, because a property tax bill falls due on irregular dates a municipality
 * picks and no interval expresses that. */
export const ITEM_KINDS = ['warranty', 'subscription', 'contract', 'loan', 'bill'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export function isItemKind(value: string): value is ItemKind {
  return (ITEM_KINDS as readonly string[]).includes(value);
}

/** A kind's own name, in notifications and on the type a new item is filed under. */
export const ITEM_KIND_LABELS: Record<ItemKind, string> = {
  warranty: 'Warranty',
  subscription: 'Subscription',
  contract: 'Contract',
  loan: 'Loan',
  bill: 'Bill',
};

/** What a kind's end date means: the one place any of the verbs is written (MUST-19.11). */
const EXPIRY_VERB: Record<ItemKind, string> = {
  warranty: 'expires',
  subscription: 'cancel by',
  contract: 'ends on',
  loan: 'paid off by',
  bill: 'ends on',
};

/** What a notification says: "expires 2027-03-01", "cancel by 2027-03-01". */
export function expiryPhraseForKind(kind: ItemKind, expiryDate: string): string {
  return `${EXPIRY_VERB[kind]} ${expiryDate}`;
}

/**
 * Ruling P4: the list page's sort control is rendered by a client component, so the sort
 * names themselves must not transitively import @/db or the native db driver -- src/lib/
 * warranty/search.ts (which does) re-exports these for server-side use instead of
 * redeclaring them.
 */
export type WarrantySort = 'expiry' | 'name' | 'purchase';
export const WARRANTY_SORTS: readonly WarrantySort[] = ['expiry', 'name', 'purchase'];

export function isWarrantySort(value: string): value is WarrantySort {
  return (WARRANTY_SORTS as readonly string[]).includes(value);
}

/**
 * v1.3.0 user request: billing cycle + amount for subscriptions and contracts only. Kept
 * here (not items.ts) for the same client-safety reason as everything else in this file --
 * the add/edit forms are client components and need the enum, the labels and the display
 * suffix without dragging in @/db.
 */
export const BILLING_CYCLES = ['monthly', 'annual'] as const;
export type BillingCycle = (typeof BILLING_CYCLES)[number];

export function isBillingCycle(value: string): value is BillingCycle {
  return (BILLING_CYCLES as readonly string[]).includes(value);
}

/**
 * v1.14.0 (spec BU, ruling P4). Which way a loan points. 'owed' is a debt the household owes --
 * every loan before this release, and every non-loan item forever. 'lent' is money someone owes
 * the household. Kept here (not loans.ts) for the same client-safety reason as everything else in
 * this file -- the item forms are client components and need the enum, the labels and the one
 * helper that owns the sign flip without dragging in @/db (tests/ops/client-bundle.test.ts).
 */
export const LOAN_DIRECTIONS = ['owed', 'lent'] as const;
export type LoanDirection = (typeof LOAN_DIRECTIONS)[number];

export function isLoanDirection(value: string): value is LoanDirection {
  return (LOAN_DIRECTIONS as readonly string[]).includes(value);
}

/**
 * The transaction's amount re-expressed in the loan's own frame. NEGATIVE always means "this
 * balance goes DOWN", whichever way the loan points. This is NOT the delta finally applied --
 * link() still clamps a repayment at the outstanding balance -- it is the SIGN and the
 * MAGNITUDE the clamp then works from.
 *
 *   owed, -100  ->  -100   money out pays the debt down      (today's behaviour, unchanged)
 *   owed, +100  ->  +100   money in is a disbursement        (today's behaviour, unchanged)
 *   lent, -100  ->  +100   money out lends more; they owe us more
 *   lent, +100  ->  -100   money in is a repayment
 */
export function loanSignedDelta(direction: LoanDirection, amountCents: number): number {
  // `|| 0` only ever fires on amountCents === 0: JS negation of 0 is -0, and Object.is(-0, 0)
  // is false, which would make a zero-amount transaction compare unequal to plain 0 downstream.
  return direction === 'lent' ? -amountCents || 0 : amountCents;
}

/** Sugar for loanSignedDelta(direction, amountCents) < 0. */
export function isLoanRepayment(direction: LoanDirection, amountCents: number): boolean {
  return loanSignedDelta(direction, amountCents) < 0;
}

/**
 * v2.1.0. Money on a loan that is spending as well: what the household pays back. Lending, being
 * paid back and borrowing are not. src/lib/spend-where.ts says the same in SQL.
 */
export function loanMoneyIsSpending(direction: LoanDirection, amountCents: number): boolean {
  return direction === 'owed' && amountCents < 0;
}

/** Has the other side figures of its own to check against? Money the household lent is followed here alone. */
export const lenderKeepsFigures = (direction: LoanDirection): boolean => direction === 'owed';

/** Who or what a loan is with, for a sentence: "Loan to Riley" and "Loan from Sam" are with Riley and Sam. */
const otherSide = (loanName: string): string => /^loan (?:to|from) (.+)$/i.exec(loanName.trim())?.[1] ?? loanName;

/** The name the app gives a transaction that is on a loan in full, told from the household's side. */
export function loanTransactionName(direction: LoanDirection, loanName: string, amountCents: number): string {
  const repayment = isLoanRepayment(direction, amountCents);
  const other = otherSide(loanName);
  if (direction === 'lent') return repayment ? `Repayment from ${other}` : `Loan to ${other}`;
  return repayment ? `Payment to ${other}` : `Borrowed from ${other}`;
}

/** The two answers to "Who owes", in the forms and in the transaction panel. */
export const LOAN_DIRECTION_LABELS: Record<LoanDirection, string> = {
  owed: 'We owe',
  lent: 'They owe us',
};

/**
 * v1.3.1: widened to include 'loan'. A loan's billing pair is its regular PAYMENT
 * -- the amount and the cadence, not an interest calculation.
 *
 * v1.12.0 (ruling B4): an ALLOWLIST, not a negation. This read `kind !== 'warranty'`, and a
 * negative gate is a gate that admits every kind nobody has thought of yet: adding 'bill' under
 * it would silently have handed a bill the cadence fields ruling C4 forbids, with no compiler
 * error and no test failure. A bill's schedule REPLACES the cadence; it never sits beside it.
 *
 * This is still the ENTIRE server-side rule. assertBillingMatchesKind() in items.ts calls this
 * predicate and the forms gate their fields on it, so one edit moves them together. The rule
 * lives here, in the app layer, rather than in SQL, because a CHECK on warranty_items cannot see
 * across to warranty_item_types.kind; drizzle/0005_billing_cycle.sql's own header says so, which
 * is why widening it needs no DDL and no table rebuild (MUST-11.6).
 */
export function billingAllowedForKind(kind: ItemKind): boolean {
  return kind === 'subscription' || kind === 'contract' || kind === 'loan';
}

/** v1.3.1: the four money columns are loan-only, by the same app-layer argument. */
export function loanFieldsAllowedForKind(kind: ItemKind): boolean {
  return kind === 'loan';
}

/**
 * Model, serial number and price describe a PHYSICAL PURCHASE, so they belong to `warranty`
 * and to nothing else. A loan has no model and no serial, and its money lives in the loan
 * columns; a subscription's and a contract's money live in the billing pair. Showing a bare
 * "Price" beside "Original amount" on a loan is what prompted this: the form asked for the
 * same fact twice under two names, and neither answer was the one the record keeps.
 *
 * Same app-layer argument as the two gates above: a CHECK on `warranty_items` cannot see
 * across to `warranty_item_types.kind`, so applicability is enforced here and in items.ts.
 *
 * NOTE for the edit form: this decides what a form OFFERS, never what it may hide. An item
 * whose type changed after it was saved can still hold a model or a price, and a field with a
 * value in it must stay on screen -- hiding a stored value is how data gets silently dropped
 * on the next save.
 */
export function productFieldsAllowedForKind(kind: ItemKind): boolean {
  return kind === 'warranty';
}

/**
 * v1.12.0: a due-date SCHEDULE instead of a cadence, and bills only. Property tax is two to six
 * installments a year on fixed, irregular dates a municipality sets; no cadence expresses that,
 * and a reminder that fires on the wrong day is worse than no reminder.
 *
 * Same "a gate decides what a form OFFERS, never what it may HIDE" note productFieldsAllowedForKind
 * carries: the detail page renders the Installments section whenever the item HAS installments,
 * whatever the kind (ruling B7). This predicate gates ADD and MARK PAID, not the section.
 */
export function installmentsAllowedForKind(kind: ItemKind): boolean {
  return kind === 'bill';
}

/**
 * v1.12.0: which kinds may carry merchant-matching rules at all. A matched transaction takes a
 * payment off a loan's balance, or marks a bill's earliest unpaid installment paid; for the
 * other three kinds there is nothing for a match to do.
 */
export function matchingAllowedForKind(kind: ItemKind): boolean {
  return kind === 'loan' || kind === 'bill';
}

/**
 * The user-approved per-kind label shown in place of a blank end date when an item is
 * open-ended (the "no end date" / Lifetime checkbox, i.e. isLifetime = true).
 */
const OPEN_ENDED_DISPLAY_LABEL: Record<ItemKind, string> = {
  warranty: 'Lifetime',
  subscription: 'Lifetime',
  contract: 'Ongoing',
  loan: 'Open-ended',
  bill: 'Ongoing',
};

export function openEndedDisplayLabel(kind: ItemKind): string {
  return OPEN_ENDED_DISPLAY_LABEL[kind];
}

/**
 * v1.12.0: the four states an installment can be in. Declared HERE rather than beside the data
 * layer in installments.ts for the Ruling P4 reason that governs this whole module: a client
 * component words them, so the type has to live somewhere that never imports @/db.
 *
 * The state is DERIVED at read time, never stored -- see installmentStateFor() -- so there is no
 * column that can disagree with the dates it is computed from.
 */
export type InstallmentState = 'paid' | 'overdue' | 'due_soon' | 'scheduled';

/**
 * v1.12.0. Replaces the string literal 'Payment matching only applies to loans.' that was
 * hard-coded in the action. Lives here with the rest of the kind wording, not in the
 * action: MUST-19.11 keeps user-facing kind wording in one place, and actions.ts has a test
 * asserting its exports are all actions -- a string constant exported from there breaks that
 * guard for no reason.
 */
export const MATCHING_KIND_ERROR = 'Payment matching only applies to loans and bills.';

/** v1.12.0: refused by addInstallment() in the data layer and by addInstallmentAction. */
export const INSTALLMENT_KIND_ERROR = 'A due-date schedule only applies to bills.';

/** Spec 2026-09-30 §2.1. The create form's optional pair for a bill: both, or neither. */
export const BILL_PAIR_ERROR = 'Enter both the amount due and the due date, or leave both blank.';

/**
 * v1.14.0 (spec BU, ruling P3). Refused by assertLoanDirectionMatchesKind() in
 * src/lib/warranty/items.ts, beside LOAN_KIND_ERROR's precedent -- 'owed' is the value every
 * non-loan row carries forever, so only writing 'lent' onto one is worth refusing.
 */
export const LOAN_DIRECTION_KIND_ERROR = 'Only a loan can be owed to us.';

/** Addendum A, ruling A2. A loan you lent out cannot begin with money arriving. */
export const LOAN_LENT_FIRST_ENTRY_ERROR = 'A loan you lent out starts with money going out.';

/** v2.1.0. A part of a transaction paid on a loan the household owes has to say what it was spent on. */
export const LOAN_PART_CATEGORY_ERROR = 'Pick a category too. Paying back a loan is spending.';

/** v2.1.0. A transaction is on loans and bills in full or by its parts, never both. */
export function countsInFullError(name: string): string {
  return `It already counts in full on ${name}. Unlink it there first.`;
}
export function countsInPartError(name: string): string {
  return `Part of it already counts on ${name}. Unlink it there first.`;
}

/** v2.1.0. Why this much of a transaction (both unsigned) cannot be on a loan, or null. The field and the save read the same. */
export function loanPartProblem(amountCents: number | null, wholeCents: number): string | null {
  if (amountCents === null || !Number.isInteger(amountCents) || amountCents <= 0) return 'Enter an amount above zero.';
  return amountCents > wholeCents ? `The whole transaction is ${formatCents(wholeCents)}. Enter that or less.` : null;
}

/** Addendum A, ruling A7: the double-submit guard for the create-a-loan path only. */
export const LOAN_ALREADY_LINKED_ERROR = 'That transaction is already assigned to a loan.';

/**
 * Review round (T9): createLoanFromTransaction's implicit-type fallback (src/lib/loans.ts) tries
 * "Loan", then "Loan (2)" through "Loan (5)" before giving up -- this is what a household sees
 * only in the vanishingly unlikely case that all six names are already taken by some other type.
 * Feature-worded on purpose (MUST-19.11): the raw ItemTypeError clash message names a type by
 * ITS OWN name, which reads as an internal detail here, not an instruction anyone can act on.
 */
export const LOAN_TYPE_UNAVAILABLE_ERROR = 'Could not add that loan. Add it from Bills & loans instead.';

/**
 * What a transaction did to a loan, in one line, for every way of putting it there. `amountCents` is
 * what of it is on the loan and `appliedCents` what that moved, both unsigned; `owingCents` is
 * everything owed now, or null when nobody gave the loan a balance. The days are in words already.
 */
export function loanSavedWords(input: {
  direction: LoanDirection;
  isRepayment: boolean;
  amountCents: number;
  appliedCents: number;
  owingCents: number | null;
  insideBalanceOf: string | null;
  day: string;
  isAhead: boolean;
}): string {
  if (input.owingCents === null) return 'Saved. This loan has no balance yet, so nothing moved.';
  if (input.isAhead) return `Saved. It counts from ${input.day}.`;
  if (input.insideBalanceOf !== null) return `Saved. It is already in the balance of ${input.insideBalanceOf}, so what is owed stays the same.`;
  const owed = input.direction === 'owed' ? 'what you owe' : 'what they owe';
  const amount = formatCents(input.appliedCents);
  if (!input.isRepayment) return `Saved. ${amount} was added to ${owed}.`;
  if (input.appliedCents === 0) return `Saved. Nothing was owed on ${input.day}, so nothing came off.`;
  const cleared = input.owingCents === 0;
  if (input.appliedCents < input.amountCents) {
    return `Saved. ${amount} of the ${formatCents(input.amountCents)} came off, because that was all that was owed.${cleared ? ' The loan is paid off.' : ''}`;
  }
  return cleared ? `Saved. ${amount} came off, and the loan is paid off.` : `Saved. ${amount} came off ${owed}.`;
}

/**
 * The sentence above the Payment matching rules table. Both arms keep MUST-14.6's budget
 * promise, because that is the thing a person is most likely to get wrong about this feature:
 * a matched payment is still a real transaction in the budget and in the reports.
 *
 * Only 'loan' and 'bill' are reachable -- matchingAllowedForKind() gates the whole card -- and
 * the other three fall through to the loan sentence rather than inventing a fourth string for a
 * screen nobody can reach.
 */
export function matchingBlurbForKind(kind: ItemKind, direction: LoanDirection = 'owed'): string {
  if (kind === 'bill') {
    return (
      "When a transaction's merchant contains this text, the app marks the next unpaid installment on this bill " +
      'as paid and records which transaction paid it. The payment still counts in your budget and in your reports.'
    );
  }
  // Only money that goes out is found by name, and on money the household lent that is lending more.
  if (!lenderKeepsFigures(direction)) {
    return 'Money that goes out to a name containing this text is added to this loan. Link what they pay back in Transactions.';
  }
  return (
    'Money that goes out to a name containing this text counts as a payment on this loan. It still counts in your ' +
    'budget and in your reports.'
  );
}
