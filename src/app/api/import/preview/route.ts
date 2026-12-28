import { z } from '@/lib/zod';
import { CsrfError, assertSameOrigin } from '@/lib/auth/csrf';
import { userFromRequest } from '@/lib/auth/session';
import { isSelfScoped } from '@/lib/auth/viewer';
import { acceptsTransactions, getAccount } from '@/lib/accounts';
import { importMappingSchema, type ImportMapping } from '@/lib/import/mapping';
import { looksLikeOfx } from '@/lib/import/ofx';
import { getProfile } from '@/lib/import/presets';
import { buildPreview } from '@/lib/import/preview';
import { StagingError, deleteStagedFile, readStagedFile, stagingErrorStatus, writeStagedFile } from '@/lib/import/staging';
import { readFormOrNull, uploadTooLargeResponse } from '@/lib/upload-limits';
import { ImportLimitError, MAX_FILE_BYTES } from '@/lib/import/parse';

const bodySchema = z.object({
  stagingId: z.guid(),
  filename: z.string().min(1).max(255),
  accountId: z.coerce.number().int().positive(),
  // Not needed with `mapping` alone (columns no profile holds yet), nor for an OFX/QFX file; the
  // check below refuses a request with neither unless the staged bytes read as OFX.
  profileId: z.coerce.number().int().positive().optional(),
  mapping: importMappingSchema.optional(),
});

/**
 * buildPreview types its mapping as required, but an OFX file never reads it (the format names its
 * own fields), so a profile-less OFX preview hands it this inert shape.
 */
const OFX_PLACEHOLDER_MAPPING: ImportMapping = {
  hasHeader: false,
  headerRows: 0,
  dateCol: 0,
  dateFormat: 'YYYY-MM-DD',
  descCols: [0],
  amountMode: 'signed',
  amountCol: 0,
  debitCol: null,
  creditCol: null,
  signConvention: 'negative_is_spend',
  encoding: 'auto',
  skipRules: null,
  cardCol: null,
  balanceCol: null,
};

function tooLarge(): Response {
  return Response.json({ error: `File is larger than ${MAX_FILE_BYTES} bytes`, code: 'file_too_large' }, { status: 413 });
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
  // Task 14 fix round 1 (controller ruling): the import UI already refuses a self viewer,
  // but these routes are reachable directly -- refuse here too, before any work.
  if (isSelfScoped(user)) return Response.json({ error: 'Import is not available on this account.' }, { status: 403 });

  // Reject on the declared size BEFORE formData()/json() buffers the whole
  // body — an authenticated user could otherwise force an arbitrarily large
  // body into memory before any per-file cap is ever consulted (review
  // finding 1).
  const contentLength = Number(request.headers.get('content-length') ?? '');
  if (Number.isFinite(contentLength) && contentLength > MAX_FILE_BYTES) return tooLarge();

  const contentType = request.headers.get('content-type') ?? '';
  let payload: unknown;
  let stagedHere = false;

  if (contentType.includes('multipart/form-data')) {
    // First hop: the browser posts the file itself.
    const form = await readFormOrNull(request);
    if (form === null) return uploadTooLargeResponse();
    const file = form.get('file');
    if (!(file instanceof File)) return Response.json({ error: 'No file uploaded' }, { status: 400 });
    // content-length can be absent/wrong; the file's own size is
    // authoritative and is known without reading its bytes yet. Validate
    // BEFORE buffering/staging (review finding 4) — an oversized file must
    // never land on disk.
    if (file.size > MAX_FILE_BYTES) return tooLarge();
    // v1.13.1 ruling R10 (item BQ): an asset account's refusal (the canonical check further
    // below, shared with the JSON re-preview path) must never leave a staged file behind for
    // an upload that was never going to be committable -- so it is checked again here, early
    // enough to skip staging, for whatever account the form names. An account that does not
    // resolve at all falls through to staging and the ordinary 404 below, unchanged from
    // before this item.
    // v1.13.1 fix round (item 3): this must accept exactly what bodySchema's
    // z.coerce.number().int().positive() accepts below, or values like "+12" or "12.0" skip
    // this early refusal, get staged anyway, and only get caught by the canonical check after
    // the file is already on disk.
    const earlyAccountIdParsed = z.coerce.number().int().positive().safeParse(form.get('accountId'));
    const earlyAccount = earlyAccountIdParsed.success ? getAccount(earlyAccountIdParsed.data) : null;
    if (earlyAccount && !acceptsTransactions(earlyAccount.type)) {
      return Response.json({ error: 'That account only holds a balance you type in.' }, { status: 400 });
    }
    const buf = Buffer.from(await file.arrayBuffer());
    let stagingId: string;
    try {
      stagingId = writeStagedFile(buf, user.id);
      stagedHere = true;
    } catch (error) {
      if (error instanceof StagingError) return Response.json({ error: error.message, code: error.code }, { status: stagingErrorStatus(error) });
      throw error;
    }
    payload = {
      stagingId,
      filename: file.name,
      accountId: form.get('accountId'),
      profileId: form.get('profileId') ?? undefined,
    };
  } else {
    payload = await request.json();
  }

  const parsed = bodySchema.safeParse(payload);
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, { status: 400 });

  const account = getAccount(parsed.data.accountId);
  if (!account) return Response.json({ error: 'Unknown account' }, { status: 404 });
  // v1.13.1 ruling R10 (item BQ): the SimpleFIN link
  // route and commitStagedImport (lib/import/flow.ts) both refuse an
  // asset account with this exact sentence; preview accepted one and only failed at commit.
  if (!acceptsTransactions(account.type)) {
    return Response.json({ error: 'That account only holds a balance you type in.' }, { status: 400 });
  }
  let profileId: number | null = null;
  let mapping: ImportMapping | null;
  if (parsed.data.profileId === undefined && parsed.data.mapping !== undefined) {
    mapping = parsed.data.mapping;
  } else if (parsed.data.profileId === undefined) {
    // No columns at all is acceptable only for a file that reads as OFX/QFX; a CSV is refused.
    try {
      if (!looksLikeOfx(parsed.data.filename, readStagedFile(parsed.data.stagingId, user.id))) {
        return Response.json({ error: 'Choose a format for this file.' }, { status: 400 });
      }
    } catch (error) {
      if (error instanceof StagingError) return Response.json({ error: error.message, code: error.code }, { status: stagingErrorStatus(error) });
      throw error;
    }
    mapping = OFX_PLACEHOLDER_MAPPING;
  } else {
    const profile = getProfile(parsed.data.profileId);
    if (!profile) return Response.json({ error: 'That format no longer exists.' }, { status: 404 });
    profileId = parsed.data.profileId;
    mapping = parsed.data.mapping ?? profile.mapping;
  }
  if (!mapping) {
    // profile.mapping is only null when the stored row is unreadable (see
    // ProfileRecord.mappingError) — the import page never offers a profile like that, so this
    // is a stale/direct-API-call edge case, not the normal flow. Fail the request cleanly
    // instead of handing buildPreview a null mapping.
    return Response.json({ error: 'That format could not be read. Choose another.' }, { status: 400 });
  }

  try {
    const preview = buildPreview({
      stagingId: parsed.data.stagingId,
      filename: parsed.data.filename,
      accountId: parsed.data.accountId,
      profileId,
      mapping,
      userId: user.id,
    });
    return Response.json(preview);
  } catch (error) {
    // A file this request staged itself is not left behind when it cannot be read.
    if (stagedHere) deleteStagedFile(parsed.data.stagingId, user.id);
    if (error instanceof ImportLimitError) return Response.json({ error: error.message, code: error.code }, { status: 413 });
    // `code` tells the client WHICH 410 this is: 'staged_file_missing' means the bytes were swept
    // or already imported, and the screen offers to choose the file again.
    if (error instanceof StagingError) return Response.json({ error: error.message, code: error.code }, { status: stagingErrorStatus(error) });
    throw error;
  }
}
