'use server';

import { headers } from 'next/headers';
import { getDb } from '@/db/client';
import { redirect } from 'next/navigation';
import { z } from '@/lib/zod';
import BetterSqlite3 from 'better-sqlite3';
import { appendAudit } from '@/lib/audit';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { NOT_YOURS_ERROR, SELF_ONLY_ERROR, canActOnOwner, isSelfScoped } from '@/lib/auth/viewer';
import { applyRenameRules } from '@/lib/categorize/engine';
import { listCategories } from '@/lib/categories';
import { nowIso } from '@/lib/clock';
import { dayLabel, isIsoDate, todayIso } from '@/lib/dates';
import {
  MAX_RULES_PER_LOAN,
  backfillLoanRule,
  checkLoanBackfill,
  deleteLoanRule,
  listLoanRules,
  loanRuleReach,
  releaseLoanNames,
  saveLoanRule,
  typedPaymentsOn,
  undoLoanRule,
  unlinkItemTransaction,
} from '@/lib/loans';
import { itemHref, itemPlace, itemWord } from '@/lib/item-links';
import { formatCents, parseAmountToCents } from '@/lib/money';
import { PLACES } from '@/lib/places';
import {
  attachStagedReceipts,
  countReceiptsWithSha,
  createWarrantyItem,
  deleteWarrantyItem,
  deleteWarrantyReceipt,
  getWarrantyItem,
  getWarrantyReceipt,
  resetReceiptForReOcr,
  setBudgetCategory,
  updateWarrantyItem,
  warrantyInputSchema,
  type StagedReceiptRef,
} from '@/lib/warranty/items';
import { MAX_FILES_PER_UPLOAD } from '@/lib/warranty/receipts';
import { STAGING_ID_RE } from '@/lib/warranty/staging';
import { typeIdForNewItem } from '@/lib/warranty/types';
import {
  addInstallment,
  listInstallments,
  markInstallmentPaid,
  removeInstallment,
  unmarkInstallmentPaid,
  updateInstallment,
  INSTALLMENT_DUE_SOON_DAYS,
} from '@/lib/warranty/installments';
import {
  BILL_PAIR_ERROR,
  isBillingCycle,
  isLoanDirection,
  INSTALLMENT_KIND_ERROR,
  MATCHING_KIND_ERROR,
  installmentsAllowedForKind,
  matchingAllowedForKind,
  LOAN_DIRECTION_LABELS,
  type BillingCycle,
  type LoanDirection,
} from '@/lib/warranty/constants';
import { INTEREST_BASES, type InterestBasis } from '@/lib/loans/interest';
import { deleteTransaction } from '@/lib/transactions';
import { failure, idField, ITEM_GONE, revalidateAll, str, type LoanNameState, type WarrantyActionState } from './action-parts';
import { lookedBackWords } from './loan-words';

/**
 * CROSS_ORIGIN_ERROR is deliberately NOT re-exported here: Next 15 allows only async
 * function exports from a 'use server' file. `next build` fails on any other export from a
 * module carrying this directive, and npm test/typecheck cannot catch that class of error.
 * The canonical string lives in @/lib/auth/csrf (a plain module) and is imported directly by
 * both this file and its test.
 */

/**
 * Bills, loans and warranties are the household's: every member who sees the household may add and
 * edit one. Deleting one, or anything that cannot be typed back in, is its owner's or an admin's, and
 * leaves an audit row. A self-only member changes nothing here.
 */

const stagedSchema = z
  .array(
    z.object({
      stagingId: z.string().regex(STAGING_ID_RE),
      originalFilename: z.string().trim().min(1).max(255),
    }),
  )
  // M4: an unbounded array would otherwise reach the write transaction untouched.
  .max(MAX_FILES_PER_UPLOAD);

const UPLOAD_INVALID_ERROR = 'That upload is no longer valid. Please choose the files again.';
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
  const percent = Number(raw.replace(/\s*%$/, ''));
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
    means no basis: there is nothing for it to describe. Interest-free is the exception, being an
    answer in itself.
  */
  if (rateBps === null || rateBps === 0) return raw === 'none' ? raw : null;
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
  if (!isIsoDate(raw)) throw new Error('That is not a day on the calendar.');
  return raw;
}

function readPostingDay(formData: FormData): number | null {
  const raw = str(formData, 'postingDay').trim();
  if (raw.length === 0) return null;
  const day = Number(raw);
  if (!Number.isInteger(day) || day < 1 || day > 31) throw new Error('Interest is added on a day from 1 to 31.');
  return day;
}

function readBalanceCents(formData: FormData): number | null {
  const raw = str(formData, 'currentBalance').trim();
  if (raw.length === 0) return null;
  const cents = parseAmountToCents(raw);
  if (cents === null) throw new Error('The balance is not a number.');
  return Math.abs(cents);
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
 * v2.3.0: a balance is read when a loan is added and never when it is edited. Changing it is the loan
 * page's "Check the balance", which dates it and keeps what was there before.
 */
function readItemInput(formData: FormData, fallbackOwnerId: number, typeId: number | null) {
  const owner = readOptionalId(formData, 'ownerUserId') ?? fallbackOwnerId;
  const rateBps = readInterestRateBps(formData);
  const balanceCents = readBalanceCents(formData);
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
    typeId,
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
    currentBalanceCents: balanceCents,
    // MUST-11.7: a balance and when it was given go together. The day it was TRUE is balanceAsOfDate.
    balanceUpdatedAt: balanceCents === null ? null : nowIso(),
  });
}

/** The three forms on /bills/new. A bill that repeats is a subscription; one with typed dates is a bill. */
const newItemKind = z.enum(['subscription', 'bill', 'loan', 'warranty']);

/** Undefined when nothing was chosen; an archived category is as good a target as anywhere else. */
function readBillCategory(formData: FormData): number | undefined {
  const categoryId = readOptionalId(formData, 'categoryId');
  if (categoryId === null) return undefined;
  if (!listCategories({ includeArchived: true }).some((category) => category.id === categoryId)) {
    throw new Error('That category no longer exists.');
  }
  return categoryId;
}

export async function createWarrantyAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  // MUST-13.1: origin FIRST, before auth, before validation, before any read.
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };

  const kind = newItemKind.safeParse(formData.get('kind'));
  if (!kind.success) return { error: 'Invalid request.' };

  let itemId: number;
  try {
    const staged = readStaged(formData);
    const parsed = readItemInput(formData, user.id, null);
    if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Could not save that.' };
    // Only a bill asks these, so nothing else is ever refused over them.
    const isBill = installmentsAllowedForKind(kind.data);
    const first = isBill ? readFirstInstallment(formData) : null;
    if (first === 'half') return { error: BILL_PAIR_ERROR };
    if (first === 'not_a_number') return { error: AMOUNT_NOT_A_NUMBER };
    const categoryId = isBill ? readBillCategory(formData) : undefined;
    itemId = createWarrantyItem(
      { ...parsed.data, typeId: typeIdForNewItem(kind.data) },
      staged,
      undefined,
      user.id,
      first === null ? {} : { firstInstallment: first },
    );
    if (categoryId !== undefined) setBudgetCategory(itemId, categoryId);
  } catch (error) {
    return failure(error, 'Could not save that.');
  }

  revalidateAll(itemId);
  // Outside the try: redirect() signals by throwing, and catching it would swallow it.
  redirect(itemHref(itemId));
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

  const existing = getWarrantyItem(id.data, user);
  if (!existing) return { error: 'That one no longer exists.' };

  try {
    // The kind is fixed once the item exists: it decides what every other figure on it means.
    const parsed = readItemInput(formData, existing.ownerUserId, existing.typeId);
    if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'That was not saved.' };
    // v1.58.1: handing an item to someone else is the owner's (or an admin's) call. Other fields stay open.
    if (parsed.data.ownerUserId !== existing.ownerUserId && !canActOnOwner(existing.ownerUserId, user)) {
      return { error: NOT_YOURS_ERROR };
    }
    if (!updateWarrantyItem(id.data, parsed.data)) return { error: 'That one no longer exists.' };
  } catch (error) {
    return failure(error, 'That was not saved.');
  }

  revalidateAll(id.data);
  return { message: `${itemWord(existing.kind)} updated.` };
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
  if (!item) return { error: 'That one no longer exists.' };
  if (!canActOnOwner(item.ownerUserId, user)) return { error: NOT_YOURS_ERROR };

  const payments = formData.get('payments') === 'delete' ? typedPaymentsOn(item.id, user) : [];
  // M5: errors as return values, never thrown to the client.
  try {
    getDb().transaction(() => {
      for (const txnId of payments) {
        const gone = deleteTransaction({ txnId, userId: user.id, viewer: user });
        if ('error' in gone) throw new Error(gone.error);
      }
      // The loan named its transactions: without it they go back to the bank's name, or the household's own.
      applyRenameRules(releaseLoanNames(item.id, nowIso()));
      // Last, because the files it deletes would not come back with the rows.
      if (!deleteWarrantyItem(item.id)) throw new Error('That one no longer exists.');
    });
  } catch (error) {
    return failure(error, 'That was not deleted.');
  }

  // AFTER the delete succeeds, so a refused or failed attempt leaves no row. The name is the detail
  // because an entity_id whose row is gone tells a reader nothing on its own.
  appendAudit({ userId: user.id, action: 'delete_item', entity: 'warranty_items', entityId: id.data, detail: item.name });

  revalidateAll();
  // Outside the try: redirect() signals by throwing, and catching it would swallow it.
  redirect(PLACES[itemPlace(item.kind)].href);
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
  if (getWarrantyItem(id.data, user) === null) return { error: 'That one no longer exists.' };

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
    return failure(error, 'Could not add that document.');
  }

  revalidateAll(id.data);
  if (attached.length === 0) return { error: 'That upload expired. Please choose the file again.' };
  const added = attached.length === 1 ? 'Document added.' : `${attached.length} documents added.`;
  return { message: duplicate ? `${added} It looks like one you already have.` : added };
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
  if (receipt === null) return { error: 'That document no longer exists.' };

  // Ruling R3: a receipt has no owner of its own -- it inherits its parent item's, which is why the
  // check resolves the item rather than guessing from the receipt row.
  const item = getWarrantyItem(receipt.warrantyItemId, user);
  if (!item || !canActOnOwner(item.ownerUserId, user)) return { error: NOT_YOURS_ERROR };

  // M5: errors as return values, never thrown to the client.
  try {
    deleteWarrantyReceipt(id.data);
  } catch (error) {
    return failure(error, 'Could not delete that document.');
  }
  appendAudit({
    userId: user.id,
    action: 'delete_receipt',
    entity: 'warranty_receipts',
    entityId: id.data,
    detail: item.name,
  });
  revalidateAll(receipt.warrantyItemId);
  return { message: 'Document deleted.' };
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
  if (receipt === null) return { error: 'That document no longer exists.' };

  // S-02 fix: a receipt has no owner of its own -- same as deleteReceiptAction, the check
  // resolves the parent item. The receipt-missing wording is reused deliberately (not
  // NOT_YOURS_ERROR): a distinct "not yours" message here would be a second existence oracle
  // for receipt ids, the exact leak api/warranties/receipts/[id]/route.ts already closes by
  // answering 404 rather than 403.
  const item = getWarrantyItem(receipt.warrantyItemId, user);
  if (!item || !canActOnOwner(item.ownerUserId, user)) return { error: 'That document no longer exists.' };

  // MUST-7.16: idempotent and safe to click repeatedly. A second click on a claimed row
  // is a no-op inside enqueueOcrJob(). M5: errors as return values, never thrown.
  try {
    if (resetReceiptForReOcr(id.data) === 'busy') return { error: RECEIPT_READER_BUSY_ERROR };
  } catch (error) {
    return failure(error, 'Could not read that document again.');
  }
  revalidateAll(receipt.warrantyItemId);
  return { message: 'Reading it again. This can take a minute.' };
}

const RULE_TOO_SHORT = 'Use at least three characters, or this will match almost everything.';
const RULE_LIMIT = 'No more than five names.';
/**
 * R27c. Above this many existing matches, the save message says so. Five is a judgement, not a
 * measurement: one or two hits is a rule doing its job, and by half a dozen the text is reaching
 * things the household did not have in mind. Deliberately a WARNING threshold and not a limit --
 * nothing here refuses.
 */
const RULE_REACH_WARN_AT = 5;
const RULE_DUPLICATE = 'That name is already here.';

const loanRuleSchema = z.object({
  itemId: z.coerce.number().int().positive(),
  merchantContains: z.string().trim().min(3, RULE_TOO_SHORT).max(120),
  accountId: z.coerce.number().int().positive().nullable(),
  backfill: z.boolean(),
});

export async function saveLoanRuleAction(_prev: LoanNameState, formData: FormData): Promise<LoanNameState> {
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
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Could not add that name.' };

  const item = getWarrantyItem(parsed.data.itemId, user);
  if (!item) return { error: 'That one no longer exists.' };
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
    return failure(error, 'Could not add that name.');
  }

  let found: LoanNameState['found'];
  let message = 'Name added. It finds payments from now on.';
  // R27c. Stated, never refused: the household may have a good reason, and a loan repayment
  // genuinely does arrive as "E-TRANSFER" for a lot of people -- which is the R27 ruling's own
  // point. The number is this household's own data, so it says something a word list could not.
  if (reach > RULE_REACH_WARN_AT) {
    message += ` It already matches ${reach} transactions here, so check it is specific enough.`;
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
      message = 'Name added, but past payments were not looked for: too many tries in the last few minutes.';
    } else {
      const back = backfillLoanRule(ruleId);
      message = `Name added. ${lookedBackWords(back, item.loanDirection)}`;
      if (back.linked > 0) found = { itemId: item.id, ruleId, txnIds: back.txnIds.join(',') };
    }
  }
  revalidateAll(parsed.data.itemId);
  return { message, found };
}

/** Undo for a name that also linked past payments: both go. Payments linked by hand stay. */
export async function undoLoanRuleAction(_prev: WarrantyActionState, formData: FormData): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const parsed = z
    .object({ itemId: idField, ruleId: idField, txnIds: z.string().max(10_000).regex(/^\d+(,\d+)*$/) })
    .safeParse({ itemId: formData.get('itemId'), ruleId: formData.get('ruleId'), txnIds: formData.get('txnIds') });
  if (!parsed.success) return { error: 'Invalid request.' };
  const { itemId, ruleId, txnIds } = parsed.data;
  if (!getWarrantyItem(itemId, user)) return { error: ITEM_GONE };
  try {
    if (!undoLoanRule({ itemId, ruleId, txnIds: txnIds.split(',').map(Number) })) return { error: 'That name no longer exists.' };
  } catch (error) {
    return failure(error, 'That was not undone.');
  }
  revalidateAll(itemId);
  return { message: 'Undone.' };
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
  if (!getWarrantyItem(parsed.data.itemId, user)) return { error: 'That one no longer exists.' };
  // F10 fix-round: the rule must actually belong to the claimed itemId, not merely exist
  // somewhere -- a mismatched (tampered, or a stale-tab race against a rule that moved) pair
  // would otherwise delete an unrelated rule and revalidate the wrong item's page. Checking
  // via listLoanRules(itemId) rather than deleteLoanRule's own boolean return is what makes
  // this a real existence-under-this-item check rather than a global one.
  const rule = listLoanRules(parsed.data.itemId).find((r) => r.id === parsed.data.id);
  if (rule === undefined) return { error: 'That name no longer exists.' };
  deleteLoanRule(parsed.data.id);
  revalidateAll(parsed.data.itemId);
  return { message: 'Name deleted. Payments already linked stay linked.' };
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

const INSTALLMENT_GONE = 'That due date no longer exists.';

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
  if (!item) return { error: 'That one no longer exists.' };
  if (!installmentsAllowedForKind(item.kind)) return { error: INSTALLMENT_KIND_ERROR };

  const dueDate = str(formData, 'dueDate').trim();
  const cents = parseAmountToCents(str(formData, 'amount').trim());
  if (cents === null) return { error: AMOUNT_NOT_A_NUMBER };
  // Magnitude, the same normalisation readPriceCents() applies: a person typing -1,200.00 for a
  // bill means the size of the bill, and the CHECK in drizzle/0011 refuses anything else anyway.
  const amountCents = Math.abs(cents);

  let staged: StagedReceiptRef[];
  try {
    staged = readStaged(formData);
    addInstallment({ itemId: item.id, dueDate, amountCents });
  } catch (error) {
    return failure(error, 'Could not add that due date.');
  }
  const added = `${dayLabel(dueDate, todayIso())} added.`;
  // The photo it was read from, after the date: losing the photo must not lose the date.
  let kept = true;
  try {
    kept = staged.length === 0 || attachStagedReceipts(item.id, staged, undefined, user.id).length > 0;
  } catch (error) {
    kept = false;
    console.error('[bills] could not keep the photo of a bill', error);
  }
  revalidateAll(item.id);
  return { message: kept ? added : `${added} The file could not be kept. Add it under Documents.` };
}

export async function editInstallmentAction(
  _prev: WarrantyActionState,
  formData: FormData,
): Promise<WarrantyActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  const user = await requireUser();
  if (isSelfScoped(user)) return { error: SELF_ONLY_ERROR };
  const parsed = installmentRefSchema.safeParse({ id: formData.get('id'), itemId: formData.get('itemId') });
  if (!parsed.success) return { error: 'Invalid request.' };
  if (!getWarrantyItem(parsed.data.itemId, user)) return { error: 'That one no longer exists.' };
  if (findInstallment(parsed.data.itemId, parsed.data.id) === undefined) return { error: INSTALLMENT_GONE };

  const cents = parseAmountToCents(str(formData, 'amount').trim());
  if (cents === null) return { error: AMOUNT_NOT_A_NUMBER };
  try {
    const changed = updateInstallment({ id: parsed.data.id, dueDate: str(formData, 'dueDate').trim(), amountCents: Math.abs(cents) });
    if (!changed) return { error: 'That due date is marked paid. Mark it as not paid first, then change it.' };
  } catch (error) {
    return failure(error, 'Could not change that due date.');
  }
  revalidateAll(parsed.data.itemId);
  return { message: 'Due date changed.' };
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
  if (!getWarrantyItem(parsed.data.itemId, user)) return { error: 'That one no longer exists.' };

  // Ruling B7: NO kind check here. Removing a stored row must stay possible after a type's kind
  // has been flipped away from bill, or ruling B6's kept rows would be unreachable as well as
  // invisible.
  if (findInstallment(parsed.data.itemId, parsed.data.id) === undefined) return { error: INSTALLMENT_GONE };
  // v1.12.1 (item BA / MON-3): removeInstallment now refuses a paid/linked row, so its return
  // value must actually be read -- this used to report "Installment removed." unconditionally,
  // even on the refused case.
  if (!removeInstallment(parsed.data.id)) {
    return { error: 'That due date is marked paid. Mark it as not paid first, then delete it.' };
  }
  revalidateAll(parsed.data.itemId);
  return { message: 'Due date deleted.' };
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
  if (!item) return { error: 'That one no longer exists.' };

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
  return { message: paid ? 'Marked paid.' : 'Marked as not paid.' };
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

  if (!getWarrantyItem(parsed.data.itemId, user)) return { error: 'That one no longer exists.' };

  try {
    if (!unlinkItemTransaction(parsed.data.itemId, parsed.data.txnId, user)) {
      return { error: 'That transaction is no longer part of this.' };
    }
  } catch (error) {
    return failure(error, 'Could not unlink that transaction.');
  }
  revalidateAll(parsed.data.itemId);
  return { message: 'Unlinked. The transaction itself is untouched.' };
}
