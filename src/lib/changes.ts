import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, type SQL } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { billInstallments, changeRows, changes, transactions, transactionSplits } from '@/db/schema';
import { appendAudit } from '@/lib/audit';
import { NOT_YOURS_ERROR, ownerScope, type Viewer } from '@/lib/auth/viewer';
import { revertTraining, trainingDelta, trainingSnapshot, type TrainingSnapshot } from '@/lib/categorize/bayes';
import { applyRenameRules, buildContext, REVIEW_WHERE, type CategorizeContext } from '@/lib/categorize/engine';
import { tokenize } from '@/lib/categorize/normalize';
import { exactRuleRows, isRecurringMarkKind, restoreExactRules, type ExactRuleRow, type RuleKind } from '@/lib/categorize/rules';
import { countsMoved, restoreStoreCounts, storeCounts, type StoreCount } from '@/lib/categorize/store-counts';
import { rulesOfStore, storeKey } from '@/lib/categorize/stores';
import { nowIso } from '@/lib/clock';
import {
  loanLinksForTransactions,
  paymentLinksForTransaction,
  reverseInstallmentLinksForTransactions,
  setPaymentsOf,
  settleLoans,
} from '@/lib/loans';
import { splitsForTransactions } from '@/lib/splits';
import { z } from '@/lib/zod';

/**
 * The record of what people changed: each change can be taken back for 15 minutes and is listed for
 * 30 days.
 *
 * A change records the rows it moved, the exact rules it wrote, removed or rewrote, what the guess
 * learned from it, the loan or bill payments it tied or untied, and the parts of a split. An undo
 * puts all of that back in one
 * transaction, or refuses with nothing written: when a newer change touched the same row or what
 * the same store does next time, when anything the change wrote reads differently now, when the 15
 * minutes are over, or when the change was somebody else's.
 *
 * The person column goes back to the exact value this change replaced, never worked out again:
 * asking the attribution order a second time would move rows nobody asked about.
 */
export const UNDO_MINUTES = 15;
export const CHANGE_KEEP_DAYS = 30;
export const UNDO_MAX_ROWS = 2000;
/** A merchant is cut from bank text an import holds to 500 characters; a typed pattern is shorter. */
export const UNDO_MAX_PATTERN_CHARS = 500;
/** The longest other text a record carries: its label, a note, a rename, a pack's names. */
export const UNDO_MAX_TEXT_CHARS = 1000;
/** The longest stored timestamp a record carries. */
export const UNDO_MAX_TIME_CHARS = 40;

/** One wording, one place: past the 15 minutes. */
export const UNDO_EXPIRED_ERROR = 'That change is more than 15 minutes old, so it can no longer be undone.';
/** One wording, one place: already undone (a second click, another tab), or never made. */
export const UNDO_NOTHING_ERROR = 'Nothing to undo.';
/** One wording, one place: something the change wrote has moved since. */
export const UNDO_STALE_ERROR = 'Something in that change was edited since, so it cannot be undone. Nothing was changed.';

/** Every kind an exact rule can be written with, whichever screen wrote it. */
const UNDO_RULE_KINDS: readonly RuleKind[] = [
  'category',
  'transfer',
  'rename',
  'not_transfer',
  'attribution',
  'recurring',
  'not_recurring',
  'always_ask',
];

const ID_CHUNK = 400;

const rowColumnsSchema = z.object({
  categoryId: z.number().int().nullable(),
  categorizationSource: z.enum(['rule', 'bayes', 'manual', 'none']),
  confidence: z.number().nullable(),
  isTransfer: z.boolean(),
  newStore: z.boolean(),
  selfFiled: z.boolean(),
  trainedCategoryId: z.number().int().nullable(),
  attributedUserId: z.number().int().nullable(),
  notes: z.string().max(UNDO_MAX_TEXT_CHARS).nullable(),
  displayDescription: z.string().max(UNDO_MAX_TEXT_CHARS).nullable(),
  displaySource: z.enum(['manual', 'loan', 'rename']).nullable(),
  /** Compared only; the parts themselves are in `splits`, when this change moved them. */
  split: z.boolean(),
});
type RowColumns = z.infer<typeof rowColumnsSchema>;

/** Compared and put back only when the change itself moved them: a later rename is not in the way. */
const TEXT_COLUMNS = ['notes', 'displayDescription', 'displaySource'] as const;

/** What a store's next-time answer decides about a purchase. */
const FILING_COLUMNS = ['categoryId', 'categorizationSource'] as const;

/** Set before a store's key in `storesDecided` for the answer to "Is it a bill?". No store key starts with a space. */
const BILL_ANSWER = ' bill:';

/**
 * Every merchant_rules column. Typed against the table's own row type, so a column added to the
 * table and not here fails to compile rather than being dropped from a restore.
 */
const ruleRowSchema: z.ZodType<ExactRuleRow> = z.object({
  id: z.number().int(),
  pattern: z.string().max(UNDO_MAX_PATTERN_CHARS),
  matchType: z.enum(['exact', 'contains', 'word']),
  ruleKind: z.enum(['category', 'transfer', 'rename', 'not_transfer', 'attribution', 'recurring', 'not_recurring', 'always_ask']),
  categoryId: z.number().int().nullable(),
  renameTo: z.string().max(UNDO_MAX_TEXT_CHARS).nullable(),
  createdBy: z.number().int().nullable(),
  hitCount: z.number().int(),
  lastUsedAt: z.string().max(UNDO_MAX_TIME_CHARS).nullable(),
  createdAt: z.string().max(UNDO_MAX_TIME_CHARS),
  lastModifiedBy: z.number().int().nullable(),
  disabledAt: z.string().max(UNDO_MAX_TIME_CHARS).nullable(),
  packSource: z.string().max(UNDO_MAX_TEXT_CHARS).nullable(),
  packVersion: z.number().int().nullable(),
  installedAt: z.string().max(UNDO_MAX_TIME_CHARS).nullable(),
  packOriginKey: z.string().max(UNDO_MAX_TEXT_CHARS).nullable(),
  amountMinCents: z.number().int().nullable(),
  amountMaxCents: z.number().int().nullable(),
  attributedUserId: z.number().int().nullable(),
  corrections: z.number().int(),
  switchedFrom: z.number().int().nullable(),
  decidedAt: z.string().max(UNDO_MAX_TIME_CHARS).nullable(),
});

const splitPartSchema = z.object({
  categoryId: z.number().int().nullable(),
  amountCents: z.number().int(),
  note: z.string().max(UNDO_MAX_TEXT_CHARS).nullable(),
  personSet: z.boolean(),
  attributedUserId: z.number().int().nullable(),
  loanItemId: z.number().int().nullable().default(null),
});
type SplitPartState = z.infer<typeof splitPartSchema>;

const storeCountSchema: z.ZodType<StoreCount> = z.object({
  ruleId: z.number().int(),
  storeKey: z.string().max(UNDO_MAX_TEXT_CHARS),
  categoryId: z.number().int(),
  corrections: z.number().int(),
});

const linkSource = z.enum(['rule', 'manual']);
/** What the payment came to. Records from before part of a purchase could be on a loan have none: all of it. */
const linkAmount = z.number().int().positive().optional();
/** Said to come after the balance of its day. Records from before 2.3.0 do not say. */
const linkAfter = z.boolean().optional();

const undoSchema = z.object({
  v: z.literal(1),
  rows: z.array(
    z.object({
      id: z.number().int(),
      merchant: z.string().max(UNDO_MAX_PATTERN_CHARS),
      before: rowColumnsSchema,
      after: rowColumnsSchema,
    }),
  ),
  rules: z.object({
    /** As the change left them; the undo deletes them. */
    created: z.array(ruleRowSchema),
    /** As they were before the change deleted them; the undo inserts them again. */
    removed: z.array(ruleRowSchema),
    modified: z.array(z.object({ before: ruleRowSchema, after: ruleRowSchema })),
  }),
  /** The corrections counted for a store that has no rule of its own. */
  counts: z.object({ before: z.array(storeCountSchema), after: z.array(storeCountSchema) }).default({ before: [], after: [] }),
  training: z.object({
    tokens: z.array(z.object({ token: z.string().max(UNDO_MAX_PATTERN_CHARS), categoryId: z.number().int(), by: z.number().int() })),
    totals: z.array(z.object({ categoryId: z.number().int(), docs: z.number().int(), words: z.number().int(), created: z.boolean() })),
  }),
  /** Loan payments this change tied. The defaults here and below read records from before they were kept. */
  loanLinks: z.array(z.object({ txnId: z.number().int(), itemId: z.number().int(), source: linkSource.default('rule'), amountCents: linkAmount, afterBalance: linkAfter })),
  /** Loan payments it untied. One it made larger or smaller is in both lists. */
  loanLinksRemoved: z.array(z.object({ txnId: z.number().int(), itemId: z.number().int(), source: linkSource, amountCents: linkAmount, afterBalance: linkAfter })).default([]),
  /** Purchases this change marked a bill's payment with. */
  billPayments: z.array(z.number().int()),
  /** Bill payments it untied, with the installment each one paid. */
  billPaymentsRemoved: z
    .array(z.object({ txnId: z.number().int(), installmentId: z.number().int(), paidAt: z.string().max(UNDO_MAX_TIME_CHARS) }))
    .default([]),
  /** Purchases whose parts it wrote. No parts means not split. */
  splits: z
    .array(z.object({ txnId: z.number().int(), before: z.array(splitPartSchema), after: z.array(splitPartSchema) }))
    .default([]),
  /** The stores of the purchases this change filed and of the rules it touched. */
  stores: z.array(z.string()),
  /** The stores whose rules this change wrote. */
  storesDecided: z.array(z.string()),
});
type UndoRecord = z.infer<typeof undoSchema>;

interface RowState {
  id: number;
  merchant: string;
  columns: RowColumns;
}

/** What captureBefore saw. Opaque to callers: they hand it straight to recordChange. */
export type ChangeBefore =
  | { tooLarge: true; ids: number[] }
  | {
      tooLarge: false;
      ids: number[];
      rows: RowState[];
      patterns: string[];
      rules: ExactRuleRow[];
      counts: StoreCount[];
      /** The words the guess could learn from here, and what it knew about them. */
      words: string[];
      training: TrainingSnapshot;
      loanLinks: UndoRecord['loanLinksRemoved'];
      billPaid: UndoRecord['billPaymentsRemoved'];
      splits: Map<number, SplitPartState[]>;
    };

export type UndoResult =
  | {
      ok: true;
      rows: number;
      /** Every change that was taken back, the later ones that stood on it included. */
      changeIds: number[];
      /** The rows that wait in Review again because of it. */
      back: number[];
    }
  | { ok: false; error: string };

function chunked<T>(ids: readonly number[], read: (chunk: number[]) => T[]): T[] {
  const out: T[] = [];
  for (let offset = 0; offset < ids.length; offset += ID_CHUNK) out.push(...read(ids.slice(offset, offset + ID_CHUNK)));
  return out;
}

function readRows(ids: readonly number[]): RowState[] {
  const db = getDb();
  const split = new Set(
    chunked(ids, (chunk) =>
      db.selectDistinct({ txnId: transactionSplits.txnId }).from(transactionSplits).where(inArray(transactionSplits.txnId, chunk)).all(),
    ).map((row) => row.txnId),
  );
  return chunked(ids, (chunk) =>
    db
      .select({
        id: transactions.id,
        merchant: transactions.normalizedMerchant,
        categoryId: transactions.categoryId,
        categorizationSource: transactions.categorizationSource,
        confidence: transactions.confidence,
        isTransfer: transactions.isTransfer,
        newStore: transactions.newStore,
        selfFiled: transactions.selfFiled,
        trainedCategoryId: transactions.trainedCategoryId,
        attributedUserId: transactions.attributedUserId,
        notes: transactions.notes,
        displayDescription: transactions.displayDescription,
        displaySource: transactions.displaySource,
      })
      .from(transactions)
      .where(inArray(transactions.id, chunk))
      .all(),
  ).map(({ id, merchant, ...columns }) => ({ id, merchant, columns: { ...columns, split: split.has(id) } }));
}

function billPaid(ids: readonly number[]): UndoRecord['billPaymentsRemoved'] {
  return chunked(ids, (chunk) =>
    getDb()
      .select({ txnId: billInstallments.paidTxnId, installmentId: billInstallments.id, paidAt: billInstallments.paidAt })
      .from(billInstallments)
      .where(inArray(billInstallments.paidTxnId, chunk))
      .all(),
  ).map((row) => ({ txnId: row.txnId as number, installmentId: row.installmentId, paidAt: row.paidAt ?? '' }));
}

function loanLinks(ids: readonly number[]): UndoRecord['loanLinksRemoved'] {
  return [...loanLinksForTransactions([...ids]).values()].flat().map(({ txnId, itemId, source, amountCents, afterBalance }) => ({ txnId, itemId, source, amountCents, afterBalance }));
}

function splitParts(ids: readonly number[]): Map<number, SplitPartState[]> {
  const out = new Map<number, SplitPartState[]>();
  for (const [txnId, parts] of splitsForTransactions([...ids])) {
    out.set(
      txnId,
      parts.map((part) => ({
        categoryId: part.categoryId,
        amountCents: part.amountCents,
        note: part.note ?? null,
        personSet: part.personSet === true,
        attributedUserId: part.attributedUserId ?? null,
        loanItemId: part.loanItemId ?? null,
      })),
    );
  }
  return out;
}

type Payment = { txnId: number; itemId: number; amountCents?: number };
const samePayment = (a: Payment) => (b: Payment) =>
  a.txnId === b.txnId && a.itemId === b.itemId && (a.amountCents === undefined || b.amountCents === undefined || a.amountCents === b.amountCents);

function sameParts(a: readonly SplitPartState[], b: readonly SplitPartState[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const COLUMNS = Object.keys(rowColumnsSchema.shape) as (keyof RowColumns)[];

function sameColumns(a: RowColumns, b: RowColumns, columns: readonly (keyof RowColumns)[] = COLUMNS): boolean {
  return columns.every((column) => a[column] === b[column]);
}

/** Every column, hit count and last use included: a rule that fired since has filed rows this record never saw. */
function sameRule(a: ExactRuleRow, b: ExactRuleRow): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof ExactRuleRow>;
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
}

function asPattern(merchant: string): string {
  return merchant.trim().toUpperCase();
}

/**
 * Read this before a change, hand it to recordChange after: the rows, every exact rule on their
 * bank texts and on their stores (and on `merchants`, for a change that names stores rather than
 * rows), the training behind their words, their parts, and the loan and bill payments they make. Past
 * UNDO_MAX_ROWS it reads nothing, and the change is listed without an undo.
 */
export function captureBefore(
  input: { rowIds: readonly number[]; merchants?: readonly string[] },
  ctx: CategorizeContext = buildContext(),
): ChangeBefore {
  const ids = [...new Set(input.rowIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length > UNDO_MAX_ROWS) return { tooLarge: true, ids };
  const rows = readRows(ids);
  const texts = [...new Set([...rows.map((row) => row.merchant), ...(input.merchants ?? [])].map(asPattern))].filter((text) => text !== '');
  const patterns = new Set(texts);
  for (const key of new Set(texts.map((text) => storeKey(text, ctx)))) {
    patterns.add(key);
    for (const rule of rulesOfStore(key, ctx)) patterns.add(rule.pattern);
  }
  const words = [...new Set(rows.flatMap((row) => tokenize(row.merchant)))];
  return {
    tooLarge: false,
    ids,
    rows,
    patterns: [...patterns],
    rules: exactRuleRows([...patterns], UNDO_RULE_KINDS),
    counts: storeCounts([...patterns]),
    words,
    training: trainingSnapshot(words),
    loanLinks: loanLinks(ids),
    billPaid: billPaid(ids),
    splits: splitParts(ids),
  };
}

/**
 * After a change: reads the same things again, keeps only what differs and adds it to the record.
 * Null when nothing moved, so a click that changed nothing never shows up as a change.
 */
export function recordChange(
  input: {
    userId: number;
    kind: string;
    label: string;
    detail?: string;
    /** Shared by the changes one press made, so undoBatch takes them all back. */
    batchId?: string | null;
    before: ChangeBefore;
    at: Date;
  },
  ctx?: CategorizeContext,
): number | null {
  const { before } = input;
  if (before.tooLarge) return insertChange(input, before.ids, null);

  const context = ctx ?? buildContext();
  const now = new Map(readRows(before.ids).map((row) => [row.id, row]));
  const rows: UndoRecord['rows'] = [];
  for (const prior of before.rows) {
    const row = now.get(prior.id);
    if (row === undefined || (sameColumns(prior.columns, row.columns) && prior.merchant === row.merchant)) continue;
    rows.push({ id: prior.id, merchant: row.merchant, before: prior.columns, after: row.columns });
  }

  const priorRules = new Map(before.rules.map((rule) => [rule.id, rule]));
  const afterRules = new Map(exactRuleRows(before.patterns, UNDO_RULE_KINDS).map((rule) => [rule.id, rule]));
  const rules: UndoRecord['rules'] = { created: [], removed: [], modified: [] };
  for (const [id, rule] of afterRules) {
    const prior = priorRules.get(id);
    if (prior === undefined) rules.created.push(rule);
    else if (!sameRule(prior, rule)) rules.modified.push({ before: prior, after: rule });
  }
  for (const [id, prior] of priorRules) if (!afterRules.has(id)) rules.removed.push(prior);

  const linksNow = loanLinks(before.ids);
  const paidNow = billPaid(before.ids);
  const partsNow = splitParts(before.ids);
  const moved = {
    loanLinks: linksNow.filter((link) => !before.loanLinks.some(samePayment(link))),
    loanLinksRemoved: before.loanLinks.filter((link) => !linksNow.some(samePayment(link))),
    billPayments: paidNow.filter((row) => !before.billPaid.some((prior) => prior.installmentId === row.installmentId)).map((row) => row.txnId),
    billPaymentsRemoved: before.billPaid.filter((prior) => !paidNow.some((row) => row.installmentId === prior.installmentId)),
    splits: before.ids.flatMap((txnId) => {
      const [was, is] = [before.splits.get(txnId) ?? [], partsNow.get(txnId) ?? []];
      return sameParts(was, is) ? [] : [{ txnId, before: was, after: is }];
    }),
  } satisfies Partial<UndoRecord>;

  // Both sides of a rewritten rule: a rename moves one from the store's old key to its new one.
  const changedRules = [...rules.created, ...rules.removed, ...rules.modified.flatMap((pair) => [pair.before, pair.after])];
  if (rows.length === 0 && changedRules.length === 0 && Object.values(moved).every((list) => list.length === 0)) return null;

  // Whether a store is a bill and what it does next time are two answers; neither stands on the other.
  const billAnswer = (rule: ExactRuleRow) => `${BILL_ANSWER}${storeKey(rule.pattern, context)}`;
  const storesDecided = [...new Set(changedRules.map((rule) => (isRecurringMarkKind(rule.ruleKind) ? billAnswer(rule) : storeKey(rule.pattern, context))))];
  // Both are written on the name a rename gives, so both stand on it.
  const renamed = changedRules.filter((rule) => rule.ruleKind === 'rename').map(billAnswer);
  // A split, a transfer or a payment is about one purchase, so a later answer about its store is not in its way.
  const filed = rows.filter((row) => !sameColumns(row.before, row.after, FILING_COLUMNS));
  const record: UndoRecord = {
    v: 1,
    rows,
    rules,
    counts: countsMoved(before.counts, storeCounts(before.patterns)),
    training: trainingDelta(before.training, trainingSnapshot(before.words)),
    ...moved,
    stores: [...new Set([...filed.map((row) => storeKey(row.merchant, context)), ...storesDecided, ...renamed])].filter((key) => key !== ''),
    storesDecided,
  };
  return insertChange(input, touchedIds(record), record);
}

/** The transactions an undo puts back: the moved rows, and the rows whose payment or parts it moved. */
function touchedIds(record: UndoRecord): number[] {
  const ids = [
    ...record.rows.map((row) => row.id),
    ...record.billPayments,
    ...[...record.loanLinks, ...record.loanLinksRemoved, ...record.billPaymentsRemoved, ...record.splits].map((one) => one.txnId),
  ];
  return [...new Set(ids)].sort((a, b) => a - b);
}

function insertChange(
  input: { userId: number; kind: string; label: string; detail?: string; batchId?: string | null; at: Date },
  rowIds: readonly number[],
  record: UndoRecord | null,
): number {
  return getDb().transaction((tx) => {
    const { id } = tx
      .insert(changes)
      .values({
        userId: input.userId,
        batchId: input.batchId ?? null,
        at: nowIso(input.at),
        kind: input.kind,
        // Cut to the length a reader holds a label to, so a long store name never costs the undo.
        label: input.label.slice(0, UNDO_MAX_TEXT_CHARS),
        detail: (input.detail ?? '').slice(0, UNDO_MAX_TEXT_CHARS),
        undoJson: record === null ? null : JSON.stringify(record),
      })
      .returning({ id: changes.id })
      .get();
    const known = record === null ? new Set(readIds(rowIds)) : null;
    const ids = known === null ? rowIds : rowIds.filter((rowId) => known.has(rowId));
    for (let offset = 0; offset < ids.length; offset += ID_CHUNK) {
      tx.insert(changeRows)
        .values(ids.slice(offset, offset + ID_CHUNK).map((txnId) => ({ changeId: id, txnId })))
        .run();
    }
    return id;
  });
}

/** Which of these rows exist, for a change too large to have read them. */
function readIds(ids: readonly number[], where?: SQL): number[] {
  return chunked(ids, (chunk) => getDb().select({ id: transactions.id }).from(transactions).where(and(inArray(transactions.id, chunk), where)).all()).map(
    (row) => row.id,
  );
}

export type ChangeRecord = typeof changes.$inferSelect;

function parseRecord(change: Pick<ChangeRecord, 'undoJson'>): UndoRecord | null {
  if (change.undoJson === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(change.undoJson);
  } catch {
    return null;
  }
  const result = undoSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/** Over once more than 15 minutes have passed; at exactly 15 a change can still be undone. */
function expired(change: Pick<ChangeRecord, 'at'>, now: Date): boolean {
  const made = Date.parse(change.at);
  return !Number.isFinite(made) || now.getTime() > made + UNDO_MINUTES * 60_000;
}

/** Thrown inside the undo transaction to unwind it; never escapes this file. */
class UndoRefused extends Error {}

/** better-sqlite3 names a constraint failure SQLITE_CONSTRAINT_*; drizzle may wrap it in a cause. */
function isConstraintError(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current instanceof Error && depth < 4; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

interface Later {
  change: ChangeRecord;
  rowIds: Set<number>;
  storesDecided: Set<string>;
}

/** Every change after `id` that still stands, whoever made it. */
function standingAfter(id: number): Later[] {
  const later = getDb()
    .select()
    .from(changes)
    .where(and(gt(changes.id, id), isNull(changes.undoneAt)))
    .orderBy(asc(changes.id))
    .all();
  const rowsOf = rowIdsOf(later.map((change) => change.id));
  return later.map((change) => ({
    change,
    rowIds: new Set(rowsOf.get(change.id) ?? []),
    storesDecided: new Set(parseRecord(change)?.storesDecided ?? []),
  }));
}

function rowIdsOf(changeIds: readonly number[]): Map<number, number[]> {
  const out = new Map<number, number[]>();
  const rows = chunked(changeIds, (chunk) =>
    getDb().select().from(changeRows).where(inArray(changeRows.changeId, chunk)).orderBy(asc(changeRows.txnId)).all(),
  );
  for (const row of rows) {
    const list = out.get(row.changeId);
    if (list === undefined) out.set(row.changeId, [row.txnId]);
    else list.push(row.txnId);
  }
  return out;
}

/** Does a later change stand on this one: the same row, or what the same store does next time? */
function standsOn(later: Later, record: UndoRecord): boolean {
  return touchedIds(record).some((id) => later.rowIds.has(id)) || record.stores.some((key) => later.storesDecided.has(key));
}

/** Is everything the change wrote still exactly as it left it? */
function stillAsLeft(record: UndoRecord): boolean {
  const current = new Map(readRows(record.rows.map((row) => row.id)).map((row) => [row.id, row]));
  for (const row of record.rows) {
    const now = current.get(row.id);
    if (now === undefined || now.merchant !== row.merchant) return false;
    const compared = COLUMNS.filter(
      (column) => !(TEXT_COLUMNS as readonly string[]).includes(column) || row.before[column] !== row.after[column],
    );
    if (!sameColumns(now.columns, row.after, compared)) return false;
  }

  const { created, removed, modified } = record.rules;
  const recorded = [...created, ...removed, ...modified.map((pair) => pair.after)];
  if (recorded.length > 0) {
    const rules = new Map(exactRuleRows([...new Set(recorded.map((rule) => rule.pattern))], UNDO_RULE_KINDS).map((rule) => [rule.id, rule]));
    if (removed.some((rule) => rules.has(rule.id))) return false;
    for (const rule of [...created, ...modified.map((pair) => pair.after)]) {
      const now = rules.get(rule.id);
      if (now === undefined || !sameRule(now, rule)) return false;
    }
  }

  const links = loanLinks([...record.loanLinks, ...record.loanLinksRemoved].map((link) => link.txnId));
  if (record.loanLinks.some((link) => !links.some((row) => samePayment(link)(row) && row.source === link.source))) return false;
  if (record.loanLinksRemoved.some((link) => links.some(samePayment(link)))) return false;

  const paid = new Set(billPaid(record.billPayments).map((row) => row.txnId));
  if (record.billPayments.some((id) => !paid.has(id))) return false;

  const parts = splitParts(record.splits.map((split) => split.txnId));
  return record.splits.every((split) => sameParts(parts.get(split.txnId) ?? [], split.after));
}

/**
 * Each transaction back on exactly the loans it was on, at the size it was, with what the change
 * tied gone. Whoever undoes: a self-only person's payment can match a loan they cannot open, and
 * leaving it linked would be half an undo. Refuses when a loan is gone or a bill has the payment now.
 */
function restoreLoanPayments(record: UndoRecord, now: Date): void {
  const touched = [...new Set([...record.loanLinks, ...record.loanLinksRemoved].map((link) => link.txnId))];
  const whole = new Map(
    chunked(touched, (chunk) =>
      getDb().select({ id: transactions.id, amountCents: transactions.amountCents }).from(transactions).where(inArray(transactions.id, chunk)).all(),
    ).map((row) => [row.id, Math.abs(row.amountCents)]),
  );
  const links = loanLinks(touched);
  for (const txnId of touched) {
    const back = record.loanLinksRemoved.filter((link) => link.txnId === txnId);
    if (back.length > 0 && paymentLinksForTransaction(txnId).bills > 0) throw new UndoRefused(UNDO_STALE_ERROR);
    const stay = links.filter((link) => link.txnId === txnId && !record.loanLinks.some(samePayment(link)));
    const payments = [...stay, ...back].map(({ itemId, source, amountCents, afterBalance }) => ({ itemId, source, afterBalance, amountCents: amountCents ?? whole.get(txnId) ?? 0 }));
    try {
      settleLoans(setPaymentsOf({ txnId, payments, at: nowIso(now) }), now);
    } catch {
      throw new UndoRefused(UNDO_STALE_ERROR);
    }
  }
}

/** Marks the bills paid that a change unmarked. Refuses when one has been paid by something else since. */
function restoreBillPayments(record: UndoRecord): void {
  const db = getDb();
  for (const payment of record.billPaymentsRemoved) {
    const tied = db
      .update(billInstallments)
      .set({ paidAt: payment.paidAt, paidTxnId: payment.txnId, unlinkedAt: null })
      .where(and(eq(billInstallments.id, payment.installmentId), isNull(billInstallments.paidAt)))
      .run();
    if (tied.changes === 0) throw new UndoRefused(UNDO_STALE_ERROR);
  }
}

function restoreParts(record: UndoRecord, stamp: string): void {
  const db = getDb();
  for (const { txnId, before } of record.splits) {
    db.delete(transactionSplits).where(eq(transactionSplits.txnId, txnId)).run();
    if (before.length > 0) db.insert(transactionSplits).values(before.map((part) => ({ txnId, ...part, createdAt: stamp }))).run();
    // The budget alerts look at updated_at to see that a figure moved.
    db.update(transactions).set({ updatedAt: stamp }).where(eq(transactions.id, txnId)).run();
  }
}

/** Puts one change back, inside the caller's transaction. Throws to refuse. */
function revert(change: ChangeRecord, viewer: Viewer, now: Date): { record: UndoRecord; removed: number; restored: number } {
  if (change.userId !== viewer.id) throw new UndoRefused(NOT_YOURS_ERROR);
  if (change.undoneAt !== null) throw new UndoRefused(UNDO_NOTHING_ERROR);
  if (expired(change, now)) throw new UndoRefused(UNDO_EXPIRED_ERROR);
  const record = parseRecord(change);
  if (record === null) throw new UndoRefused(UNDO_NOTHING_ERROR);

  const scope = ownerScope(viewer);
  // A row that no longer exists is not someone else's; the comparison below refuses it.
  if (scope !== null && readRows(touchedIds(record)).some((row) => row.columns.attributedUserId !== scope)) {
    throw new UndoRefused(NOT_YOURS_ERROR);
  }
  if (standingAfter(change.id).some((later) => standsOn(later, record)) || !stillAsLeft(record)) throw new UndoRefused(UNDO_STALE_ERROR);

  const db = getDb();
  const stamp = nowIso(now);
  reverseInstallmentLinksForTransactions(record.billPayments);
  restoreParts(record, stamp);
  restoreLoanPayments(record, now);
  restoreBillPayments(record);

  for (const row of record.rows) {
    const { before, after } = row;
    const renamed = before.displayDescription !== after.displayDescription || before.displaySource !== after.displaySource;
    db.update(transactions)
      .set({
        categoryId: before.categoryId,
        categorizationSource: before.categorizationSource,
        confidence: before.confidence,
        isTransfer: before.isTransfer,
        newStore: before.newStore,
        selfFiled: before.selfFiled,
        trainedCategoryId: before.trainedCategoryId,
        attributedUserId: before.attributedUserId,
        ...(before.notes === after.notes ? {} : { notes: before.notes }),
        ...(renamed ? { displayDescription: before.displayDescription, displaySource: before.displaySource } : {}),
        updatedAt: stamp,
      })
      .where(eq(transactions.id, row.id))
      .run();
  }
  revertTraining(record.training);
  const rules = restoreExactRules({
    before: [...record.rules.removed, ...record.rules.modified.map((pair) => pair.before)],
    createdIds: record.rules.created.map((rule) => rule.id),
  });
  restoreStoreCounts(record.counts);
  db.update(changes).set({ undoneAt: stamp, undoJson: null }).where(eq(changes.id, change.id)).run();
  return { record, ...rules };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** `Undid: Corner Bistro, 3 purchases: filed as Restaurants (1 rule removed)`. */
function auditDetail(label: string, more: number, removed: number, restored: number): string {
  const parts: string[] = [];
  if (more > 0) parts.push(`and ${plural(more, 'more change', 'more changes')}`);
  if (removed > 0) parts.push(`${plural(removed, 'rule', 'rules')} removed`);
  if (restored > 0) parts.push(`${plural(restored, 'rule', 'rules')} restored`);
  const sentence = label.trim().replace(/\.+$/, '');
  return parts.length === 0 ? `Undid: ${sentence}` : `Undid: ${sentence} (${parts.join(', ')})`;
}

/** Takes back every one of these changes, newest first, or none of them. */
function undoAll(list: readonly ChangeRecord[], viewer: Viewer, now: Date): UndoResult {
  const newestFirst = [...list].sort((a, b) => b.id - a.id);
  try {
    return getDb().transaction(() => {
      const rowIds = new Set<number>();
      const waited = new Set(readIds([...rowIdsOf(newestFirst.map((change) => change.id)).values()].flat(), REVIEW_WHERE));
      const relabelled = new Set<number>();
      let renames = false;
      const ruleIds: number[] = [];
      let rulesRemoved = 0;
      let rulesRestored = 0;
      for (const change of newestFirst) {
        const { record, removed, restored } = revert(change, viewer, now);
        for (const id of touchedIds(record)) rowIds.add(id);
        for (const row of record.rows) if (row.before.displayDescription !== row.after.displayDescription) relabelled.add(row.id);
        const rules = [...record.rules.created, ...record.rules.removed, ...record.rules.modified.map((pair) => pair.after)];
        renames ||= rules.some((rule) => rule.ruleKind === 'rename');
        ruleIds.push(...rules.map((rule) => rule.id));
        rulesRemoved += removed;
        rulesRestored += restored;
      }
      // The name a store has now, for a row whose old name came from a rule that has gone or changed since.
      applyRenameRules(renames ? undefined : [...relabelled]);
      const oldest = newestFirst[newestFirst.length - 1] as ChangeRecord;
      appendAudit({
        userId: viewer.id,
        action: 'undo_bulk_action',
        entity: rowIds.size > 0 ? 'transactions' : 'merchant_rules',
        entityId: rowIds.size > 0 ? Math.min(...rowIds) : ruleIds.length > 0 ? Math.min(...ruleIds) : 0,
        detail: auditDetail(oldest.label, newestFirst.length - 1, rulesRemoved, rulesRestored),
        at: nowIso(now),
      });
      const back = readIds([...rowIds], REVIEW_WHERE).filter((id) => !waited.has(id));
      return { ok: true as const, rows: rowIds.size, changeIds: newestFirst.map((change) => change.id), back };
    });
  } catch (error) {
    if (error instanceof UndoRefused) return { ok: false, error: error.message };
    if (isConstraintError(error)) return { ok: false, error: UNDO_STALE_ERROR };
    throw error;
  }
}

/** These changes and every later one that stands on them, whoever made it. */
function withStandingLater(list: readonly ChangeRecord[]): ChangeRecord[] {
  const taken = list.flatMap((change) => {
    const record = change.undoneAt === null ? parseRecord(change) : null;
    return record === null ? [] : [{ id: change.id, record }];
  });
  if (taken.length === 0) return [...list];
  const known = new Set(list.map((change) => change.id));
  const out = [...list];
  for (const later of standingAfter(Math.min(...taken.map((one) => one.id)))) {
    if (known.has(later.change.id)) continue;
    if (!taken.some((earlier) => earlier.id < later.change.id && standsOn(later, earlier.record))) continue;
    out.push(later.change);
    const record = parseRecord(later.change);
    if (record !== null) taken.push({ id: later.change.id, record });
  }
  return out;
}

/**
 * Takes one of the viewer's own changes back. `withLater` takes back the changes that stand on it
 * first (filing a store, then giving it a person: one Undo clears both), or nothing when one of
 * those is somebody else's.
 */
export function undoChange(input: { viewer: Viewer; changeId: number; now: Date; withLater?: boolean }): UndoResult {
  const change = getDb().select().from(changes).where(eq(changes.id, input.changeId)).get();
  if (change === undefined) return { ok: false, error: UNDO_NOTHING_ERROR };
  if (change.userId !== input.viewer.id) return { ok: false, error: NOT_YOURS_ERROR };
  return undoAll(input.withLater === true ? withStandingLater([change]) : [change], input.viewer, input.now);
}

/**
 * Takes back all of these changes of the viewer's, or none: what one press did in more than one
 * change. `withLater` as in undoChange.
 */
export function undoChanges(input: { viewer: Viewer; changeIds: readonly number[]; now: Date; withLater?: boolean }): UndoResult {
  const ids = [...new Set(input.changeIds)];
  const list = chunked(ids, (chunk) => getDb().select().from(changes).where(inArray(changes.id, chunk)).all());
  if (list.length === 0 || list.length < ids.length) return { ok: false, error: UNDO_NOTHING_ERROR };
  return undoAll(input.withLater === true ? withStandingLater(list) : list, input.viewer, input.now);
}

/** Takes back everything one press did that has not been undone already, or none of it. */
export function undoBatch(input: { viewer: Viewer; batchId: string; now: Date }): UndoResult {
  const list = getDb().select().from(changes).where(eq(changes.batchId, input.batchId)).all();
  if (list.some((change) => change.userId !== input.viewer.id)) return { ok: false, error: NOT_YOURS_ERROR };
  const standing = list.filter((change) => change.undoneAt === null);
  if (standing.length === 0) return { ok: false, error: UNDO_NOTHING_ERROR };
  return undoAll(standing, input.viewer, input.now);
}

export interface RecentChange {
  id: number;
  batchId: string | null;
  at: string;
  label: string;
  detail: string;
  rowIds: number[];
  /** Undo would work right now. When it would not, the screen offers Edit instead. */
  undoable: boolean;
  undone: boolean;
}

/** The viewer's own changes of the last 30 days, newest first. */
export function recentChanges(input: { viewer: Viewer; now: Date; limit?: number }): RecentChange[] {
  const since = nowIso(new Date(input.now.getTime() - CHANGE_KEEP_DAYS * 86_400_000));
  const list = getDb()
    .select()
    .from(changes)
    .where(and(eq(changes.userId, input.viewer.id), gte(changes.at, since)))
    .orderBy(desc(changes.id))
    .limit(Math.max(1, input.limit ?? 200))
    .all();
  const rowsOf = rowIdsOf(list.map((change) => change.id));

  const records = new Map<number, UndoRecord>();
  for (const change of list) {
    if (change.undoneAt !== null || expired(change, input.now)) continue;
    const record = parseRecord(change);
    if (record !== null) records.set(change.id, record);
  }
  const later = records.size === 0 ? [] : standingAfter(Math.min(...records.keys()));
  return list.map((change) => {
    const record = records.get(change.id);
    return {
      id: change.id,
      batchId: change.batchId,
      at: change.at,
      label: change.label,
      detail: change.detail,
      rowIds: rowsOf.get(change.id) ?? [],
      undoable: record !== undefined && !later.some((other) => other.change.id > change.id && standsOn(other, record)),
      undone: change.undoneAt !== null,
    };
  });
}

/** The viewer's newest change, undone or not. */
export function newestChange(userId: number): ChangeRecord | null {
  return getDb().select().from(changes).where(eq(changes.userId, userId)).orderBy(desc(changes.id)).limit(1).get() ?? null;
}

/**
 * Nightly: empties what an undo would have put back once its 15 minutes are over (a purchase's old
 * note or person has no reason to be kept a second time), and drops changes older than 30 days.
 * Returns how many changes were dropped.
 */
export function purgeChanges(now: Date): number {
  const db = getDb();
  const undoCutoff = nowIso(new Date(now.getTime() - UNDO_MINUTES * 60_000));
  const keepCutoff = nowIso(new Date(now.getTime() - CHANGE_KEEP_DAYS * 86_400_000));
  return db.transaction((tx) => {
    tx.update(changes)
      .set({ undoJson: null })
      .where(and(lt(changes.at, undoCutoff), isNotNull(changes.undoJson)))
      .run();
    return tx.delete(changes).where(lt(changes.at, keepCutoff)).run().changes;
  });
}
