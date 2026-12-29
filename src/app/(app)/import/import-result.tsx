'use client';

import Link from 'next/link';
import type { RefObject } from 'react';
import { buttonClass } from '@/components/ui/Button';
import { PLACES } from '@/lib/places';
import type { ReviewWhy } from '@/lib/review';
import { transactionsHref } from '@/lib/transaction-links';
import type { ImportOutcome, ImportedFile } from './files';

/** In the order Review lists them. */
const KINDS: readonly { why: ReviewWhy; words: string }[] = [
  { why: 'new', words: 'from new stores' },
  { why: 'asks', words: 'from stores that ask every time' },
  { why: 'suggested', words: 'with a suggested category' },
  { why: 'none', words: 'with no category' },
];

const sum = (files: readonly ImportedFile[], of: (file: ImportedFile) => number | undefined) =>
  files.reduce((total, file) => total + (of(file) ?? 0), 0);

export function ImportResult({
  outcome,
  headingRef,
  quiet,
}: {
  outcome: ImportOutcome;
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** Other files are still to be imported, so the filled button is theirs. */
  quiet: boolean;
}) {
  const { files, waiting } = outcome;
  const added = sum(files, (file) => file.rowsAdded);
  const held = sum(files, (file) => file.rowsHeld);
  const left = KINDS.reduce((total, { why }) => total + waiting[why], 0);
  const review = left + held > 0;

  return (
    <section aria-labelledby="import-result" className="flex min-w-0 flex-col gap-4">
      <h2 id="import-result" ref={headingRef} tabIndex={-1} className="text-xl font-bold text-ink outline-none">
        {added === 0 ? 'Nothing new to add' : `${added.toLocaleString('en-CA')} added, ${(added - left).toLocaleString('en-CA')} filed for you`}
      </h2>
      {left === 0 ? null : (
        <div className="text-ink">
          <p>{left === 1 ? '1 is left for Review:' : `${left.toLocaleString('en-CA')} are left for Review:`}</p>
          <ul className="mt-1 list-disc pl-5">
            {KINDS.filter(({ why }) => waiting[why] > 0).map(({ why, words }) => (
              <li key={why}>{`${waiting[why].toLocaleString('en-CA')} ${words}`}</li>
            ))}
          </ul>
        </div>
      )}
      {held === 0 ? null : <p className="text-ink">{`${held.toLocaleString('en-CA')} may already be here. Say which in Review.`}</p>}
      <div className="flex flex-wrap gap-2">
        {review ? (
          <Link href={PLACES.review.href} className={buttonClass(quiet ? 'secondary' : 'primary')}>
            Review them
          </Link>
        ) : null}
        <Link href={PLACES.home.href} className={buttonClass(review || quiet ? 'secondary' : 'primary')}>
          Done
        </Link>
      </div>
      <ul className="border-y border-line">
        {files.map((file) => (
          <FileLine key={file.importId} file={file} />
        ))}
      </ul>
    </section>
  );
}

function FileLine({ file }: { file: ImportedFile }) {
  const parts = [file.accountName, `${(file.rowsAdded ?? 0).toLocaleString('en-CA')} added`];
  if ((file.rowsDuplicate ?? 0) > 0) parts.push(`${file.rowsDuplicate} already here`);
  if ((file.rowsSetAside ?? 0) > 0) parts.push(`${file.rowsSetAside} left out`);
  if ((file.rowsError ?? 0) > 0) parts.push(`${file.rowsError} could not be read`);
  const notes = [
    file.engineFailed ? 'These could not be filed for you, so they are all in Review.' : null,
    file.loanMatchFailed ? 'Loan payments in it were not matched.' : null,
    file.attributionSummary ? `${file.attributionSummary}.` : null,
    file.unlinkedCardSummary ?? null,
    file.balanceNote ?? null,
  ].filter((note) => note !== null);

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line py-2.5 text-sm first:border-t-0">
      <div className="min-w-0 flex-1 basis-60">
        <p className="truncate font-medium text-ink" title={file.filename}>
          {file.filename}
        </p>
        <p className="text-muted">{parts.join(', ')}</p>
        {notes.map((note) => (
          <p key={note} className="text-muted">
            {note}
          </p>
        ))}
      </div>
      {(file.rowsAdded ?? 0) > 0 ? (
        <Link
          href={transactionsHref({ range: null, person: null }, { kind: 'import', importId: file.importId })}
          className={buttonClass('text', 'sm', 'min-h-11 sm:min-h-0')}
        >
          See them{' '}<span className="sr-only">from {file.filename}</span>
        </Link>
      ) : null}
    </li>
  );
}
