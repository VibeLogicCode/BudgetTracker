import { z } from '@/lib/zod';
import { CsrfError, assertSameOrigin } from '@/lib/auth/csrf';
import { userFromRequest } from '@/lib/auth/session';
import { isSelfScoped } from '@/lib/auth/viewer';
import { acceptsTransactions, getAccount } from '@/lib/accounts';
import { importMappingSchema } from '@/lib/import/mapping';
import { getProfile } from '@/lib/import/presets';
import { commitStagedImport, rowDecisionsSchema } from '@/lib/import/flow';
import { looksLikeOfx } from '@/lib/import/ofx';
import { StagingError, readStagedFile } from '@/lib/import/staging';
import { waitingFrom, type WaitingCounts } from '@/lib/import/waiting';
import { discrepancyMessage } from '@/lib/discrepancy-message';
import { ImportLimitError, MAX_FILE_BYTES } from '@/lib/import/parse';
import { MAX_BATCH_FILES } from '../detect/route';

/**
 * 2026-09-15. The confirmed files from Add transactions, committed one after another.
 *
 * RULING B2: every file goes through `commitStagedImport` (src/lib/import/flow.ts). This route is a
 * loop and a few refusals; the moment it grows a second way to write a transaction it has become a
 * place for the two to disagree about dedup, rules, loan matching or balance reconciliation, all of
 * which that one function owns.
 *
 * ONE FILE'S FAILURE DOES NOT ROLL BACK THE OTHERS, and that is not a compromise: each file is
 * already its own `imports` row with its own undo (`/api/import/undo`), so partial success is the
 * shape the data model has always had. A batch that rolled back everything on the eighth file
 * would be inventing a transaction boundary the rest of the app does not have, and would throw
 * away seven good imports to do it.
 */
const entrySchema = z.object({
  stagingId: z.guid(),
  filename: z.string().min(1).max(255),
  accountId: z.number().int().positive(),
  // Without a profile, `mapping` holds the columns to save as a new one. Neither is needed for an
  // OFX/QFX file, which names its own fields -- checked per file below, against the staged bytes.
  profileId: z.number().int().positive().optional(),
  mapping: importMappingSchema.optional(),
  /** The bank to save new columns under, when somebody typed one. */
  bank: z.string().trim().max(80).optional(),
  // v1.61.0. The preview's Leave out choices. The list of files posts none: nobody looked at these rows, so each possible duplicate is held in Needs review rather
  // than counted.
  rowDecisions: rowDecisionsSchema.optional(),
});

const bodySchema = z.object({ files: z.array(entrySchema).min(1).max(MAX_BATCH_FILES) });

export interface BatchCommitResult {
  filename: string;
  stagingId: string;
  ok: boolean;
  /** Present when ok -- the numbers reported for one import. */
  rowsAdded?: number;
  rowsDuplicate?: number;
  rowsError?: number;
  /** v1.61.0. Present when ok: rows left out as already here, and rows held in Needs review. */
  rowsSetAside?: number;
  rowsHeld?: number;
  needsReview?: number;
  importId?: number;
  /** v1.59.0. Present when ok: CommitFlowResult's two attribution sentences, each null when silent. */
  attributionSummary?: string | null;
  unlinkedCardSummary?: string | null;
  /** Present when ok: the balance on the statement and these rows disagree, said in a sentence. */
  balanceNote?: string | null;
  /** The rows are in, but nothing was filed, or loan payments were not matched. */
  engineFailed?: boolean;
  loanMatchFailed?: boolean;
  /** Present when it failed, in the household's words rather than the exception's. */
  error?: string;
}

export interface BatchCommitAnswer {
  results: BatchCommitResult[];
  /** Of everything these files added, what waits in Review, by why. */
  waiting: WaitingCounts;
}

export async function POST(request: Request): Promise<Response> {
  try {
    assertSameOrigin(request);
  } catch (error) {
    if (error instanceof CsrfError) return Response.json({ error: 'Forbidden' }, { status: 403 });
    throw error;
  }
  const user = userFromRequest(request);
  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  if (isSelfScoped(user)) return Response.json({ error: 'Import is not available on this account.' }, { status: 403 });

  // This carries no file bytes (they are staged
  // already) but request.json() still buffers the whole body, so an implausible declared size is
  // refused before that happens.
  const contentLength = Number(request.headers.get('content-length') ?? '');
  if (Number.isFinite(contentLength) && contentLength > MAX_FILE_BYTES) {
    return Response.json({ error: `Request body is larger than ${MAX_FILE_BYTES} bytes`, code: 'file_too_large' }, { status: 413 });
  }

  const parsed = bodySchema.safeParse(await request.json());
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, { status: 400 });

  const results: BatchCommitResult[] = [];
  for (const entry of parsed.data.files) {
    const base = { filename: entry.filename, stagingId: entry.stagingId };
    const account = getAccount(entry.accountId);
    if (!account) {
      results.push({ ...base, ok: false, error: 'That account no longer exists.' });
      continue;
    }
    if (!acceptsTransactions(account.type)) {
      results.push({ ...base, ok: false, error: 'That account only holds a balance you type in.' });
      continue;
    }
    if (entry.profileId === undefined && entry.mapping === undefined) {
      // No columns at all is acceptable only when the staged file itself reads as OFX/QFX; a CSV is refused.
      let isOfx: boolean;
      try {
        isOfx = looksLikeOfx(entry.filename, readStagedFile(entry.stagingId, user.id));
      } catch (error) {
        results.push({ ...base, ok: false, error: error instanceof StagingError ? error.message : 'This file could not be imported.' });
        continue;
      }
      if (!isOfx) {
        results.push({ ...base, ok: false, error: 'Choose a format for this file.' });
        continue;
      }
    } else if (entry.profileId !== undefined && (!getProfile(entry.profileId) || entry.mapping === undefined)) {
      results.push({ ...base, ok: false, error: 'That format no longer exists.' });
      continue;
    }
    try {
      const result = commitStagedImport({
        stagingId: entry.stagingId,
        filename: entry.filename,
        accountId: entry.accountId,
        profileId: entry.profileId ?? null,
        mapping: entry.mapping ?? null,
        newFormatFor: entry.mapping === undefined ? undefined : entry.bank || account.institution || account.name,
        userId: user.id,
        rowDecisions: entry.rowDecisions,
      });
      results.push({
        ...base,
        ok: true,
        importId: result.importId,
        rowsAdded: result.rowsAdded,
        rowsDuplicate: result.rowsDuplicate,
        rowsError: result.rowsError,
        rowsSetAside: result.rowsSetAside,
        rowsHeld: result.rowsHeld,
        needsReview: result.needsReview,
        attributionSummary: result.attributionSummary,
        unlinkedCardSummary: result.unlinkedCardSummary,
        balanceNote: result.discrepancy === null ? null : discrepancyMessage(result.discrepancy),
        engineFailed: result.engineFailed,
        loanMatchFailed: result.loanMatchFailed,
      });
    } catch (error) {
      if (error instanceof ImportLimitError || error instanceof StagingError) {
        results.push({ ...base, ok: false, error: error.message });
        continue;
      }
      // Unforeseen, and still one file's problem: the others have either already landed or are
      // still to come, and neither is helped by a 500 for the whole batch.
      results.push({ ...base, ok: false, error: 'This file could not be imported.' });
    }
  }

  // Counted once every file is in: a store in two of them is one store in Review.
  const importIds = results.flatMap((result) => (result.importId === undefined ? [] : [result.importId]));
  return Response.json({ results, waiting: waitingFrom(importIds, user) } satisfies BatchCommitAnswer);
}
