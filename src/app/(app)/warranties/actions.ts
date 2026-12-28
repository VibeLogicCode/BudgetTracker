'use server';

import { headers } from 'next/headers';
import { createHash } from 'node:crypto';
import { getDb } from '@/db/client';
import { warrantyReceipts } from '@/db/schema';
import { writeReceiptFile } from '@/lib/warranty/receipts';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { z } from '@/lib/zod';
import BetterSqlite3 from 'better-sqlite3';
import { appendAudit } from '@/lib/audit';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { NOT_YOURS_ERROR, SELF_ONLY_ERROR, canActOnOwner, isSelfScoped } from '@/lib/auth/viewer';
import { transactionAccountError } from '@/lib/accounts';
import { nowIso } from '@/lib/clock';
import { isIsoDate, todayIso } from '@/lib/dates';
import {
  MAX_RULES_PER_LOAN,
  assignTransactionToLoan,
  backfillLoanRule,
  checkLoanBackfill,
  deleteLoanRule,
  listLoanRules,
  recomputeLoanBalance,
  loanRuleReach,
  saveLoanRule,
  unlinkItemTransaction,
} from '@/lib/loans';
import { formatCents, parseAmountToCents } from '@/lib/money';
import {
  attachStagedReceipts,
  countReceiptsWithSha,
  createWarrantyItem,
  deleteWarrantyItem,
  deleteWarrantyReceipt,
  getWarrantyItem,
  getWarrantyReceipt,
  resetReceiptForReOcr,
  updateWarrantyItem,
  warrantyInputSchema,
  type StagedReceiptRef,
} from '@/lib/warranty/items';
import { MAX_FILES_PER_UPLOAD } from '@/lib/warranty/receipts';
import { STAGING_ID_RE } from '@/lib/warranty/staging';
import { sniffReceiptType } from '@/lib/warranty/sniff';
import { findItemType } from '@/lib/warranty/types';
import {
  addInstallment,
  listInstallments,
  markInstallmentPaid,
  removeInstallment,
  unmarkInstallmentPaid,
  INSTALLMENT_DUE_SOON_DAYS,
} from '@/lib/warranty/installments';
import {
  BILL_PAIR_ERROR,
  ITEM_KIND_LABELS,
  ITEM_TYPE_IMMUTABLE_ERROR,
  isBillingCycle,
  isLoanDirection,
  INSTALLMENT_KIND_ERROR,
  MATCHING_KIND_ERROR,
  installmentsAllowedForKind,
  matchingAllowedForKind,
  LOAN_DIRECTION_LABELS,
  type BillingCycle,
  type ItemKind,
  type LoanDirection,
} from '@/lib/warranty/constants';
import { INTEREST_BASES, type InterestBasis } from '@/lib/loans/interest';
import { attachStatementReceipt, rememberStatementCsvColumns, retractLoanAnchor, setLoanAnchor } from '@/lib/loans';
import { createManualTransaction } from '@/lib/transactions';

export interface WarrantyActionState {
  error?: string;
  message?: string;
}

/**
 * CROSS_ORIGIN_ERROR is deliberately NOT re-exported here: Next 15 allows only async
 * function exports from a 'use server' file. `next build` fails on any other export from a
 * module carrying this directive, and npm test/typecheck cannot catch that class of error.
 * The canonical string lives in @/lib/auth/csrf (a plain module) and is imported directly by
 * both this file and its test.
 */

/**
 * Warranty items are household-VISIBLE and owner-EDITABLE (v1.13.0, ruling R3, spec
 * docs/superpowers/specs/2026-08-27-kids-scope-and-household-features-design.md).
 *
 * This file used to say: "owner_user_id is ATTRIBUTION, not access control, so there is deliberately
 * no requireAdmin() anywhere in this file." That was defensible for two adults and wrong for a
 * household with a fourteen-year-old and a login each: it meant any signed-in member could delete any
 * other member's item and its receipts, and no row recorded who did it (review 2026-08-27, SEC-2).
 *
 * What changed, and only this: the two DESTRUCTIVE actions are now owner-or-admin, via
 * canActOnOwner() in @/lib/auth/viewer, and both append an audit_log row. Creating and EDITING an
 * item stay open to every member who sees the whole household -- a household shares its
 * subscriptions and its contracts, and requiring an admin to fix a typo would be the wrong lesson
 * from a deletion problem. A self-only member changes no item at all. There is still
 * no requireAdmin() in this file, and that is still deliberate. Changing an item's type is likewise
 * not an admin action (type-deltas.md T8 / MUST-19.15). Only the type LIST is admin-maintained
 * (settings/item-types).
 */

const idField = z.coerce.number().int().positive();

const stagedSchema = z
  .array(
    z.object({
      stagingId: z.string().regex(STAGING_ID_RE),
      originalFilename: z.string().trim().min(1).max(255),
    }),
  )
  // M4: an unbounded array would otherwise reach the write transaction untouched.
  .max(MAX_FILES_PER_UPLOAD);

const UPLOAD_INVALID_ERROR = 'That upload is no longer valid — please choose the files again.';
const RECEIPT_READER_BUSY_ERROR = 'The receipt reader is busy. Try again in a few minutes.';

/**
 * IMPORTANT 2: `JSON.parse` throws a raw SyntaxError ("Unexpected token…") and
 * `stagedSchema.parse` throws a ZodError whose `.message` is a JSON dump. Neither is fit to
 * show a user. Both collapse to the same written message here; safeParse (not parse) means
 * a malformed payload never reaches messageOf()/failure()'s generic "is this a real Error"
 * fallback with the wrong text attached.
 */
function readStaged(formData: FormData): StagedReceiptRef[] {
  const raw = String(formData.get('staged') ?? '[]');
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(UPLOAD_INVALID_ERROR);
  }
  const parsed = stagedSchema.safeParse(json);
  if (!parsed.success) throw new Error(UPLOAD_INVALID_ERROR);
  return parsed.data;
}

/** One sentence for an installment amount that does not parse, on the create form and the detail page. */
const AMOUNT_NOT_A_NUMBER = 'Amount is not a number.';

/**
 * Spec 2026-09-30 §2.1. A bill's first amount and due date, as an optional PAIR: both present
 * writes the first installment, both blank writes none, one of each is refused, and an amount that
 * does not parse is its own refusal -- a person who filled in both must not be told to fill in
 * both. Called only where installments are allowed, so a stale form posting the fields for a
 * warranty saves the warranty and ignores them, half a pair and a garbage amount included.
 */
function readFirstInstallment(
  formData: FormData,
): { dueDate: string; amountCents: number } | null | 'half' | 'not_a_number' {
  const dueDate = str(formData, 'dueDate').trim();
  const rawAmount = str(formData, 'amountDue').trim();
  if (dueDate === '' && rawAmount === '') return null;
  if (dueDate === '' || rawAmount === '') return 'half';
  const cents = parseAmountToCents(rawAmount);
  if (cents === null) return 'not_a_number';
  // Magnitude, as addInstallmentAction does: a person typing -312.44 means the size of the bill.
  return { dueDate, amountCents: Math.abs(cents) };
}

function str(formData: FormData, key: string): string {
  return String(formData.get(key) ?? '');
}

/** '' -> null; anything else must parse as money, as a positive magnitude (§17.26). */
function readPriceCents(formData: FormData): number | null {
  const raw = str(formData, 'price').trim();
  if (raw.length === 0) return null;
  const cents = parseAmountToCents(raw);
  if (cents === null) throw new Error('Price is not a number.');
  return Math.abs(cents);
}

/** '' -> null; anything else must be one of the two billing cycle values (§ user request). */
function readBillingCycle(formData: FormData): BillingCycle | null {
  const raw = str(formData, 'billingCycle').trim();
  if (raw.length === 0) return null;
  if (!isBillingCycle(raw)) throw new Error('Billing must be Monthly or Annual.');
  return raw;
}

/**
 * v1.14.0 (spec BU). Same shape as readBillingCycle above: '' means "no seed" -> the default.
 * Fix round (review C, item 4): the refusal message used to re-type the two direction labels
 * as a literal, a second place carrying wording LOAN_DIRECTION_LABELS already owns. Interpolated
 * instead, so the two spellings cannot drift apart.
 */
function readLoanDirection(formData: FormData): LoanDirection {
  const raw = str(formData, 'loanDirection').trim();
  if (raw === '') return 'owed';
  if (!isLoanDirection(raw)) {
    throw new Error(`Direction must be "${LOAN_DIRECTION_LABELS.owed}" or "${LOAN_DIRECTION_LABELS.lent}".`);
  }
  return raw;
}

/** '' -> null; anything else must parse as money, as a non-negative magnitude, same as price. */
function readBillingAmountCents(formData: FormData): number | null {
  const raw = str(formData, 'billingAmount').trim();
  if (raw.length === 0) return null;
  const cents = parseAmountToCents(raw);
  if (cents === null) throw new Error('The amount is not a number.');
  return Math.abs(cents);
}

/** '' -> null; anything else must parse as money, as a non-negative magnitude, same as price. */
function readPrincipalCents(formData: FormData): number | null {
  const raw = str(formData, 'principal').trim();
  if (raw.length === 0) return null;
  const cents = parseAmountToCents(raw);
  if (cents === null) throw new Error('The original amount is not a number.');
  return Math.abs(cents);
}

/**
 * MUST-14.4: parsed as a decimal PERCENT and stored as BASIS POINTS -- 5.49% is 549. The
 * 0-10000% range is checked here, in zod, and again by the CHECK in 0007.
 * MUST-13.1: this is the only arithmetic the rate is ever subject to, and it is a unit
 * conversion at the form boundary, not a calculation.
 */
function readInterestRateBps(formData: FormData): number | null {
  const raw = str(formData, 'interestRate').trim();
  if (raw.length === 0) return null;
  const percent = Number(raw);
  if (!Number.isFinite(percent)) throw new Error('The interest rate is not a number.');
  if (percent < 0 || percent > 10_000) throw new Error('That rate is out of range.');
  return Math.round(percent * 100);
}

/**
 * The rate basis, as a value the item layer will accept. An empty select is NULL -- "nobody has
 * told us" -- which is the value every existing loan carries and the one that computes nothing.
 * Anything unrecognised is refused rather than coerced: this is the field that decides whether a
 * rate means per year or per month, so a silent fallback would be a twelve-times error.
 */
function readInterestRateBasis(formData: FormData, rateBps: number | null): InterestBasis | null {
  const raw = str(formData, 'interestRateBasis').trim();
  if (raw.length === 0) return null;
  /*
    v1.48.0, D1's other half. The select now carries a default, so it posts a value whether or not
    a rate was typed -- and a basis with no rate to charge is refused by the item layer. No rate
    means no basis: there is nothing for it to describe.
  */
  if (rateBps === null || rateBps === 0) return null;
  if (!(INTEREST_BASES as readonly string[]).includes(raw)) throw new Error('That is not a way a rate can be charged.');
  return raw as InterestBasis;
}

/**
 * v1.48.0, ledger spec D3/C1/R2. The three dates and the one day-number the ledger needs.
 *
 * Each is optional and each is REFUSED rather than coerced when it is present and wrong -- the
 * same rule readInterestRateBasis follows, and for the same reason: a silently wrong date here
 * moves a statement, and a silently wrong posting day moves a whole cycle.
 */
function readIsoDate(formData: FormData, field: string): string | null {
  const raw = str(formData, field).trim();
  if (raw.length === 0) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error('Enter that date as YYYY-MM-DD.');
  return raw;
}

function readPostingDay(formData: FormData): number | null {
  const raw = str(formData, 'postingDay').trim();
  if (raw.length === 0) return null;
  const day = Number(raw);
  if (!Number.isInteger(day) || day < 1 || day > 31) throw new Error('The posting day must be a day of the month, 1 to 31.');
  return day;
}

function readBalanceCents(formData: FormData): number | null {
  const raw = str(formData, 'currentBalance').trim();
  if (raw.length === 0) return null;
  const cents = parseAmountToCents(raw);
  if (cents === null) throw new Error('The balance is not a number.');
  return Math.abs(cents);
}

/**
 * Fix wave item 4: `currentBalanceSeed` is a hidden field warranty-detail-client.tsx posts
 * alongside the visible one, carrying the balance the form was RENDERED with (the item prop
 * at mount), untouched by anything the user does in the tab afterwards. Unlike the visible
 * field it is never required to parse as a valid amount -- a malformed or absent seed (an
 * old cached page, a form this app didn't render) just means "no seed", so readItemInput
 * falls back to treating the post as an edit rather than throwing on it.
 */
function readSeedBalanceCents(formData: FormData): number | null {
  const raw = str(formData, 'currentBalanceSeed').trim();
  if (raw.length === 0) return null;
  const cents = parseAmountToCents(raw);
  return cents === null ? null : Math.abs(cents);
}

function readMonths(formData: FormData): number | null {
  const raw = str(formData, 'warrantyMonths').trim();
  if (raw.length === 0) return null;
  // v1.2.2: kind-agnostic wording -- this validator has no access to (and does not thread
  // through) the selected type's kind, so it can't say "Term" vs "Warranty (months)" per
  // kind. "The term" reads correctly for every kind (warranty/subscription/contract/loan)
  // without hard-coding one of them. Old text was 'Warranty length must be a whole number of
  // months.' -- wrong once a Contract/Loan's form legend says 'Term (months)'.
  if (!/^\d+$/.test(raw)) throw new Error('The term must be a whole number of months.');
  return Number(raw);
}

function readOptionalId(formData: FormData, key: string): number | null {
  const raw = str(formData, key).trim();
  if (raw.length === 0) return null;
  const parsed = idField.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid ${key}.`);
  return parsed.data;
}

/**
 * Delta T8 (type-deltas.md): '' or 'none' -> null (unclassified, a legitimate value; there
 * is no Uncategorised row); anything else must be a positive integer. Existence against
 * warranty_item_types is checked separately, AFTER this shape check, so a bad id reads as
 * "That item type no longer exists." rather than a generic validation message.
 */
function readTypeId(formData: FormData): number | null {
  const raw = str(formData, 'typeId').trim();
  if (raw.length === 0 || raw === 'none') return null;
  const parsed = idField.safeParse(raw);
  if (!parsed.success) throw new Error('Invalid item type.');
  return parsed.data;
}

/**
 * F6 fix-round: `existingBalance` is the item's balance/anchor AS ALREADY STORED, supplied
 * only by updateWarrantyAction (createWarrantyAction has no "existing" row, so a non-empty
 * balance there always gets a fresh anchor, unchanged).
 *
 * Fix wave item 4 (MEDIUM-adjacent LOW): the F6 fix-round comparison above used to be against
 * `existingBalance`, which updateWarrantyAction fetches FRESH, right before this call. That
 * made "was the balance touched by this submit" depend on whatever a matcher rule or another
 * admin did to the stored balance WHILE this form sat open in a browser tab, rather than on
 * whether the person actually typed into the field: the instant the stored value drifted from
 * what the open tab last rendered, an untouched field looked "edited", and its stale,
 * pre-drift figure silently clobbered the real (moved) one on save -- reverting an automatic
 * balance move for a name-only edit.
 *
 * The fix compares the posted balance against `currentBalanceSeed`, a hidden field
 * warranty-detail-client.tsx posts alongside the visible one, carrying the balance the form
 * was RENDERED with (the item prop at mount) and nothing the tab does afterwards. Only a
 * value that differs from that seed can be "user-edited"; an untouched field can therefore
 * never overwrite a balance that moved underneath the form -- it keeps whatever is on file
 * right now, anchor untouched, and a genuine edit still writes exactly as before.
 */
function readItemInput(
  formData: FormData,
  fallbackOwnerId: number,
  existingBalance?: { cents: number | null; updatedAt: string | null },
) {
  const owner = readOptionalId(formData, 'ownerUserId') ?? fallbackOwnerId;
  // Hoisted so the anchor written just below can be derived from the SAME parsed value,
  // rather than re-reading (and re-parsing) the balance field a second time.
  const rateBps = readInterestRateBps(formData);
  const balanceCents = readBalanceCents(formData);
  const seedCents = readSeedBalanceCents(formData);
  // No existing row (create) is always a fresh write, exactly as before this fix.
  const userEditedBalance = existingBalance === undefined || seedCents !== balanceCents;
  const effectiveBalanceCents = userEditedBalance ? balanceCents : existingBalance!.cents;
  return warrantyInputSchema(todayIso()).safeParse({
    name: str(formData, 'name'),
    vendor: str(formData, 'vendor'),
    model: str(formData, 'model'),
    serial: str(formData, 'serial'),
    purchaseDate: str(formData, 'purchaseDate'),
    warrantyMonths: readMonths(formData),
    // An HTML checkbox posts 'on' when ticked and nothing at all when not.
    isLifetime: formData.get('isLifetime') !== null,
    priceCents: readPriceCents(formData),
    ownerUserId: owner,
    transactionId: readOptionalId(formData, 'transactionId'),
    typeId: readTypeId(formData),
    notes: str(formData, 'notes'),
    billingCycle: readBillingCycle(formData),
    billingAmountCents: readBillingAmountCents(formData),
    loanDirection: readLoanDirection(formData),
    principalCents: readPrincipalCents(formData),
    interestRateBps: rateBps,
    interestRateBasis: readInterestRateBasis(formData, rateBps),
    balanceAsOfDate: readIsoDate(formData, 'balanceAsOfDate'),
    postingDay: readPostingDay(formData),
    rateEffectiveFrom: readIsoDate(formData, 'rateEffectiveFrom'),
    currentBalanceCents: effectiveBalanceCents,
    // MUST-11.8: the HUMAN anchor. Written here and NOWHERE else -- never by a matched
    // payment, never by an unassign, never by an import undo. It answers "when did a person
    // last tell us the truth about this balance", which is exactly the question the debt
    // reconstruction needs. An untouched field (fix wave item 4) can never move it.
    balanceUpdatedAt:
      effectiveBalanceCents === null
        ? null
        : userEditedBalance
          ? nowIso()
          : (existingBalance!.updatedAt ?? nowIso()),
  });
}

/**
 * Delta T8: the type must still exist at write time: a race where an admin deletes an
 * unused type while this form is open. Returning early here (instead of letting the FK
 * throw) means the caller reads a plain readable message instead of a raw SQLite error.
 */
function typeExistsOrNull(typeId: number | null): boolean {
  return typeId === null || findItemType(typeId) !== null;
}

/**
 * MUST-19.11, generalized to success copy: an untyped item (or one whose type lookup somehow
 * misses) reads as a plain warranty, matching the same `?? 'warranty'` fallback the client
 * components use when following the selected/saved type's kind (see the note in
 * warranty-detail-client.tsx and new-warranty-client.tsx).
 */
function kindForTypeId(typeId: number | null): ItemKind {
  return (typeId !== null ? findItemType(typeId)?.kind : undefined) ?? 'warranty';
}

const ITEM_TYPE_MISSING_ERROR = 'That item type no longer exists.';

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

/**
 * IMPORTANT 2c: ownerUserId and transactionId are only shape-checked by zod (positive
 * integer). Neither is confirmed to exist before the write, so a tampered value (or a
 * genuine race, e.g. the reported account being deleted between page load and submit) reaches
 * the database and fails its FK constraint. Translate that raw SqliteError into the same
 * kind of written message a precheck would have produced, instead of leaking
 * "FOREIGN KEY constraint failed" through messageOf()'s generic Error branch. Modelled on
 * the identical idiom in settings/item-types/actions.ts's failure().
 */
function failure(error: unknown, fallback: string): WarrantyActionState {
  if (error instanceof BetterSqlite3.SqliteError && error.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
    return { error: 'That person or transaction no longer exists.' };
  }
  return { error: messageOf(error, fallback) };
}

// MUST-14.14: a rule save can move a balance both /transactions and /reports render.
function revalidateAll(itemId?: number): void {
  revalidatePath('/warranties');
  revalidatePath('/dashboard');
  revalidatePath('/transactions');
  revalidatePath('/reports');
  if (itemId !== undefined) revalidatePath(`/warranties/${itemId}`);
}

export async function createWarrantyAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  // MUST-13.1: origin FIRST, before auth, before validation, before any read.
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  let itemId: number;
  try {
    const staged = readStaged(formData);
    const parsed = readItemInput(formData, user.id);
    // Kind-neutral fallback (MUST-19.11): nothing here has resolved a kind yet at the point a
    // shape-validation error fires, so "item" (not "warranty") is the generic noun -- same
    // reasoning as readMonths()'s "The term" above.
    if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Could not save that item.' };
    if (!typeExistsOrNull(parsed.data.typeId)) return { error: ITEM_TYPE_MISSING_ERROR };
    // The kind FIRST: the pair is a bill's question, so no other kind is ever refused over it.
    const first = installmentsAllowedForKind(kindForTypeId(parsed.data.typeId)) ? readFirstInstallment(formData) : null;
    if (first === 'half') return { error: BILL_PAIR_ERROR };
    if (first === 'not_a_number') return { error: AMOUNT_NOT_A_NUMBER };
    itemId = createWarrantyItem(parsed.data, staged, undefined, user.id, first === null ? {} : { firstInstallment: first });
  } catch (error) {
    return failure(error, 'Could not save that item.');
  }

  revalidateAll(itemId);
  // Outside the try: redirect() signals by throwing, and catching it would swallow it.
  redirect(`/warranties/${itemId}`);
}

export async function updateWarrantyAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const id = idField.safeParse(formData.get('itemId'));
  if (!id.success) return { error: 'Invalid request.' };

  // F6 fix-round: fetched BEFORE readItemInput so the anchor comparison has something to
  // compare against -- an unrelated edit (name only, the loan fieldset resubmitting the same
  // balance it was seeded with) must not re-stamp balance_updated_at to "now".
  const existing = getWarrantyItem(id.data, user);
  if (!existing) return { error: 'That item no longer exists.' };

  let savedKind: ItemKind = 'warranty';
  try {
    const parsed = readItemInput(formData, existing.ownerUserId, { cents: existing.currentBalanceCents, updatedAt: existing.balanceUpdatedAt });
    if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Could not save that item.' };
    // v1.58.1: handing an item to someone else is the owner's (or an admin's) call. Other fields stay open.
    if (parsed.data.ownerUserId !== existing.ownerUserId && !canActOnOwner(existing.ownerUserId, user)) {
      return { error: NOT_YOURS_ERROR };
    }
    if (!typeExistsOrNull(parsed.data.typeId)) return { error: ITEM_TYPE_MISSING_ERROR };
    // The type is fixed once the item exists. It decides which fields the form even offers --
    // a model and a serial for a purchase, a principal and a balance for a loan -- so changing
    // it later strands whatever the old kind had stored and asks the record to be read as
    // something it was never filled in as. Same principle as transactions.amount_cents being
    // immutable after insert: a value that governs how other values are INTERPRETED cannot
    // move under them.
    //
    // Enforced here, not just by the read-only control on the form: a disabled input is a
    // suggestion to a browser and nothing at all to a crafted POST. Getting the type wrong
    // stays fixable -- delete the item and add it again.
    if (parsed.data.typeId !== existing.typeId) return { error: ITEM_TYPE_IMMUTABLE_ERROR };
    if (!updateWarrantyItem(id.data, parsed.data)) return { error: 'That item no longer exists.' };
    // Bug fix (v1.2.4): this used to say "Warranty updated." unconditionally -- wrong for a
    // subscription/contract/loan. The saved type's kind decides the noun, the same fallback
    // the client components use for an untyped item (MUST-19.11, one place per wording rule).
    savedKind = kindForTypeId(parsed.data.typeId);
  } catch (error) {
    return failure(error, 'Could not save that item.');
  }

  revalidateAll(id.data);
  return { message: `${ITEM_KIND_LABELS[savedKind]} updated.` };
}

/**
 * Reconcile a loan against a statement: the manual, logged correction this whole feature is built
 * around (rulings R1, R2, R8).
 *
 * The app's interest estimate drifts from the lender's, and the answer is not more arithmetic but a
 * way to correct it from the statement and record what the drift turned out to be. Every route into
 * this -- typing the figures, a CSV, a PDF -- ends here, because in all three a PERSON confirmed the
 * number (ruling S1). Extraction only ever fills the form in.
 *
 * It appends; it never edits. Correcting a statement you entered wrongly is a second reconciliation,
 * not a rewrite, so the log keeps saying what was actually seen at the time.
 */
export async function reconcileLoanAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const id = idField.safeParse(formData.get('itemId'));
  if (!id.success) return { error: 'Invalid request.' };

  const item = getWarrantyItem(id.data, user);
  if (!item) return { error: 'That item no longer exists.' };
  if (!canActOnOwner(item.ownerUserId, user)) return { error: NOT_YOURS_ERROR };
  if (item.kind !== 'loan') return { error: 'Only a loan can be reconciled to a statement.' };

  const asOfDate = str(formData, 'asOfDate').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfDate)) return { error: 'Enter the statement date as YYYY-MM-DD.' };
  /*
    BOUNDED, because the shape check alone let a mistyped year through and there was no way back:
    a statement dated 2027 governs the balance, zeroes every payment behind its wall, and cannot be
    beaten by entering the right one afterwards -- the right one is older, so it never wins
    (review A3). Withdrawing one is now possible too, but not making the mess is better.
  */
  if (asOfDate > todayIso()) return { error: 'The statement date cannot be after today.' };

  const balanceCents = parseAmountToCents(str(formData, 'statementBalance').trim());
  if (balanceCents === null) return { error: 'Enter the balance shown on the statement.' };

  // Optional, and the most valuable field on the form when it is filled in: the interest the
  // STATEMENT printed is the lender's own figure, so summing it needs no rate and no convention.
  const statedRaw = str(formData, 'statedInterest').trim();
  const statedInterestCents = statedRaw.length === 0 ? null : parseAmountToCents(statedRaw);
  if (statedRaw.length > 0 && statedInterestCents === null) return { error: 'That interest figure is not a number.' };

  const note = str(formData, 'note').trim();

  /*
    S4. The statement itself, when the person kept it -- and they keep it unless they untick the
    box, which is the owner's own choice: the document is the evidence behind the one figure the
    app states without qualification, and it cannot be recovered later if it was never stored.

    PDF ONLY, deliberately. warranty_receipts is wired to an OCR queue, a thumbnailer and a type
    sniffer that between them know four formats; teaching all of them about CSV to store a file
    nothing would ever read back is a poor trade. A CSV's provenance is still recorded on the
    anchor row (prefilledFrom), so the history says where the figure came from either way.
  */
  const keep = formData.get('keepStatement') !== null;
  const uploaded = formData.get('statement');
  let prefilledFrom: 'pdf' | 'csv' | null = null;
  if (uploaded instanceof File && uploaded.size > 0) {
    prefilledFrom = /\.csv$/i.test(uploaded.name) || uploaded.type === 'text/csv' ? 'csv' : 'pdf';
  }
  /*
    A10 (review): the file is stored AFTER the statement row, not before it. Storing it first meant
    a refused date or any other failure below left the PDF on disk with a warranty_receipts row
    nothing referenced -- an orphan the sweep will not collect and no screen lists.
  */
  const keepFile = keep && prefilledFrom === 'pdf' && uploaded instanceof File && uploaded.size > 0;

  const mappingUsed = readStatementMapping(formData);

  const loanStart = getWarrantyItem(id.data, user)?.purchaseDate;
  if (loanStart !== undefined && asOfDate < loanStart) {
    return { error: 'The statement date is before the loan started.' };
  }

  let anchorId: number;
  try {
    anchorId = setLoanAnchor({
      itemId: id.data,
      asOfDate,
      balanceCents: Math.abs(balanceCents),
      source: 'reconcile',
      actorUserId: user.id,
      note: note.length === 0 ? null : note.slice(0, 500),
      statedInterestCents: statedInterestCents === null ? null : Math.abs(statedInterestCents),
      prefilledFrom,
    }).anchorId;
    // S3. Remembered only once a person has actually saved with it, so a mapping that was tried
    // and abandoned is never the one offered next month.
    if (mappingUsed !== null) rememberStatementCsvColumns(id.data, mappingUsed);
  } catch (error) {
    return failure(error, 'Could not save that statement.');
  }

  let fileNotKept = false;
  if (keepFile) {
    try {
      const receiptId = await storeStatementReceipt(id.data, uploaded as File);
      if (receiptId === null) fileNotKept = true;
      else attachStatementReceipt(anchorId, receiptId);
    } catch (error) {
      // The figures matter more than the document: the statement is saved either way, and this is
      // now the ONLY thing that can fail after it -- leaving a statement with no file, which is
      // the same state a household who did not keep it is in.
      console.error('[loans] could not keep the statement file', error);
    }
  }

  revalidateAll(id.data);
  if (fileNotKept) return { message: `Reconciled to the statement of ${asOfDate}. The file was not kept: it is not a PDF.` };
  return { message: `Reconciled to the statement of ${asOfDate}.` };
}

/**
 * Record a payment on a loan by hand, on any past date.
 *
 * Reported 2026-09-19: a loan needed a manual payment option for a payment that was not in
 * transactions, back-datable, that recomputes the interest.
 *
 * WHY THIS WRITES A REAL TRANSACTION rather than a loan-only payment row. A loan payment IS
 * spending -- MUST-13.2 is the rule that a car payment still belongs in the Transport budget and
 * in the reports -- so a private row that only the loan knew about would take the money out of
 * every other total in the app. This creates the transaction the household actually made and links
 * it, which is the same pair of writes the row menu on Transactions performs, and the same pair a
 * matched import performs. The loan gains nothing the rest of the app does not also see.
 *
 * BACK-DATING IS THE POINT, and the engine already handles it: recomputeBalance replays payments
 * and postings together in date order (LEDGER_EVENTS), so a payment dated inside a cycle that has
 * already closed is applied at its own date, and postDueInterest writes the one correction the
 * closed periods need. Nothing is rewritten -- the correction is a dated row, exactly as a lender
 * would show it.
 *
 * The SIGN comes from the loan's own direction (ruling P4): a payment on a loan the household owes
 * is money out, and a repayment received on money lent out is money in. isLoanRepayment is the one
 * definition of that, so this hands it a signed amount rather than deciding for itself.
 */
export async function recordLoanPaymentAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = z
    .object({
      itemId: z.coerce.number().int().positive(),
      accountId: z.coerce.number().int().positive(),
    })
    .safeParse({ itemId: formData.get('itemId'), accountId: formData.get('accountId') });
  if (!parsed.success) return { error: 'Pick the account the payment came from.' };

  const item = getWarrantyItem(parsed.data.itemId, user);
  if (!item) return { error: NOT_YOURS_ERROR };
  if (item.kind !== 'loan') return { error: 'Only a loan takes payments this way.' };
  // v1.58.1: the account is checked the way the quick-add form checks it.
  const accountError = transactionAccountError(parsed.data.accountId, user);
  if (accountError !== null) return { error: accountError };

  const date = str(formData, 'paidOn').trim();
  if (!isIsoDate(date)) return { error: 'Enter the payment date as YYYY-MM-DD.' };
  if (date > todayIso()) return { error: 'A payment cannot be dated after today.' };
  if (date < item.purchaseDate) return { error: 'That date is before the loan started.' };

  const amountCents = parseAmountToCents(str(formData, 'amount').trim());
  if (amountCents === null || amountCents === 0) return { error: 'Enter how much was paid.' };

  const note = str(formData, 'note').trim();

  let txnId: number;
  try {
    txnId = createManualTransaction({
      accountId: parsed.data.accountId,
      date,
      // The loan's own name, so the row reads the same in Transactions as the link does here.
      description: note.length > 0 ? note : `Payment — ${item.name}`,
      // Ruling P4: the direction decides the sign, and isLoanRepayment owns that rule.
      amountCents: item.loanDirection === 'owed' ? -Math.abs(amountCents) : Math.abs(amountCents),
      categoryId: null,
      attributedUserId: item.ownerUserId,
      userId: user.id,
      actorRole: user.role,
    });
  } catch (error) {
    return failure(error, 'Could not record that payment.');
  }

  try {
    // Links it, replays the loan from its statement, and posts whatever the back-date made due.
    const result = assignTransactionToLoan({ txnId, itemId: parsed.data.itemId, viewer: user });
    revalidateAll(parsed.data.itemId);
    revalidatePath('/transactions');
    if (!result.linked) {
      return { message: 'That payment was recorded, but it was already linked to this loan.' };
    }
    return {
      message:
        result.appliedCents === 0
          ? `Payment of ${formatCents(Math.abs(amountCents))} recorded on ${date}. The balance did not move -- it was already at zero.`
          : `Payment of ${formatCents(result.appliedCents)} recorded on ${date}. Interest has been worked out again from that date.`,
    };
  } catch (error) {
    return failure(error, 'The payment was recorded but could not be linked to this loan.');
  }
}

export async function deleteWarrantyAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const id = idField.safeParse(formData.get('itemId'));
  if (!id.success) return { error: 'Invalid request.' };

  // Ruling R3. Read the item as an ADMIN-equivalent viewer would -- getWarrantyItem(id, user) already
  // returns null for a self viewer, and for a household member it returns the row so canActOnOwner
  // can give the honest refusal below rather than "no longer exists".
  const item = getWarrantyItem(id.data, user);
  if (!item) return { error: 'That item no longer exists.' };
  if (!canActOnOwner(item.ownerUserId, user)) return { error: NOT_YOURS_ERROR };

  // M5: errors as return values, never thrown to the client. Same contract as every other
  // action, even though deleteWarrantyItem's own failure modes are narrow today.
  try {
    if (!deleteWarrantyItem(id.data)) return { error: 'That item no longer exists.' };
  } catch (error) {
    return failure(error, 'Could not delete that item.');
  }

  // AFTER the delete succeeds, so a refused or failed attempt leaves no row. The name is the detail
  // because an entity_id whose row is gone tells a reader nothing on its own.
  appendAudit({ userId: user.id, action: 'delete_item', entity: 'warranty_items', entityId: id.data, detail: item.name });

  revalidateAll();
  // Outside the try: redirect() signals by throwing, and catching it would swallow it.
  redirect('/warranties');
}

export async function attachReceiptsAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const id = idField.safeParse(formData.get('itemId'));
  if (!id.success) return { error: 'Invalid request.' };
  if (getWarrantyItem(id.data, user) === null) return { error: 'That item no longer exists.' };

  let attached: number[];
  let duplicate = false;
  try {
    const staged = readStaged(formData);
    attached = attachStagedReceipts(id.data, staged, undefined, user.id);
    // MUST-6.9: a duplicate digest on the same item WARNS; it never blocks. A duplicate is
    // a user judgement, not an error. Two rows sharing a digest is exactly that case.
    for (const receiptId of attached) {
      const row = getWarrantyReceipt(receiptId);
      if (row && countReceiptsWithSha(id.data, row.sha256) > 1) duplicate = true;
    }
  } catch (error) {
    return failure(error, 'Could not attach that receipt.');
  }

  revalidateAll(id.data);
  if (attached.length === 0) return { error: 'That upload expired — please choose the file again.' };
  return {
    message: duplicate
      ? `Added ${attached.length} receipt(s). This looks like a receipt you already added.`
      : `Added ${attached.length} receipt(s).`,
  };
}

export async function deleteReceiptAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const id = idField.safeParse(formData.get('receiptId'));
  if (!id.success) return { error: 'Invalid request.' };
  const receipt = getWarrantyReceipt(id.data);
  if (receipt === null) return { error: 'That receipt no longer exists.' };

  // Ruling R3: a receipt has no owner of its own -- it inherits its parent item's, which is why the
  // check resolves the item rather than guessing from the receipt row.
  const item = getWarrantyItem(receipt.warrantyItemId, user);
  if (!item || !canActOnOwner(item.ownerUserId, user)) return { error: NOT_YOURS_ERROR };

  // M5: errors as return values, never thrown to the client.
  try {
    deleteWarrantyReceipt(id.data);
  } catch (error) {
    return failure(error, 'Could not remove that receipt.');
  }
  appendAudit({
    userId: user.id,
    action: 'delete_receipt',
    entity: 'warranty_receipts',
    entityId: id.data,
    detail: item.name,
  });
  revalidateAll(receipt.warrantyItemId);
  return { message: 'Receipt removed.' };
}

export async function reRunOcrAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const id = idField.safeParse(formData.get('receiptId'));
  if (!id.success) return { error: 'Invalid request.' };
  const receipt = getWarrantyReceipt(id.data);
  if (receipt === null) return { error: 'That receipt no longer exists.' };

  // S-02 fix: a receipt has no owner of its own -- same as deleteReceiptAction, the check
  // resolves the parent item. The receipt-missing wording is reused deliberately (not
  // NOT_YOURS_ERROR): a distinct "not yours" message here would be a second existence oracle
  // for receipt ids, the exact leak api/warranties/receipts/[id]/route.ts already closes by
  // answering 404 rather than 403.
  const item = getWarrantyItem(receipt.warrantyItemId, user);
  if (!item || !canActOnOwner(item.ownerUserId, user)) return { error: 'That receipt no longer exists.' };

  // MUST-7.16: idempotent and safe to click repeatedly. A second click on a claimed row
  // is a no-op inside enqueueOcrJob(). M5: errors as return values, never thrown.
  try {
    if (resetReceiptForReOcr(id.data) === 'busy') return { error: RECEIPT_READER_BUSY_ERROR };
  } catch (error) {
    return failure(error, 'Could not re-run OCR for that receipt.');
  }
  revalidateAll(receipt.warrantyItemId);
  return { message: 'Reading that receipt again — the status will update shortly.' };
}

const RULE_TOO_SHORT = 'Use at least three characters, or this will match almost everything.';
const RULE_LIMIT = 'Five rules per loan is the limit.';
/**
 * R27c. Above this many existing matches, the save message says so. Five is a judgement, not a
 * measurement: one or two hits is a rule doing its job, and by half a dozen the text is reaching
 * things the household did not have in mind. Deliberately a WARNING threshold and not a limit --
 * nothing here refuses.
 */
const RULE_REACH_WARN_AT = 5;
const RULE_DUPLICATE = 'That rule already exists on this loan.';

const loanRuleSchema = z.object({
  itemId: z.coerce.number().int().positive(),
  merchantContains: z.string().trim().min(3, RULE_TOO_SHORT).max(120),
  accountId: z.coerce.number().int().positive().nullable(),
  backfill: z.boolean(),
});

export async function saveLoanRuleAction(_prev: WarrantyActionState, formData: FormData): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const accountRaw = str(formData, 'accountId').trim();
  const parsed = loanRuleSchema.safeParse({
    itemId: str(formData, 'itemId'),
    merchantContains: str(formData, 'merchantContains'),
    accountId: accountRaw.length === 0 ? null : accountRaw,
    // F9 fix-round: 'on' is the ONLY value a real checked checkbox ever posts -- checking
    // `!== null` also treated any other stray value as checked, which is stricter to get
    // wrong than it looks: MUST-13.9's whole point is that the backfill pass is opt-IN.
    backfill: formData.get('backfill') === 'on',
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Could not save that rule.' };

  const item = getWarrantyItem(parsed.data.itemId, user);
  if (!item) return { error: 'That item no longer exists.' };
  // v1.12.0: bills carry matching rules too -- a match marks their earliest unpaid installment
  // paid instead of moving a balance. MUST-19.11: the sentence lives in constants.ts now.
  if (!matchingAllowedForKind(item.kind)) return { error: MATCHING_KIND_ERROR };
  if (listLoanRules(item.id).length >= MAX_RULES_PER_LOAN) return { error: RULE_LIMIT };

  // R27c: asked BEFORE the write, because the count is about what is already in the table and the
  // rule itself does not change that -- but reading it after would invite somebody to "simplify"
  // it into a post-write query that silently includes rows this rule just linked.
  const reach = loanRuleReach({
    itemId: parsed.data.itemId,
    merchantContains: parsed.data.merchantContains,
    accountId: parsed.data.accountId,
  });

  let ruleId: number;
  try {
    ruleId = saveLoanRule({
      itemId: parsed.data.itemId,
      merchantContains: parsed.data.merchantContains,
      accountId: parsed.data.accountId,
      enabled: true,
    });
  } catch (error) {
    // MUST-14.7: the unique index's message, translated beside the existing FK translation.
    if (error instanceof BetterSqlite3.SqliteError && error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return { error: RULE_DUPLICATE };
    }
    return failure(error, 'Could not save that rule.');
  }

  let message = 'Rule saved. It will apply to payments that arrive from now on.';
  // R27c. Stated, never refused: the household may have a good reason, and a loan repayment
  // genuinely does arrive as "E-TRANSFER" for a lot of people -- which is the R27 ruling's own
  // point. The number is this household's own data, so it says something a word list could not.
  if (reach > RULE_REACH_WARN_AT) {
    message += ` That text already matches ${reach} transactions here, so check it is specific enough.`;
  }
  // Loan-only, deliberately. Retroactively marking a year of installments paid from a year of
  // transactions is exactly the mistake the checkbox's own hint warns about, and a bill has
  // three or four installments a year that are one click each. The checkbox is not rendered for
  // a bill either; this is the server half of the same rule.
  if (parsed.data.backfill && item.kind === 'loan') {
    // MUST-14.12: the ONE loan action with a limit, and the rule is still saved when it is
    // refused -- only the historical pass is skipped.
    const verdict = checkLoanBackfill();
    if (!verdict.allowed) {
      message = 'Rule saved, but the backfill was skipped: too many in the last few minutes.';
    } else {
      const { linked, appliedCents } = backfillLoanRule(ruleId);
      message = `Rule saved. ${linked} past payments linked, ${formatCents(appliedCents)} taken off the balance.`;
    }
  }
  revalidateAll(parsed.data.itemId);
  return { message };
}

export async function deleteLoanRuleAction(formData: FormData): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const parsed = z
    .object({ id: z.coerce.number().int().positive(), itemId: z.coerce.number().int().positive() })
    .safeParse({ id: formData.get('id'), itemId: formData.get('itemId') });
  if (!parsed.success) return { error: 'Invalid request.' };
  // S-02 fix: the viewer gate every sibling action in this file uses -- a self-scoped member
  // must not even learn whether itemId names a rule-bearing item they cannot see.
  if (!getWarrantyItem(parsed.data.itemId, user)) return { error: 'That item no longer exists.' };
  // F10 fix-round: the rule must actually belong to the claimed itemId, not merely exist
  // somewhere -- a mismatched (tampered, or a stale-tab race against a rule that moved) pair
  // would otherwise delete an unrelated rule and revalidate the wrong item's page. Checking
  // via listLoanRules(itemId) rather than deleteLoanRule's own boolean return is what makes
  // this a real existence-under-this-item check rather than a global one.
  const rule = listLoanRules(parsed.data.itemId).find((r) => r.id === parsed.data.id);
  if (rule === undefined) return { error: 'That rule no longer exists.' };
  deleteLoanRule(parsed.data.id);
  revalidateAll(parsed.data.itemId);
  return { message: 'Rule removed. Payments already linked are untouched.' };
}

/**
 * v1.12.0: a bill's due-date schedule (spec 2026-08-24, Component 7).
 *
 * Each of these takes requireUser(), not requireAdmin -- deliberately, and matching every other
 * action in this file: an item's own household member manages that item's paperwork.
 *
 * The installment is always looked up THROUGH its claimed itemId rather than by id alone, the
 * same F10-fix-round discipline deleteLoanRuleAction uses: a mismatched pair (tampered, or a
 * stale tab racing a row that moved) would otherwise mutate an unrelated bill and revalidate the
 * wrong page.
 */
const installmentRefSchema = z.object({
  id: z.coerce.number().int().positive(),
  itemId: z.coerce.number().int().positive(),
});

function findInstallment(itemId: number, id: number) {
  // The window is irrelevant to a lookup, but listInstallments' signature asks for one; today's
  // date and the page's own window keep the derived state honest if a caller ever reads it.
  return listInstallments(itemId, todayIso(), INSTALLMENT_DUE_SOON_DAYS).find((row) => row.id === id);
}

const INSTALLMENT_GONE = 'That installment no longer exists.';

export async function addInstallmentAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  // MUST-13.1: origin FIRST, before auth, before validation, before any read.
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = z
    .object({ itemId: z.coerce.number().int().positive() })
    .safeParse({ itemId: formData.get('itemId') });
  if (!parsed.success) return { error: 'Invalid request.' };

  const item = getWarrantyItem(parsed.data.itemId, user);
  if (!item) return { error: 'That item no longer exists.' };
  if (!installmentsAllowedForKind(item.kind)) return { error: INSTALLMENT_KIND_ERROR };

  const dueDate = str(formData, 'dueDate').trim();
  const cents = parseAmountToCents(str(formData, 'amount').trim());
  if (cents === null) return { error: AMOUNT_NOT_A_NUMBER };
  // Magnitude, the same normalisation readPriceCents() applies: a person typing -1,200.00 for a
  // bill means the size of the bill, and the CHECK in drizzle/0011 refuses anything else anyway.
  const amountCents = Math.abs(cents);

  try {
    addInstallment({ itemId: item.id, dueDate, amountCents });
  } catch (error) {
    return failure(error, 'Could not add that installment.');
  }
  revalidateAll(item.id);
  return { message: `Installment added for ${dueDate}.` };
}

export async function removeInstallmentAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const parsed = installmentRefSchema.safeParse({ id: formData.get('id'), itemId: formData.get('itemId') });
  if (!parsed.success) return { error: 'Invalid request.' };
  // S-02 fix: the viewer gate every sibling action in this file uses, BEFORE findInstallment --
  // a self-scoped member must not be able to delete another owner's installment.
  if (!getWarrantyItem(parsed.data.itemId, user)) return { error: 'That item no longer exists.' };

  // Ruling B7: NO kind check here. Removing a stored row must stay possible after a type's kind
  // has been flipped away from bill, or ruling B6's kept rows would be unreachable as well as
  // invisible.
  if (findInstallment(parsed.data.itemId, parsed.data.id) === undefined) return { error: INSTALLMENT_GONE };
  // v1.12.1 (item BA / MON-3): removeInstallment now refuses a paid/linked row, so its return
  // value must actually be read -- this used to report "Installment removed." unconditionally,
  // even on the refused case.
  if (!removeInstallment(parsed.data.id)) {
    return { error: 'That installment could not be removed. If a payment is recorded against it, unmark it first.' };
  }
  revalidateAll(parsed.data.itemId);
  return { message: 'Installment removed.' };
}

/**
 * ONE action for mark and unmark. Two actions differing by a boolean are one action, and a single
 * revalidate path is easier to keep honest than two.
 *
 * Marking is gated on the kind; UNMARKING is not, for ruling B7's reason -- a gate decides what a
 * form offers, never what it may hide, and a person must always be able to undo a mark on a row
 * that already exists.
 */
export async function setInstallmentPaidAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const parsed = installmentRefSchema.safeParse({ id: formData.get('id'), itemId: formData.get('itemId') });
  if (!parsed.success) return { error: 'Invalid request.' };
  const paid = str(formData, 'paid') === 'true';

  if (findInstallment(parsed.data.itemId, parsed.data.id) === undefined) return { error: INSTALLMENT_GONE };

  // S-02 fix: this gate used to sit inside the `if (paid)` branch only, so marking was checked
  // and un-marking was not -- a self-scoped member could un-mark another owner's installment.
  // Hoisted out so it runs on BOTH paths; installmentsAllowedForKind stays inside `if (paid)`
  // (ruling B7 is unchanged -- un-marking must survive a kind flip).
  const item = getWarrantyItem(parsed.data.itemId, user);
  if (!item) return { error: 'That item no longer exists.' };

  if (paid) {
    if (!installmentsAllowedForKind(item.kind)) return { error: INSTALLMENT_KIND_ERROR };
    // Two people marking the same row: the second UPDATE is a no-op and markInstallmentPaid
    // still reports true, because the desired state holds. That is success, not a race to
    // report.
    markInstallmentPaid(parsed.data.id, nowIso());
  } else {
    unmarkInstallmentPaid(parsed.data.id);
  }
  revalidateAll(parsed.data.itemId);
  return { message: paid ? 'Marked as paid.' : 'Marked as unpaid.' };
}

/**
 * Item 6 (v1.16.0 plan): the Linked transactions card's row-menu Unlink. One action for both
 * source tables -- unlinkItemTransaction (src/lib/loans.ts) itself decides which of loan_payments
 * or bill_installments actually names this (itemId, txnId) pair, so this action does not need to
 * know which one it is either.
 *
 * Authorization: the SAME viewer guard every other action in this file uses -- getWarrantyItem
 * returns null for an item this viewer may not see, which is what "do not widen what a
 * self-scoped viewer can see" means in practice. This is an every-member action, like saving a
 * rule or adding an installment (this file's own docblock: creating and editing stays open to
 * every member), not a destructive owner-or-admin one like delete -- unlinking a payment is
 * exactly that kind of shared bookkeeping, not a step that discards the item itself.
 */
const unlinkFieldsSchema = z.object({
  itemId: z.coerce.number().int().positive(),
  txnId: z.coerce.number().int().positive(),
});

export async function unlinkLedgerTransactionAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = unlinkFieldsSchema.safeParse({
    itemId: formData.get('itemId'),
    txnId: formData.get('txnId'),
  });
  if (!parsed.success) return { error: 'Invalid request.' };

  if (!getWarrantyItem(parsed.data.itemId, user)) return { error: 'That item no longer exists.' };

  try {
    if (!unlinkItemTransaction(parsed.data.itemId, parsed.data.txnId, user)) {
      return { error: 'That transaction is no longer linked to this item.' };
    }
  } catch (error) {
    return failure(error, 'Could not unlink that transaction.');
  }
  revalidateAll(parsed.data.itemId);
  return { message: 'Unlinked. The transaction itself is untouched.' };
}

const recomputeBalanceSchema = z.object({ itemId: z.coerce.number().int().positive() });

/**
 * Item 6 (v1.21.0 backlog): there had to be a route back for a loan whose balance predates the
 * link()-order fix and is already wrong -- a real case had no repair short of deleting
 * and recreating the item. recomputeLoanBalance (src/lib/loans.ts) replays every linked payment
 * in the order its TRANSACTION actually happened, not the order it was linked, and reports the
 * corrected figure; every member may run it, the same "shared bookkeeping, not a destructive
 * owner-or-admin step" posture unlinkLedgerTransactionAction above already takes.
 *
 * Loan-only, deliberately, same as the backfill checkbox above: a bill has no balance for this
 * to recompute.
 */
export async function recomputeLoanBalanceAction(_prev: WarrantyActionState, formData: FormData): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = recomputeBalanceSchema.safeParse({ itemId: formData.get('itemId') });
  if (!parsed.success) return { error: 'Invalid request.' };

  const item = getWarrantyItem(parsed.data.itemId, user);
  if (!item) return { error: 'That item no longer exists.' };
  if (item.kind !== 'loan') return { error: MATCHING_KIND_ERROR };

  try {
    const { balanceCents } = recomputeLoanBalance(parsed.data.itemId);
    revalidateAll(parsed.data.itemId);
    return { message: `Balance recomputed from the linked payments: ${formatCents(balanceCents)}.` };
  } catch (error) {
    return failure(error, 'Could not recompute that balance.');
  }
}

/**
 * S4. Store an uploaded statement as one of the loan's receipts.
 *
 * Goes through the same path a receipt upload does -- a server-generated filename, the sha256, the
 * size -- so the file lands under the same rules (MUST-4.2) and the OCR sweep treats it like any
 * other PDF.
 *
 * Returns the receipt id, or null when the bytes do not read as a PDF: nothing is stored then.
 */
async function storeStatementReceipt(itemId: number, file: File): Promise<number | null> {
  const buffer = Buffer.from(await file.arrayBuffer());
  if (sniffReceiptType(buffer) !== 'application/pdf') return null;
  const storedFilename = writeReceiptFile(buffer, 'application/pdf');
  const row = getDb()
    .insert(warrantyReceipts)
    .values({
      warrantyItemId: itemId,
      originalFilename: file.name.slice(0, 200),
      storedFilename,
      mime: 'application/pdf',
      sizeBytes: buffer.byteLength,
      sha256: createHash('sha256').update(buffer).digest('hex'),
      ocrStatus: 'pending',
      createdAt: nowIso(),
    })
    .returning({ id: warrantyReceipts.id })
    .get();
  return row.id;
}

/** S3. The three columns the person read this statement with, as stored JSON. */
function readStatementMapping(formData: FormData): string | null {
  const date = str(formData, 'columnDate').trim();
  const balance = str(formData, 'columnBalance').trim();
  if (date.length === 0 || balance.length === 0) return null;
  const interest = str(formData, 'columnInterest').trim();
  return JSON.stringify({ date, balance, interest: interest.length === 0 ? null : interest });
}

/**
 * A3. Withdraw a statement that should not have been entered.
 *
 * Gated on the ITEM through the viewer, like every other write on this page -- an anchor id alone
 * would let a member move a balance on a loan they cannot see.
 */
export async function retractLoanAnchorAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const parsed = z
    .object({ itemId: z.coerce.number().int().positive(), anchorId: z.coerce.number().int().positive() })
    .safeParse({ itemId: formData.get('itemId'), anchorId: formData.get('anchorId') });
  if (!parsed.success) return { error: 'Invalid request.' };
  if (!getWarrantyItem(parsed.data.itemId, user)) return { error: NOT_YOURS_ERROR };

  try {
    if (!retractLoanAnchor({ anchorId: parsed.data.anchorId, itemId: parsed.data.itemId, actorUserId: user.id })) {
      return { error: 'That statement has already been withdrawn.' };
    }
  } catch (error) {
    return failure(error, 'Could not withdraw that statement.');
  }

  revalidateAll(parsed.data.itemId);
  return { message: 'Statement withdrawn. The balance is back to the statement before it.' };
}
