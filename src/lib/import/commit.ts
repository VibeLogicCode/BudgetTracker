import { and, desc, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { getDb } from '@/db/client';
import {
  accountBalanceSnapshots,
  accounts,
  billInstallments,
  imports,
  loanPayments,
  transactionImports,
  transactionSplits,
  transactions,
  users,
  warrantyItems,
} from '@/db/schema';
import { resolveAttribution } from '@/lib/attribution';
import { buildContext } from '@/lib/categorize/engine';
import { listRules, matchRule } from '@/lib/categorize/rules';
import { purchaseAsks } from '@/lib/categorize/stores';
import { nowIso } from '@/lib/clock';
import { catchUpLoans, reverseInstallmentLinksForTransactions, reverseLoanLinksForTransactions } from '@/lib/loans';
import { deleteCsvSnapshotsForAccountDates, recordBalanceSnapshot } from '@/lib/networth';
import { listAccountCardPeople } from './card-people';
import { classifyNewRows, type ClassifyRow, type RowClassification } from './cross-source';
import { findExistingByExternalIds, findExistingByHashes, type HashedRow } from './dedup';
import { getImportHooks } from './hooks';
import { normalizeCardValue, type ImportMapping } from './mapping';
import type { ImportOrigin } from './origin';
import { closingBalancesByDate, type ParseResult, type RowError } from './parse';
import {
  countWaitingForImport,
  deleteWaitingForImport,
  recordSetAside,
  removeSetAside,
  reopenSetAsideFor,
} from './set-aside';

export type CommitRow = HashedRow & { externalId?: string | null };

/** What a person chose for one listed row in the preview: leave it out, or import it anyway. */
export type RowDecision = 'skip' | 'import';

/**
 * SQLite has no strict column typing, so a malformed row (e.g. a non-numeric
 * amountCents) would otherwise be silently written instead of failing the
 * whole import. Validate the fields we're about to persist so corruption
 * throws inside the transaction and rolls back, instead of landing in the DB.
 *
 * A SimpleFIN row dedups on external_id and never carries a CSV dedup hash
 * (it is stamped '' by the caller and written as NULL), so the dedupHash
 * check is skipped for those rows.
 */
function assertInsertable(row: CommitRow): void {
  // '' is not NULL: an empty-string external_id would still satisfy the
  // partial unique index's `where external_id is not null` and could collide
  // across unrelated rows, so it must coalesce to null exactly like nullish.
  const providerId = row.externalId || null;
  if (typeof row.amountCents !== 'number' || !Number.isFinite(row.amountCents)) {
    throw new Error(`Invalid amountCents for row with dedupHash ${String(row.dedupHash)}`);
  }
  if (typeof row.date !== 'string' || row.date.length === 0) {
    throw new Error(`Invalid date for row with dedupHash ${String(row.dedupHash)}`);
  }
  if (typeof row.rawDescription !== 'string' || row.rawDescription.length === 0) {
    throw new Error(`Invalid rawDescription for row with dedupHash ${String(row.dedupHash)}`);
  }
  if (!providerId && (typeof row.dedupHash !== 'string' || row.dedupHash.length === 0)) {
    throw new Error('Invalid dedupHash for row');
  }
  if (typeof row.hashVersion !== 'number') {
    throw new Error(`Invalid hashVersion for row with dedupHash ${row.dedupHash}`);
  }
}

export interface CommitInput {
  accountId: number;
  profileId: number | null;
  filename: string;
  importedBy: number;
  rows: CommitRow[];
  errors: RowError[];
  at?: Date;
  /**
   * Spec 2026-08-22, v1.6.0, MUST-3.3. Optional because the SimpleFIN sync path
   * (src/lib/simplefin/sync.ts) has no CSV mapping at all and its rows carry no `cells` —
   * omitting it (or passing one whose `cardCol` is null, which every CSV mapping was before
   * v1.6.0) is exactly today's behaviour: every row attributes to `account.ownerUserId`.
   */
  mapping?: ImportMapping | null;
  /**
   * v1.8.0 (spec 2026-08-23, Task 3). Which physical row of a same-date group is that date's
   * chronologically LAST (closing) row — see closingBalancesByDate's doc comment. Optional
   * for the same reason `mapping` above is: the SimpleFIN sync path (src/lib/simplefin/sync.ts)
   * has no CSV file to detect a direction from, and every hand-built CommitRow outside the
   * real CSV path stamps balanceCents: null on every row, which makes closingBalancesByDate
   * return an empty map regardless of dateOrder — so 'oldest_first' is a safe, inert default
   * for every caller that omits this.
   */
  dateOrder?: ParseResult['dateOrder'];
  /**
   * v1.61.0. Which road these rows took; stored on every inserted row and on every set-aside
   * record, and the origin the cross-source check compares against. Omitted, each row takes `ofx`
   * when it carries a provider id and `csv` otherwise, which is what every caller before v1.61.0
   * meant; flow.ts and sync.ts pass it.
   */
  origin?: ImportOrigin;
  /**
   * v1.61.0. The preview's choice per listed row, by key (externalId || dedupHash). A possible
   * duplicate with no entry here is HELD: written to set_aside_rows as waiting, counted nowhere
   * until Keep both. That covers the sync, a batch import and any client that skipped the preview.
   */
  rowDecisions?: Map<string, RowDecision>;
}

export interface CommitResult {
  importId: number;
  rowsAdded: number;
  rowsDuplicate: number;
  rowsError: number;
  insertedTransactionIds: number[];
  duplicateTransactionIds: number[];
  /**
   * SHOULD-3.6. Human-readable attribution split for the rows this call actually inserted,
   * e.g. "8 rows to Alex, 5 rows to Sam, 2 rows to the account owner (no card
   * match)" — null whenever there is nothing card-specific to report: `mapping.cardCol` is
   * null/absent, or nothing was inserted (an all-duplicate commit has no NEW attribution to
   * announce; the pre-existing rows keep whatever they already had).
   */
  attributionSummary: string | null;
  /**
   * v1.59.0. Every normalized card value among the rows this call INSERTED that no person is linked
   * to on this account, with how many inserted rows carried it, most rows first (ties by value). A
   * blank cell is not a value and never appears. `[]` whenever there is no cardholder column, and
   * for an all-duplicate commit. The card value is never stored on a transaction, so this is the
   * only moment the app can name them.
   */
  unlinkedCardValues: { value: string; rowCount: number }[];
  /** The sentence for `unlinkedCardValues`, or null when it is empty. */
  unlinkedCardSummary: string | null;
  /**
   * v1.61.0. Rows left out because of set_aside_rows: a key a person left out before (or deleted),
   * a key already waiting in Needs review, or a possible duplicate the person chose to leave out.
   * `rowsDuplicate` keeps counting exact duplicates only.
   */
  rowsSetAside: number;
  /** v1.61.0. Possible duplicates nobody decided on, now waiting in Needs review. */
  rowsHeld: number;
  /** The set_aside_rows ids of the held rows. */
  heldIds: number[];
}

/** `Not linked to anyone yet: CARD 2002 (2 rows), CARD 3003 (1 row). Link them under ...` */
function unlinkedCardSentence(values: { value: string; rowCount: number }[]): string | null {
  if (values.length === 0) return null;
  const list = values.map(({ value, rowCount }) => `${value} (${rowCount} ${rowCount === 1 ? 'row' : 'rows'})`).join(', ');
  return `Not linked to anyone yet: ${list}. Link them under Cardholder assignments before the next import.`;
}

export function commitImport(input: CommitInput): CommitResult {
  const db = getDb();
  const at = input.at ?? new Date();
  const timestamp = nowIso(at);
  const { normalizeMerchant } = getImportHooks();

  const account = db
    .select({ ownerUserId: accounts.ownerUserId })
    .from(accounts)
    .where(eq(accounts.id, input.accountId))
    .get();
  if (!account) throw new Error(`No account ${input.accountId}`);
  // Captured into its own const, rather than referencing `account.ownerUserId` directly
  // inside resolveAttribution below: TS does not carry the `if (!account) throw` narrowing
  // above across a nested function boundary, so the closure would otherwise see `account`
  // as possibly undefined again.
  const ownerUserId = account.ownerUserId ?? null;

  // MUST-3.3: loaded ONCE per commit, never per row. null when the mapping has no cardCol
  // (or no mapping was passed at all, e.g. SimpleFIN) -- in which case cardMap stays null
  // too and resolveAttribution below never consults account_card_people, which is what
  // keeps this byte-identical to pre-v1.6.0 behaviour for every account that has no
  // cardholder column.
  const cardCol = input.mapping?.cardCol ?? null;
  const cardMap =
    cardCol !== null
      ? new Map(listAccountCardPeople(input.accountId).map((row) => [row.cardValue, { userId: row.userId, userName: row.userName }]))
      : null;

  /**
   * 2026-09-13. The attribution RULES, loaded once per commit beside cardMap and for the same
   * reason (MUST-3.3): never once per row. Empty for every household that has written none, in
   * which case matchRule walks a list of nothing and the chain below behaves exactly as it did
   * before this existed.
   */
  const attributionRules = listRules('attribution');

  // Tallies for the SHOULD-3.6 attribution-split summary, kept only for rows this call
  // actually INSERTS -- a duplicate row already has whatever attribution it got the first
  // time it was committed, so it has nothing new to report here.
  const matchedTally = new Map<string, number>();
  let fallbackCount = 0;
  /** 2026-09-13: rows a RULE decided, counted apart from both of the above -- otherwise the
   *  summary would file them under "no card match" and say they went to the account owner, which
   *  is the one thing that did not happen to them. */
  let ruleCount = 0;
  /** v1.59.0: inserted rows per card value nobody is linked to, for `unlinkedCardValues`. */
  const unlinkedTally = new Map<string, number>();

  /**
   * The card half of MUST-3.3's chain: no cardCol/no map -> nothing; index beyond this row's
   * cells, or the cell normalizes to empty -> nothing; normalized value not in the map -> the
   * value with no person; otherwise the value and the mapped person. `userName` is non-null only
   * on the last case, and `value` is non-null on the last two, so the caller can tell "linked to a
   * real person" from "a value nobody is linked to yet" from "no value at all".
   *
   * The ORDER this feeds into lives in src/lib/attribution.ts (ruling P17), not here: it is the
   * sentence the import, the rules page and the authoring dialog all have to agree on. Since
   * v1.59.0 a linked card comes first, so the tally below counts by the source that order
   * reports rather than by whether a card matched.
   */
  function cardPerson(cells: string[]): { value: string | null; userId: number | null; userName: string | null } {
    const none = { value: null, userId: null, userName: null };
    if (cardCol === null || cardMap === null) return none;
    const raw = cells[cardCol];
    if (raw === undefined) return none;
    const value = normalizeCardValue(raw);
    if (value.length === 0) return none;
    const match = cardMap.get(value);
    if (!match) return { value, userId: null, userName: null };
    return { value, userId: match.userId, userName: match.userName };
  }

  const existing = findExistingByHashes(
    input.accountId,
    input.rows.map((row) => row.dedupHash),
  );

  // v1.13.0 ruling R9 (item C2): extracted to findExistingByExternalIds (src/lib/import/dedup.ts)
  // so buildPreview can run the identical externalId lookup at preview time -- this used to be
  // inlined here only, so a preview of an OFX file had no way to ask the same question.
  const externalIds = input.rows.map((row) => row.externalId ?? null).filter((value): value is string => value !== null && value.length > 0);
  const existingByExternalId = findExistingByExternalIds(input.accountId, externalIds);

  // v1.61.0. The key and the road of a row, exactly as the insert below stores it: a provider id
  // ('' is no id) wins over the hash.
  const keyOf = (row: CommitRow): string => row.externalId || row.dedupHash;
  const originOf = (row: CommitRow): ImportOrigin => input.origin ?? (row.externalId ? 'ofx' : 'csv');

  // The rows with no exact match are classified once, before anything is written: a set-aside
  // record, a possible duplicate of a row from another road, or new. Grouped by road only for a
  // caller that passed no origin; one file is one road in practice, so this is one call.
  const classified = new Map<string, RowClassification>();
  const unmatchedByOrigin = new Map<ImportOrigin, ClassifyRow[]>();
  for (const row of input.rows) {
    const providerId = row.externalId || null;
    const matched = providerId ? existingByExternalId.has(providerId) : existing.has(row.dedupHash);
    if (matched) continue;
    const origin = originOf(row);
    const group = unmatchedByOrigin.get(origin) ?? [];
    group.push({ key: keyOf(row), rowIndex: row.rowIndex, date: row.date, amountCents: row.amountCents });
    unmatchedByOrigin.set(origin, group);
  }
  for (const [origin, rows] of unmatchedByOrigin) {
    for (const [key, verdict] of classifyNewRows({ accountId: input.accountId, origin, rows })) classified.set(key, verdict);
  }

  /** The attribution chain for one row, shared by the rows inserted and the rows set aside. */
  function attribute(row: CommitRow) {
    // Hoisted above the resolver because the attribution rule needs it too, and computing the
    // normalized text twice per row for two readers is the kind of thing that silently doubles
    // the cost of a 4,000-row import.
    const normalizedMerchant = normalizeMerchant(row.rawDescription);
    const matchedRule =
      attributionRules.length === 0 ? null : matchRule(normalizedMerchant, 'attribution', attributionRules, row.amountCents);
    const card = cardPerson(row.cells);
    const attribution = resolveAttribution({
      ruleUserId: matchedRule?.attributedUserId ?? null,
      ruleMatched: matchedRule !== null,
      cardUserId: card.userId,
      ownerUserId,
    });
    return { normalizedMerchant, card, attribution };
  }

  return db.transaction((tx) => {
    const importRow = tx
      .insert(imports)
      .values({
        accountId: input.accountId,
        profileId: input.profileId,
        filename: input.filename,
        importedBy: input.importedBy,
        rowsAdded: 0,
        rowsDuplicate: 0,
        rowsError: input.errors.length,
        createdAt: timestamp,
      })
      .returning({ id: imports.id })
      .get();

    const insertedTransactionIds: number[] = [];
    const duplicateTransactionIds: number[] = [];
    const linked = new Set<number>();

    const link = (transactionId: number) => {
      if (linked.has(transactionId)) return;
      linked.add(transactionId);
      tx.insert(transactionImports)
        .values({ transactionId, importId: importRow.id, createdAt: timestamp })
        .run();
    };

    let rowsSetAside = 0;
    const heldIds: number[] = [];
    /** Keys this call set aside, so a key met twice in one call is written once. */
    const setAsideKeys = new Set<string>();

    for (const row of input.rows) {
      // Same '' -> null coalescing as assertInsertable: an empty string must
      // never reach the external_id column, only a real provider id or NULL.
      const providerId = row.externalId || null;
      const existingId = providerId ? existingByExternalId.get(providerId) : existing.get(row.dedupHash);
      if (existingId !== undefined) {
        // Spec section 3: record the association for duplicates too — this is
        // what makes undo safe with overlapping date-range exports.
        duplicateTransactionIds.push(existingId);
        link(existingId);
        continue;
      }

      assertInsertable(row);

      // v1.61.0. After the exact-duplicate test, the cross-source verdict (classified above).
      const key = keyOf(row);
      const origin = originOf(row);
      if (setAsideKeys.has(key)) {
        rowsSetAside += 1;
        continue;
      }
      const verdict: RowClassification = classified.get(key) ?? { kind: 'new' };
      const decision = input.rowDecisions?.get(key);
      if (verdict.kind === 'set_aside') {
        if (verdict.state === 'dismissed' && decision === 'import') {
          // Left out before, and the person unticked it this time: it comes back.
          removeSetAside(verdict.id);
        } else {
          // Dismissed stays out; waiting is decided in Needs review, not here.
          rowsSetAside += 1;
          continue;
        }
      } else if (verdict.kind === 'possible_duplicate' && decision !== 'import') {
        // Attributed now, as an insert would be, and stored on the record so Keep both later writes
        // the same person. Not tallied: the summaries describe inserted rows.
        const { attribution } = attribute(row);
        const candidate = verdict.candidates[0];
        const state = decision === 'skip' ? 'dismissed' : 'waiting';
        const recordId = recordSetAside({
          accountId: input.accountId,
          importId: importRow.id,
          state,
          reason: 'possible_duplicate',
          origin,
          date: row.date,
          amountCents: row.amountCents,
          rawDescription: row.rawDescription,
          attributedUserId: attribution.userId,
          dedupHash: providerId ? null : row.dedupHash,
          externalId: providerId,
          hashVersion: row.hashVersion,
          candidateTxnId: candidate.id,
          decidedBy: input.importedBy,
          at,
        });
        setAsideKeys.add(key);
        if (state === 'dismissed') {
          rowsSetAside += 1;
          // D5: an imported copy is linked as an exact duplicate would be, so undoing either import
          // keeps it. A hand-typed copy is never linked, so no undo can delete it.
          if (candidate.origin !== 'manual') link(candidate.id);
        } else {
          heldIds.push(recordId);
        }
        continue;
      }

      const { normalizedMerchant, card, attribution } = attribute(row);
      if (attribution.source === 'card' && card.userName !== null) {
        matchedTally.set(card.userName, (matchedTally.get(card.userName) ?? 0) + 1);
      } else if (attribution.source === 'rule') {
        ruleCount += 1;
      } else if (cardCol !== null) {
        fallbackCount += 1;
      }
      // Counted whoever the row went to: a rule or the owner may have decided it, and the value
      // is still unlinked for the next import.
      if (card.value !== null && card.userId === null) {
        unlinkedTally.set(card.value, (unlinkedTally.get(card.value) ?? 0) + 1);
      }

      const inserted = tx
        .insert(transactions)
        .values({
          accountId: input.accountId,
          importId: importRow.id,
          attributedUserId: attribution.userId,
          date: row.date,
          rawDescription: row.rawDescription,
          normalizedMerchant,
          amountCents: row.amountCents,
          categoryId: null,
          categorizationSource: 'none',
          confidence: null,
          isTransfer: false,
          notes: null,
          // Provider-id rows dedup on external_id; the CSV hash stays NULL on them.
          dedupHash: providerId ? null : row.dedupHash,
          externalId: providerId,
          hashVersion: row.hashVersion,
          origin,
          createdBy: input.importedBy,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .returning({ id: transactions.id })
        .get();

      insertedTransactionIds.push(inserted.id);
      if (providerId) existingByExternalId.set(providerId, inserted.id);
      else existing.set(row.dedupHash, inserted.id);
      link(inserted.id);
    }

    // v1.8.0 (spec 2026-08-23, Task 3): one 'csv' balance snapshot per statement date, read
    // straight off the bank's own running-balance column (rulings R4/R5 live entirely inside
    // closingBalancesByDate). Runs over input.rows -- EVERY row this call was handed, not just
    // insertedTransactionIds -- so a duplicate-only re-import of an overlapping statement still
    // re-asserts that statement's balances: the bank's stated balance for a day is true whether
    // or not this call is the first time that day's transactions were seen, and
    // recordBalanceSnapshot's upsert on (accountId, date) makes a repeat write harmless. Called
    // from inside this same db.transaction the way reverseLoanLinksForTransactions is in
    // undoImport below -- getDb() inside recordBalanceSnapshot resolves to the same underlying
    // connection, so this is still atomic with the transaction rows above it.
    for (const [date, balanceCents] of closingBalancesByDate(input.rows, input.dateOrder ?? 'oldest_first')) {
      recordBalanceSnapshot({ accountId: input.accountId, date, balanceCents, source: 'csv' });
    }

    tx.update(imports)
      .set({ rowsAdded: insertedTransactionIds.length, rowsDuplicate: duplicateTransactionIds.length })
      .where(eq(imports.id, importRow.id))
      .run();

    // SHOULD-3.6. Biggest matched bucket first (ties broken by name), the owner-fallback
    // bucket always last regardless of its size -- matching the spec's own example order --
    // and omitted altogether when nothing fell back. null (not "0 rows...") whenever there
    // is genuinely nothing new to report: no cardCol, or an all-duplicate commit.
    let attributionSummary: string | null = null;
    // 2026-09-13: reported whenever a RULE decided something too, not only when a card column
    // exists -- a household with attribution rules and no cardholder column has a real split to
    // read, and staying silent about it would be the summary's old blind spot moved one column
    // over.
    if ((cardCol !== null || ruleCount > 0) && insertedTransactionIds.length > 0) {
      const parts: string[] = [...matchedTally.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([name, count]) => `${count} ${count === 1 ? 'row' : 'rows'} to ${name}`);
      if (ruleCount > 0) {
        parts.push(`${ruleCount} ${ruleCount === 1 ? 'row' : 'rows'} by rule`);
      }
      if (fallbackCount > 0) {
        const label = ownerUserId !== null ? 'the account owner' : 'unattributed';
        parts.push(`${fallbackCount} ${fallbackCount === 1 ? 'row' : 'rows'} to ${label} (no card match)`);
      }
      attributionSummary = parts.length > 0 ? parts.join(', ') : null;
    }

    const unlinkedCardValues = [...unlinkedTally.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([value, rowCount]) => ({ value, rowCount }));

    return {
      importId: importRow.id,
      rowsAdded: insertedTransactionIds.length,
      rowsDuplicate: duplicateTransactionIds.length,
      rowsError: input.errors.length,
      insertedTransactionIds,
      duplicateTransactionIds,
      attributionSummary,
      unlinkedCardValues,
      unlinkedCardSummary: unlinkedCardSentence(unlinkedCardValues),
      rowsSetAside,
      rowsHeld: heldIds.length,
      heldIds,
    };
  });
}

export interface ImportHistoryRow {
  id: number;
  accountId: number;
  accountName: string;
  profileId: number | null;
  filename: string;
  importedBy: number;
  importedByName: string;
  rowsAdded: number;
  rowsDuplicate: number;
  rowsError: number;
  createdAt: string;
}

export interface ImportHistoryOptions {
  limit?: number;
  /** Keyset cursor: only imports with an id below this, so a page never repeats or skips a row. */
  beforeId?: number;
}

export function listImportHistory(options: ImportHistoryOptions = {}): ImportHistoryRow[] {
  const { limit = 50, beforeId } = options;
  return getDb()
    .select({
      id: imports.id,
      accountId: imports.accountId,
      accountName: accounts.name,
      profileId: imports.profileId,
      filename: imports.filename,
      importedBy: imports.importedBy,
      importedByName: users.name,
      rowsAdded: imports.rowsAdded,
      rowsDuplicate: imports.rowsDuplicate,
      rowsError: imports.rowsError,
      createdAt: imports.createdAt,
    })
    .from(imports)
    .innerJoin(accounts, eq(accounts.id, imports.accountId))
    .innerJoin(users, eq(users.id, imports.importedBy))
    .where(beforeId === undefined ? undefined : lt(imports.id, beforeId))
    .orderBy(desc(imports.id))
    .limit(limit)
    .all();
}

/**
 * One page of history, newest first, and whether older imports remain. Reads one row past the page
 * to answer `hasMore` exactly, so a history that ends on a page boundary shows no dead button.
 */
export function importHistoryPage(options: ImportHistoryOptions = {}): { rows: ImportHistoryRow[]; hasMore: boolean } {
  const limit = options.limit ?? 25;
  const rows = listImportHistory({ ...options, limit: limit + 1 });
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit };
}

/** transaction ids associated with this import, split by whether this is their SOLE association. */
function partitionByAssociation(importId: number): { sole: number[]; shared: number[] } {
  const db = getDb();

  // Total associations per transaction, across ALL imports (not just this one),
  // computed as its own grouped subquery and joined back in — a correlated
  // subquery embedded via sql`` here would have its column reference resolve
  // to the subquery's own alias instead of the outer row, silently counting
  // every row in the table for every transaction.
  const counts = db
    .select({
      transactionId: transactionImports.transactionId,
      associations: sql<number>`count(*)`.as('associations'),
    })
    .from(transactionImports)
    .groupBy(transactionImports.transactionId)
    .as('counts');

  const rows = db
    .select({
      transactionId: transactionImports.transactionId,
      associations: counts.associations,
    })
    .from(transactionImports)
    .innerJoin(counts, eq(counts.transactionId, transactionImports.transactionId))
    .where(eq(transactionImports.importId, importId))
    .all();

  const sole: number[] = [];
  const shared: number[] = [];
  for (const row of rows) {
    if (row.associations <= 1) sole.push(row.transactionId);
    else shared.push(row.transactionId);
  }
  return { sole, shared };
}

/**
 * Route-layer guard: an undo of an unknown importId must 404, not silently no-op. v1.13.0 ruling
 * R3: also carries `importedBy` and `filename`, so the route can decide who may undo it (owner or
 * admin) and write an audit detail, without a second query.
 */
export function getImport(importId: number): { id: number; importedBy: number; filename: string } | null {
  return (
    getDb()
      .select({ id: imports.id, importedBy: imports.importedBy, filename: imports.filename })
      .from(imports)
      .where(eq(imports.id, importId))
      .get() ?? null
  );
}

/** v1.26.0 Lane 2 item 4. One import the household has not yet looked at. See unreviewedRuleImports. */
export interface UnreviewedImportRow {
  importId: number;
  accountId: number;
  accountName: string;
  filename: string;
  createdAt: string;
  /**
   * How many of THIS import's rows are still carrying `categorization_source = 'rule'`. Never 0 --
   * an import with none is not in the list at all (the join below is an inner join).
   */
  ruleRowCount: number;
}

/**
 * v1.26.0 Lane 2 item 4. "Which imports have rule assignments nobody has looked at, and how many" --
 * the read behind "you have 2 imports you never checked", so the app can say that instead of relying
 * on the household remembering to look.
 *
 * An import qualifies when BOTH are true:
 *   - `imports.rules_reviewed_at` is NULL. Nothing else is tested -- see the long argument in
 *     drizzle/0019_import_audit.sql for why comparing transactions.updated_at against this stamp
 *     would un-dismiss an import because somebody typed a note.
 *   - at least one row it INSERTED still carries `categorization_source = 'rule'`. `import_id`, not
 *     transaction_imports, for the reasons TransactionFilter.importId (src/lib/transactions.ts)
 *     sets out -- and identical to what `listTransactions({ source: 'rule', importId })` will show,
 *     which is the whole point: the banner's count and the audit view's list are the same question
 *     asked of the same two columns, so they cannot disagree. Served by transactions_import_idx.
 *
 * "Still carrying" is what makes the count self-clearing. A rule-assigned row a person has since
 * confirmed or corrected is stamped 'manual' by confirmCategory (src/lib/categorize/engine.ts), so
 * it leaves this count on its own; an import whose every rule row has been dealt with individually
 * disappears from this list without anybody pressing dismiss. And an import whose rows were all
 * deleted by an undo cannot appear, because the undo deleted the imports row too.
 *
 * Newest first, by id -- the same order listImportHistory uses, and the useful one: the import a
 * person is most likely to still care about is the one they just did. No limit: this list is bounded
 * by imports the household has genuinely never checked, and capping it would let the banner
 * under-report the very backlog it exists to report.
 *
 * Not viewer-scoped, deliberately, and to be called only from an admin/household surface. An import
 * is an account-level event performed by one person on a whole statement, not a per-person one --
 * imports.imported_by records who ran it, and listImportHistory, getImport and undoImport (this
 * file) are all likewise unscoped, with the decision about who may act left to the route
 * (v1.13.0 ruling R3, src/app/api/import/undo/route.ts).
 */
export function unreviewedRuleImports(): UnreviewedImportRow[] {
  return getDb()
    .select({
      importId: imports.id,
      accountId: imports.accountId,
      accountName: accounts.name,
      filename: imports.filename,
      createdAt: imports.createdAt,
      ruleRowCount: sql<number>`count(${transactions.id})`,
    })
    .from(imports)
    .innerJoin(accounts, eq(accounts.id, imports.accountId))
    // INNER join, and the source test lives in the join condition rather than the WHERE: both
    // together are what makes "has at least one unreviewed rule row" the membership test. Moving
    // `categorization_source = 'rule'` into the WHERE would read the same but is not the same --
    // it would still work here only because the join is inner, and would silently start listing
    // every unreviewed import with a count of 0 the moment anyone made it a left join.
    .innerJoin(transactions, and(eq(transactions.importId, imports.id), eq(transactions.categorizationSource, 'rule')))
    .where(isNull(imports.rulesReviewedAt))
    .groupBy(imports.id)
    .orderBy(desc(imports.id))
    .all();
}

/**
 * v1.26.0 Lane 2 item 4. Dismiss (or un-dismiss) one import's rule-assignment audit.
 *
 * Returns false for an unknown importId -- the same "no such row" answer getTransaction gives
 * (src/lib/transactions.ts), so a route can 404 a stale id instead of reporting a success that
 * wrote nothing.
 *
 * `reviewed: false` clears the marker and is the RECOVERY path, not a curiosity: dismissing a batch
 * is one click on a banner, and without a way back an accidental click would hide an import's rule
 * assignments permanently with no filter anywhere that could surface them as unchecked again. Same
 * argument TransactionFilter.transferView's `'only'` state already makes for a mis-flagged transfer.
 * Note it clears the marker outright rather than restoring some earlier value -- there is no history
 * here and inventing one would be a second, unasked-for feature.
 *
 * Re-marking an already-reviewed import overwrites the stamp with the newer time: this column means
 * "when somebody last looked", and for the only read that consults it (unreviewedRuleImports above,
 * which tests IS NULL) the two readings are indistinguishable anyway.
 *
 * `at` follows the codebase's optional-Date idiom so a test can pin the stamp; nowIso (src/lib/clock.ts)
 * is the only clock this file reads.
 */
export function markImportRulesReviewed(input: { importId: number; reviewed?: boolean; at?: Date }): boolean {
  const result = getDb()
    .update(imports)
    .set({ rulesReviewedAt: input.reviewed === false ? null : nowIso(input.at) })
    .where(eq(imports.id, input.importId))
    .run();
  return Number(result.changes ?? 0) > 0;
}

/** What an undo removes or changes beyond the transactions themselves. Each is a count over the rows to be deleted. */
export interface UndoSideEffects {
  /** Rows carrying split parts, which go with the row. */
  splitRows: number;
  /** Rows with a note. */
  notedRows: number;
  /** Rows whose category was set by hand. */
  manualCategories: number;
  /** Rows renamed by hand or by a rename rule. */
  renamedRows: number;
  /** Items whose purchase link clears. */
  itemLinks: number;
  /** Loan payments reversed. */
  loanPayments: number;
  /** Bill installments set back to unpaid. */
  installments: number;
  /** Balance figures removed (the same predicate deleteCsvSnapshotsForAccountDates deletes by). */
  snapshots: number;
  /**
   * v1.61.0. Possible duplicates this import left waiting in Needs review. They never counted, and
   * the undo removes them with the import. Rows a person left out stay left out.
   */
  heldRows: number;
}

export interface UndoPreview {
  importId: number;
  willDelete: number;
  willKeep: number;
  alsoRemoved: UndoSideEffects;
}

// Ids go into IN (...) lists; chunked so a very large import stays under SQLite's variable limit.
const UNDO_COUNT_CHUNK = 500;

function countOverIds(ids: number[], countChunk: (chunk: number[]) => number): number {
  let total = 0;
  for (let i = 0; i < ids.length; i += UNDO_COUNT_CHUNK) total += countChunk(ids.slice(i, i + UNDO_COUNT_CHUNK));
  return total;
}

function undoSideEffects(importId: number, sole: number[]): UndoSideEffects {
  const none: UndoSideEffects = {
    splitRows: 0,
    notedRows: 0,
    manualCategories: 0,
    renamedRows: 0,
    itemLinks: 0,
    loanPayments: 0,
    installments: 0,
    snapshots: 0,
    heldRows: countWaitingForImport(importId),
  };
  if (sole.length === 0) return none;
  const db = getDb();
  const countTxns = (extra: ReturnType<typeof sql>) =>
    countOverIds(
      sole,
      (chunk) =>
        db
          .select({ n: sql<number>`count(*)` })
          .from(transactions)
          .where(and(inArray(transactions.id, chunk), extra))
          .get()?.n ?? 0,
    );

  const splitRows = countOverIds(
    sole,
    (chunk) =>
      db
        .select({ n: sql<number>`count(distinct ${transactionSplits.txnId})` })
        .from(transactionSplits)
        .where(inArray(transactionSplits.txnId, chunk))
        .get()?.n ?? 0,
  );
  const itemLinks = countOverIds(
    sole,
    (chunk) =>
      db
        .select({ n: sql<number>`count(*)` })
        .from(warrantyItems)
        .where(inArray(warrantyItems.transactionId, chunk))
        .get()?.n ?? 0,
  );
  const loanPaymentCount = countOverIds(
    sole,
    (chunk) =>
      db
        .select({ n: sql<number>`count(*)` })
        .from(loanPayments)
        .where(inArray(loanPayments.txnId, chunk))
        .get()?.n ?? 0,
  );
  const installments = countOverIds(
    sole,
    (chunk) =>
      db
        .select({ n: sql<number>`count(*)` })
        .from(billInstallments)
        .where(inArray(billInstallments.paidTxnId, chunk))
        .get()?.n ?? 0,
  );

  // Snapshots: the dates of the rows being deleted, on the import's account, source 'csv' -- the
  // exact predicate undoImport hands deleteCsvSnapshotsForAccountDates.
  let snapshots = 0;
  const importRow = db.select({ accountId: imports.accountId }).from(imports).where(eq(imports.id, importId)).get();
  if (importRow !== undefined) {
    const dates = new Set<string>();
    for (let i = 0; i < sole.length; i += UNDO_COUNT_CHUNK) {
      for (const row of db
        .select({ date: transactions.date })
        .from(transactions)
        .where(inArray(transactions.id, sole.slice(i, i + UNDO_COUNT_CHUNK)))
        .all()) {
        dates.add(row.date);
      }
    }
    const dateList = [...dates];
    for (let i = 0; i < dateList.length; i += UNDO_COUNT_CHUNK) {
      snapshots +=
        db
          .select({ n: sql<number>`count(*)` })
          .from(accountBalanceSnapshots)
          .where(
            and(
              eq(accountBalanceSnapshots.accountId, importRow.accountId),
              eq(accountBalanceSnapshots.source, 'csv'),
              inArray(accountBalanceSnapshots.date, dateList.slice(i, i + UNDO_COUNT_CHUNK)),
            ),
          )
          .get()?.n ?? 0;
    }
  }

  return {
    splitRows,
    notedRows: countTxns(sql`coalesce(trim(${transactions.notes}), '') <> ''`),
    manualCategories: countTxns(sql`${transactions.categorizationSource} = 'manual'`),
    renamedRows: countTxns(sql`${transactions.displaySource} in ('manual', 'rename')`),
    itemLinks,
    loanPayments: loanPaymentCount,
    installments,
    snapshots,
    heldRows: none.heldRows,
  };
}

export function previewUndoImport(importId: number): UndoPreview {
  const { sole, shared } = partitionByAssociation(importId);
  return { importId, willDelete: sole.length, willKeep: shared.length, alsoRemoved: undoSideEffects(importId, sole) };
}

export interface UndoResult {
  deleted: number;
  kept: number;
  loanLinksReversed: number;
  /**
   * v1.12.1 (item AE / MON-5): how many source='csv' balance snapshots this undo removed. Reported
   * rather than silent for the same reason loanLinksReversed is -- an undo that quietly reaches
   * into a second table should say so.
   */
  snapshotsDeleted: number;
}

export function undoImport(importId: number): UndoResult {
  const db = getDb();
  const { tokenize, untrain } = getImportHooks();
  const { sole, shared } = partitionByAssociation(importId);
  // A8: posted after the commit below, never inside it -- see catchUpLoans' own note.
  const touchedLoans: number[] = [];

  const result = db.transaction((tx) => {
    let loanRowsReversed = 0;
    let snapshotsDeleted = 0;
    // v1.61.0. This import's waiting rows go with it (previewUndoImport's heldRows counts exactly
    // these, before anything below can move a row to waiting). Its dismissed rows stay; the import
    // delete nulls their import_id.
    deleteWaitingForImport(importId);
    if (sole.length > 0) {
      // D5, before the delete while candidate_txn_id still points: a row left out as a copy of one
      // of these goes back to waiting, so leaving out a copy never ends with neither counted.
      reopenSetAsideFor(sole);

      // Reverse Bayes training for rows that had reached the confirmed state.
      const confirmed = tx
        .select({
          normalizedMerchant: transactions.normalizedMerchant,
          amountCents: transactions.amountCents,
          categoryId: transactions.categoryId,
        })
        .from(transactions)
        .where(
          and(
            inArray(transactions.id, sole),
            eq(transactions.categorizationSource, 'manual'),
            isNotNull(transactions.categoryId),
          ),
        )
        .all();
      const ctx = buildContext();
      for (const row of confirmed) {
        // A store that asks trained nothing, so there is nothing of its own to take back.
        if (row.categoryId === null || purchaseAsks(row.normalizedMerchant, row.amountCents, ctx)) continue;
        untrain(tokenize(row.normalizedMerchant), row.categoryId);
      }

      // MUST-13.14: BEFORE the delete. The ON DELETE CASCADE on loan_payments.txn_id would
      // remove the rows anyway -- but a cascade cannot restore a balance, so the explicit
      // reversal must run first.
      const reversal = reverseLoanLinksForTransactions(sole);
      loanRowsReversed = reversal.reversed;
      touchedLoans.push(...reversal.itemIds);
      // Ruling B14, same argument one line up and the same position: ON DELETE SET NULL drops
      // the link but cannot restore paid_at, so an installment would be left marked paid by a
      // transaction that no longer exists.
      reverseInstallmentLinksForTransactions(sole);

      // v1.12.1 (item AE / MON-5, ruling P8). Third in the same list and for the third time the
      // same argument: there is no cascade from transactions to account_balance_snapshots at all,
      // so an undo used to leave the account anchored on whatever balance the statement asserted
      // -- and for an import into the wrong account, that is a foreign bank's figure, authoritative
      // for ever (balancesAsOf reads the newest snapshot at or before a date). The dates come from
      // the rows being deleted, and the account from the import row itself.
      const importRow = tx
        .select({ accountId: imports.accountId })
        .from(imports)
        .where(eq(imports.id, importId))
        .get();
      if (importRow !== undefined) {
        const dates = [
          ...new Set(
            tx
              .select({ date: transactions.date })
              .from(transactions)
              .where(inArray(transactions.id, sole))
              .all()
              .map((row) => row.date),
          ),
        ];
        snapshotsDeleted = deleteCsvSnapshotsForAccountDates(importRow.accountId, dates);
      }

      // transaction_imports rows cascade away with the transaction.
      tx.delete(transactions).where(inArray(transactions.id, sole)).run();
    }

    // Deleting the imports row is enough to clean up everything else:
    // transaction_imports rows for this import cascade away (onDelete: 'cascade'),
    // and any surviving transaction whose denormalized import_id pointed at this
    // import gets it set to NULL (onDelete: 'set null') — and ONLY when that row's
    // import_id actually was this import, not whichever import happened to share it.
    tx.delete(imports).where(eq(imports.id, importId)).run();
    return { deleted: sole.length, kept: shared.length, loanLinksReversed: loanRowsReversed, snapshotsDeleted };
  });

  catchUpLoans(touchedLoans);
  return result;
}
