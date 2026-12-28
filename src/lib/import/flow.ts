import { PLACES } from '@/lib/places';
import { acceptsTransactions, getAccount } from '@/lib/accounts';
import { reconcileAccount, type Discrepancy } from '@/lib/balance-reconcile';
import { REVIEW_WHERE, runEngine, type EngineResult } from '@/lib/categorize/engine';
import { applyPaymentMatchers } from '@/lib/loans';
import { isSimplefinManaged } from '@/lib/simplefin/connection';
import { z } from '@/lib/zod';
import { commitImport, type RowDecision } from './commit';
import { computeRowHashes } from './dedup';
import type { ImportMapping } from './mapping';
import { looksLikeOfx, parseOfx } from './ofx';
import { closingBalancesByDate, MAX_ROWS, parseCsv } from './parse';
import { forkProfileIfBuiltin, saveBankFormat, setAccountProfile } from './presets';
import { deleteStagedFile, readStagedFile } from './staging';
import { getDb } from '@/db/client';
import { transactions } from '@/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';

/**
 * v1.61.0. What the preview's Leave out boxes post: one entry per listed row, by the key the
 * preview gave it. A file holds at most MAX_ROWS rows, so no honest list is longer; a key is a
 * sha256 hash or a bank's id, never longer than 255. The commit and batch routes share it.
 */
export const rowDecisionsSchema = z
  .array(z.object({ key: z.string().min(1).max(255), action: z.enum(['skip', 'import']) }))
  .max(MAX_ROWS);

export type RowDecisionInput = { key: string; action: RowDecision };

export interface CommitFlowResult {
  importId: number;
  /** NULL for an OFX/QFX import: the format names its own fields, so no profile was used. */
  profileId: number | null;
  rowsAdded: number;
  rowsDuplicate: number;
  rowsError: number;
  /**
   * v1.61.0, passed straight through from CommitResult. Rows left out as already here (a Leave
   * out tick, or a key someone left out or deleted before), and possible duplicates nobody
   * decided on, now waiting in Needs review and counted in no figure.
   */
  rowsSetAside: number;
  rowsHeld: number;
  needsReview: number;
  /**
   * v1.26.0 Lane 2 item 4. How many of the rows this import ADDED came out of the engine carrying
   * `categorization_source = 'rule'` -- the number the objection raised is about (rules applied
   * automatically with no way to see what happened on the import). Distinct from
   * EngineResult.categorized, which counts rule and Bayes assignments together, and from
   * `needsReview` above, which by construction EXCLUDES every one of these rows: REVIEW_WHERE
   * (src/lib/categorize/engine.ts) treats a rule assignment as settled, which is exactly why it
   * needs reporting somewhere else.
   *
   * Reported at the moment of import so the result screen can offer the audit view straight away,
   * rather than making the UI go and ask unreviewedRuleImports (src/lib/import/commit.ts) for a
   * number this call already has in hand. 0 is the common and unremarkable answer.
   */
  rulesApplied: number;
  /** SHOULD-3.6, passed straight through from CommitResult — see its doc comment. */
  attributionSummary: string | null;
  /** v1.59.0, passed straight through from CommitResult — see its doc comment. */
  unlinkedCardValues: { value: string; rowCount: number }[];
  unlinkedCardSummary: string | null;
  engine: EngineResult;
  /** true when runEngine threw after the rows were already committed (review-review finding 2). */
  engineFailed: boolean;
  loanLinksCreated: number;
  /** F5 fix-round: true when applyPaymentMatchers's own internal catch (MUST-13.5) fired. */
  loanMatchFailed: boolean;
  /**
   * F-03 (v1.31.0). "Did I miss a statement?" -- reconcileAccount's (src/lib/balance-reconcile.ts)
   * verdict on the NEWEST statement date THIS import itself supplied a closing balance for, never
   * a stale discrepancy left over from months ago surfacing on an unrelated import. See this
   * field's assignment below for the full reasoning; null covers three different truths on
   * purpose and the summary must stay SILENT for every one of them, never "checked" or "balance
   * agreed" -- (1) this account's mapping has no balance column (or the file was OFX, which has
   * none at all), so there was never a date to check; (2) there was one, and it agrees; (3) there
   * is only one csv snapshot on file so far, nothing yet to compare it against. A false
   * reassurance is worse than silence here -- v1.30.0 shipped a fix for exactly that class of
   * defect (a notification claiming a household came in "$0.00 over" when the true figure was
   * $113.40).
   */
  discrepancy: Discrepancy | null;
}

export function commitStagedImport(input: {
  stagingId: string;
  filename: string;
  accountId: number;
  /** An OFX/QFX file takes none and is recorded with a NULL profile. A CSV needs one, or `newFormatFor`. */
  profileId: number | null;
  mapping: ImportMapping | null;
  /** The bank to save `mapping` under, for a CSV whose columns no profile holds yet. */
  newFormatFor?: string;
  userId: number;
  /**
   * v1.61.0. The preview's Leave out choices. A possible duplicate with no entry is held in Needs
   * review rather than inserted: that is the batch import, which posts none (owner decision 1),
   * and any client that skipped the preview.
   */
  rowDecisions?: RowDecisionInput[];
}): CommitFlowResult {
  const account = getAccount(input.accountId);
  if (!account) throw new Error(`No account ${input.accountId}`);

  // v1.13.0 ruling R10 (item I6): an asset account holds a typed balance and takes no
  // transactions or imports at all -- the account picker already filters these out on every
  // page that leads here, and the manual-entry write path (transactions/actions.ts) has this
  // same second gate. commitStagedImport had no equivalent: an asset account's id posted
  // directly to the commit route reached this far unchecked.
  if (!acceptsTransactions(account.type)) throw new Error('That account only holds a balance you type in.');

  // Spec section 3: an account is CSV-managed or SimpleFIN-managed, never both.
  if (isSimplefinManaged(input.accountId)) {
    throw new Error(
      `"${account.name}" is synced from SimpleFIN. Importing a CSV into it would create duplicates, because the two sources dedup differently. Unlink it under Settings → ${PLACES.advanced.label} → Bank sync first.`,
    );
  }

  const buf = readStagedFile(input.stagingId, input.userId);

  // Parse (and thereby validate: byte-size cap, row-count cap, per-row
  // errors) BEFORE touching the account's profile pointer. A 413/row-cap
  // failure here must throw before any fork is created or the account is
  // repointed — otherwise the account would end up pointed at a profile
  // that was never actually used to import anything (review finding 3).
  //
  // v1.13.0 ruling R9: an OFX/QFX file skips the CSV mapping entirely -- there is nothing to
  // map, because the format names its own fields. Everything downstream is identical:
  // computeRowHashes still runs (commitImport ignores the hash for a row carrying an
  // externalId, commit.ts:196-198), commitImport is the same call, and undoImport partitions
  // by transaction_imports and has never looked at how a row was deduped.
  const ofx = looksLikeOfx(input.filename, buf) ? parseOfx(buf) : null;
  // A missing profile is only acceptable when the staged bytes themselves read as OFX, or when the
  // columns are to be saved as a new one; any other CSV posted without one is refused here, so the
  // route's relaxed check cannot let one through.
  if (!ofx && (input.mapping === null || (input.profileId === null && input.newFormatFor === undefined))) {
    throw new Error('Choose a bank file format for this file.');
  }
  const parsed = ofx ?? parseCsv(buf, input.mapping as ImportMapping);
  const hashed = computeRowHashes(input.accountId, parsed.rows);

  // The fork/repoint pair is skipped for an OFX file -- an OFX import has no mapping to fork,
  // so pointing the account at a profile it did not use would be a lie, and the import row
  // records NULL rather than a profile the file never touched.
  const columns = { accountName: account.name, mapping: input.mapping as ImportMapping };
  const profileId = ofx
    ? null
    : input.profileId === null
      ? saveBankFormat({ bank: input.newFormatFor as string, ...columns })
      : forkProfileIfBuiltin({ profileId: input.profileId, accountId: input.accountId, ...columns });
  if (!ofx && profileId !== null) setAccountProfile(input.accountId, profileId);

  const committed = commitImport({
    accountId: input.accountId,
    profileId,
    filename: input.filename,
    importedBy: input.userId,
    rows: hashed,
    errors: parsed.errors,
    // MUST-3.3: this is what actually turns per-card attribution on for the real import
    // path (the wizard and the main import screen both call commitStagedImport, never
    // commitImport directly) — without passing it through, mapping.cardCol would parse,
    // save and round-trip correctly everywhere but never be consulted at commit time.
    // An OFX file has no mapping at all, so null here (never input.mapping) -- ruling R9.
    mapping: ofx ? null : input.mapping,
    // v1.8.0 Task 3: the real file's detected direction, so closingBalancesByDate picks the
    // correct physical row of a same-date group. Only this real CSV path (and SimpleFIN,
    // which has no file to detect direction from and omits this) ever has one to pass.
    dateOrder: parsed.dateOrder,
    // v1.61.0. The road, said outright (buildPreview tells classifyNewRows the same), and the
    // preview's choices by key. Absent choices hold a possible duplicate rather than insert it.
    origin: ofx ? 'ofx' : 'csv',
    rowDecisions:
      input.rowDecisions === undefined
        ? undefined
        : new Map(input.rowDecisions.map((decision) => [decision.key, decision.action] as const)),
  });

  // F-03 (v1.31.0). closingBalancesByDate (src/lib/import/parse.ts) recomputed here over the
  // SAME parsed.rows/dateOrder commitImport was just handed above -- not a second parse, just a
  // second read of the map commitImport already used to decide what to write to
  // account_balance_snapshots. It is empty whenever this account cannot reconcile at all: every
  // OFX row is stamped balanceCents: null unconditionally (ofx.ts's own doc comment -- OFX has
  // no per-row running balance), and every CSV row is null whenever mapping.balanceCol is null.
  // That is deliberate and is the WHOLE gate -- there is no separate "does this mapping have a
  // balance column" check anywhere in this function, because an empty map already produces
  // exactly the silence ruling requires, with no second place for that rule to drift from this
  // one's.
  //
  // commitImport already wrote this date's 'csv' snapshot (commit.ts, inside the same db
  // transaction the rows landed in) before returning, so reconcileAccount below is guaranteed to
  // see it. Only the NEWEST date this import itself supplied is considered -- never any older
  // discrepancy already sitting in this account's history, which reconcileAccount would also
  // return but which has nothing to do with the statement this import just claimed to cover.
  let discrepancy: Discrepancy | null = null;
  const closingBalances = closingBalancesByDate(parsed.rows, parsed.dateOrder);
  if (closingBalances.size > 0) {
    const newestDate = [...closingBalances.keys()].sort().at(-1) as string;
    discrepancy = reconcileAccount({ accountId: input.accountId }).find((d) => d.toDate === newestDate) ?? null;
  }

  // Spec section 5 step 5: transfer detection + categorizer run after the insert.
  // The rows are already committed at this point, so a failure here must
  // never surface as an import failure to the user (review finding 2) —
  // the rows just stay categoryless, which the review queue already
  // recognises without any extra bookkeeping.
  let engine: EngineResult;
  let engineFailed = false;
  try {
    engine = runEngine(committed.insertedTransactionIds);
  } catch {
    engineFailed = true;
    engine = { processed: 0, categorized: 0, transfers: 0, skipped: 0, changed: 0 };
  } finally {
    // The staged file has done its job the moment commitImport succeeds —
    // clean it up regardless of what happens to categorization.
    deleteStagedFile(input.stagingId, input.userId);
  }

  // v1.26.0 Lane 2 item 4. A small count over the same id list as the needs-review count below,
  // kept separate: this question ("which rows did a RULE claim") is the complement of it, so a row a
  // rule filed for a store nobody has seen before (new_store) is left for the count below.
  //
  // NOTHING IS WRITTEN TO imports.rules_reviewed_at HERE, on purpose. A fresh import must be
  // UNREVIEWED, and the column is nullable with no default precisely so that is the state a new
  // imports row already has -- so there is nothing for this function to remember to do, and nothing
  // for the other paths that create imports rows (SimpleFIN sync, a restore) to forget. Writing a
  // timestamp here would mark every import as already checked at the instant it arrived, which is
  // the exact opposite of the feature. See drizzle/0019_import_audit.sql's own header.
  let rulesApplied = 0;
  if (committed.insertedTransactionIds.length > 0) {
    const row = getDb()
      .select({ c: sql<number>`count(*)` })
      .from(transactions)
      .where(
        and(
          inArray(transactions.id, committed.insertedTransactionIds),
          eq(transactions.categorizationSource, 'rule'),
          eq(transactions.newStore, false),
        ),
      )
      .get();
    rulesApplied = row?.c ?? 0;
  }

  // MUST-13.7: a post-commit side effect outside the commit transaction, exactly as
  // runEngine already is. applyPaymentMatchers is internally guarded (MUST-13.5) and returns 0
  // on failure rather than throwing an import away; the loanMatchReport out-param is how
  // this caller learns that happened (F5 fix-round) without applyPaymentMatchers's own return
  // type changing for every other call site.
  const loanMatchReport = { failed: false };
  const loanLinksCreated = applyPaymentMatchers(committed.insertedTransactionIds, undefined, loanMatchReport);

  // Counted AFTER the matcher, with the review queue's own definition (REVIEW_WHERE), so the summary
  // agrees with the queue: a row the matcher just linked to a loan is not in the queue, split and
  // transfer rows are not either.
  let needsReview = 0;
  if (committed.insertedTransactionIds.length > 0) {
    const row = getDb()
      .select({ c: sql<number>`count(*)` })
      .from(transactions)
      .where(and(inArray(transactions.id, committed.insertedTransactionIds), REVIEW_WHERE))
      .get();
    needsReview = row?.c ?? 0;
  }

  return {
    importId: committed.importId,
    profileId,
    rowsAdded: committed.rowsAdded,
    rowsDuplicate: committed.rowsDuplicate,
    rowsError: committed.rowsError,
    rowsSetAside: committed.rowsSetAside,
    rowsHeld: committed.rowsHeld,
    needsReview,
    rulesApplied,
    attributionSummary: committed.attributionSummary,
    unlinkedCardValues: committed.unlinkedCardValues,
    unlinkedCardSummary: committed.unlinkedCardSummary,
    engine,
    engineFailed,
    loanLinksCreated,
    loanMatchFailed: loanMatchReport.failed,
    discrepancy,
  };
}
