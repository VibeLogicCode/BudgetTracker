'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { BatchCommitAnswer } from '@/app/api/import/batch/commit/route';
import type { BatchDetectRow } from '@/app/api/import/batch/detect/route';
import { FileDrop } from '@/components/FileDrop';
import { ImportIcon } from '@/components/icons';
import { QuickAddTransaction, type QuickAddProps } from '@/components/QuickAddTransaction';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureButton } from '@/components/ui/Disclosure';
import { EmptyState } from '@/components/ui/EmptyState';
import { Notice } from '@/components/ui/Notice';
import type { ImportHistoryRow } from '@/lib/import/commit';
import { fileCounts } from '@/lib/import/file-counts';
import type { ImportMapping } from '@/lib/import/mapping';
import type { PreviewResult } from '@/lib/import/preview';
import { PLACES } from '@/lib/places';
import { saveColumnsAction } from './actions';
import { FileList } from './file-list';
import {
  FILES_AT_ONCE,
  arriving,
  canRead,
  commitEntry,
  count,
  fileState,
  fromDetected,
  mergeOutcomes,
  rememberedFormat,
  type AccountOption,
  type FormatOption,
  type ImportFile,
  type ImportOutcome,
  type PersonOption,
} from './files';
import { ImportHistory } from './history';
import { ImportResult } from './import-result';
import { answered, postJson } from './post-json';

export type FileChange = Partial<Pick<ImportFile, 'accountId' | 'formatId' | 'mapping'>>;

export interface AddPageProps {
  accounts: AccountOption[];
  /** Accounts a bank connection fills, by name. */
  synced: string[];
  /** Whether this person may add an account. */
  isAdmin: boolean;
  formats: FormatOption[];
  starterMapping: ImportMapping;
  people: PersonOption[];
  history: { rows: ImportHistoryRow[]; hasMore: boolean };
  tz: string;
  typing: Omit<QuickAddProps, 'onAdded' | 'onCancel'>;
}

function nameList(names: readonly string[]): string {
  return new Intl.ListFormat('en-CA').format(names);
}

export function AddPage({ accounts, synced, isAdmin, formats: savedFormats, starterMapping, people, history, tz, typing }: AddPageProps) {
  const router = useRouter();
  const [files, setFiles] = useState<ImportFile[]>([]);
  const [reading, setReading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  /** Formats saved on this visit, until the page brings its own list again. */
  const [added, setAdded] = useState<FormatOption[]>([]);
  const formats = [...savedFormats, ...added.filter((format) => !savedFormats.some((saved) => saved.id === format.id))];

  const nextKey = useRef(0);
  /** The latest reading of each file, and what to go back to when it fails. */
  const turns = useRef(new Map<string, { turn: number; good: ImportFile }>());
  const pageHeading = useRef<HTMLHeadingElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const focusNext = useRef<'list' | 'result' | null>(null);

  // What was asked for has appeared somewhere else on the page, so focus goes there and it is read out.
  useEffect(() => {
    if (focusNext.current === null) return;
    const heading = focusNext.current === 'result' ? resultHeading.current : listHeading.current;
    focusNext.current = null;
    (heading ?? pageHeading.current)?.focus();
  }, [files, outcome]);

  function patch(key: string, change: Partial<ImportFile>) {
    setFiles((current) => current.map((file) => (file.key === key ? { ...file, ...change } : file)));
  }

  /** Reads a file again for a new account or new columns. A failure puts the last good reading back. */
  async function read(file: ImportFile, change: FileChange): Promise<{ error: string } | { file: ImportFile }> {
    const before = turns.current.get(file.key);
    const good = file.busy && before !== undefined ? before.good : file;
    const turn = (before?.turn ?? 0) + 1;
    turns.current.set(file.key, { turn, good });
    const next: ImportFile = { ...file, ...change, error: null };
    if (!canRead(next)) {
      patch(file.key, { ...change, busy: false, counts: null, preview: null, choices: {}, error: null });
      return { file: next };
    }
    patch(file.key, { ...change, busy: true, error: null });
    const answer = await postJson<PreviewResult>('/api/import/preview', {
      stagingId: next.stagingId,
      filename: next.filename,
      accountId: next.accountId,
      ...(next.isOfx ? {} : { profileId: next.formatId, mapping: next.mapping }),
    });
    // A later change is already being read; its answer is the one that counts.
    if (turns.current.get(file.key)?.turn !== turn) return { file: next };
    if (!answer.ok) {
      patch(file.key, answer.gone ? { stagingId: null, reason: answer.error, busy: false } : { ...good, busy: false, error: answer.error });
      return { error: answer.error };
    }
    const preview = answer.value;
    const done: Partial<ImportFile> = {
      preview,
      counts: fileCounts(preview),
      mapping: next.isOfx ? null : preview.mapping,
      choices: {},
      busy: false,
    };
    patch(file.key, done);
    return { file: { ...next, ...done } };
  }

  async function take(chosen: File[]) {
    setError(null);
    setOutcome(null);
    setReading(true);
    const found: ImportFile[] = [];
    for (let at = 0; at < chosen.length; at += FILES_AT_ONCE) {
      const form = new FormData();
      for (const file of chosen.slice(at, at + FILES_AT_ONCE)) form.append('files', file);
      const answer = await answered<{ rows: BatchDetectRow[] }>(fetch('/api/import/batch/detect', { method: 'POST', body: form }));
      if (!answer.ok) {
        setError(answer.error);
        break;
      }
      for (const row of answer.value.rows) found.push(fromDetected(row, `file-${nextKey.current++}`, accounts, formats));
    }
    setReading(false);
    if (found.length === 0) return;
    focusNext.current = 'list';
    setFiles((current) => [...current, ...found]);
    for (const file of found) if (canRead(file) && (file.counts === null || file.guessed)) void read(file, {});
  }

  function chooseAccount(file: ImportFile, accountId: number | null) {
    const format = file.isOfx || file.mapping !== null ? undefined : rememberedFormat(accountId, accounts, formats);
    void read(file, { accountId, ...(format === undefined ? {} : { formatId: format.id, mapping: format.mapping }) });
  }

  async function chooseColumns(file: ImportFile, formatId: number, mapping: ImportMapping): Promise<string | null> {
    const answer = await read(file, { formatId, mapping });
    if ('error' in answer) return answer.error;
    const { accountId } = answer.file;
    const state = fileState(answer.file);
    if (state === 'columns') return 'No row could be read with these columns.';
    // An import remembers the columns it used. This file has nothing left to import, so they are kept now.
    if (accountId !== null && state === 'nothing') {
      const form = new FormData();
      form.set('profileId', String(formatId));
      form.set('accountId', String(accountId));
      form.set('mapping', JSON.stringify(mapping));
      await saveColumnsAction({}, form).catch(() => undefined);
    }
    return null;
  }

  async function importReady() {
    const ready = files.filter((file) => fileState(file) === 'ready');
    setError(null);
    setImporting(true);
    let done: ImportOutcome | null = null;
    const failed = new Map<string, string>();
    for (let at = 0; at < ready.length; at += FILES_AT_ONCE) {
      const answer = await postJson<BatchCommitAnswer>('/api/import/batch/commit', {
        files: ready.slice(at, at + FILES_AT_ONCE).map(commitEntry),
      });
      if (!answer.ok) {
        setError(answer.error);
        break;
      }
      const imported: ImportOutcome = { files: [], waiting: answer.value.waiting };
      for (const result of answer.value.results) {
        const file = ready.find((one) => one.stagingId === result.stagingId);
        if (result.ok && result.importId !== undefined) {
          const accountName = accounts.find((account) => account.id === file?.accountId)?.name ?? '';
          imported.files.push({ ...result, importId: result.importId, accountName });
        } else failed.set(result.stagingId, result.error ?? 'This file could not be imported.');
      }
      if (imported.files.length > 0) done = mergeOutcomes(done, imported);
    }
    setImporting(false);
    const imported = new Set((done?.files ?? []).map((file) => file.stagingId));
    setFiles((current) =>
      current.flatMap((file) => {
        if (file.stagingId === null) return [file];
        if (imported.has(file.stagingId)) return [];
        const why = failed.get(file.stagingId);
        return [why === undefined ? file : { ...file, stagingId: null, reason: why }];
      }),
    );
    if (done === null) return;
    const finished = done;
    focusNext.current = 'result';
    setOutcome((current) => mergeOutcomes(current, finished));
    router.refresh();
  }

  const ready = files.filter((file) => fileState(file) === 'ready');
  const asking = files.filter((file) => ['account', 'columns', 'unread'].includes(fileState(file))).length;
  const total = ready.reduce((sum, file) => sum + arriving(file), 0);
  const busy = files.some((file) => file.busy);

  return (
    <div className="flex min-w-0 max-w-3xl flex-col gap-9">
      <h1 ref={pageHeading} tabIndex={-1} className="text-2xl font-semibold tracking-tight text-ink sm:text-display">{PLACES.import.label}</h1>

      {outcome === null ? null : <ImportResult outcome={outcome} headingRef={resultHeading} quiet={ready.length > 0} />}

      <section aria-label="Import statements" className="flex min-w-0 flex-col gap-4">
        {error === null ? null : <Notice tone="error">{error}</Notice>}
        {files.length === 0 ? null : (
          <>
            <FileList
              files={files}
              accounts={accounts}
              formats={formats}
              starterMapping={starterMapping}
              people={people}
              headingRef={listHeading}
              onAccount={chooseAccount}
              onColumns={chooseColumns}
              onFormat={(format) => setAdded((current) => [...current.filter((one) => one.id !== format.id), format])}
              onRead={(file) => void read(file, {})}
              onPatch={patch}
              onRemove={(key) => {
                focusNext.current = 'list';
                setFiles((current) => current.filter((file) => file.key !== key));
              }}
            />
            {ready.length + asking === 0 && !busy ? null : (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <button
                  type="button"
                  className={buttonClass(ready.length > 0 || outcome === null ? 'primary' : 'secondary')}
                  disabled={ready.length === 0 || importing || busy}
                  onClick={() => void importReady()}
                >
                  {importing ? 'Importing…' : total === 0 ? 'Import' : `Import ${count(total, 'transaction', 'transactions')}`}
                </button>
                {asking > 0 && ready.length > 0 ? (
                  <p className="text-sm text-muted">{asking === 1 ? '1 file stays here until you answer it.' : `${asking} files stay here until you answer them.`}</p>
                ) : null}
              </div>
            )}
          </>
        )}
        {accounts.length === 0 ? (
          <NoAccounts synced={synced} isAdmin={isAdmin} />
        ) : (
          <>
            <FileDrop
              name="files"
              multiple
              accept=".csv,.ofx,.qfx,.zip,text/csv"
              label={files.length === 0 ? 'Choose files' : 'Choose more files'}
              hint="CSV or OFX from any bank. Several at once is fine."
              showChosenName={false}
              disabled={reading || importing}
              onFiles={(chosen) => void take(chosen)}
            />
            <p role="status" className={reading ? 'text-sm text-muted' : 'sr-only'}>
              {reading ? 'Reading your files…' : ''}
            </p>
            {synced.length === 0 ? null : (
              <p className="text-sm text-muted">{`${nameList(synced)} ${synced.length === 1 ? 'fills itself' : 'fill themselves'} from the bank, so there is nothing to import for ${synced.length === 1 ? 'it' : 'them'}.`}</p>
            )}
          </>
        )}
      </section>

      <Fold id="type-one-in" label="Type one in">
        <QuickAddTransaction {...typing} />
      </Fold>

      <Fold id="history" label="History">
        <ImportHistory
          rows={history.rows}
          hasMore={history.hasMore}
          tz={tz}
          onUndone={(importId) => {
            setOutcome((current) => (current?.files.some((file) => file.importId === importId) ? null : current));
            router.refresh();
          }}
        />
      </Fold>
    </div>
  );
}

function Fold({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section id={id} className="flex min-w-0 flex-col gap-4">
      <h2 className="text-lg">
        <DisclosureButton open={open} onToggle={() => setOpen(!open)} controls={`${id}-body`}>
          {label}
        </DisclosureButton>
      </h2>
      <div id={`${id}-body`} hidden={!open}>
        {children}
      </div>
    </section>
  );
}

function NoAccounts({ synced, isAdmin }: { synced: string[]; isAdmin: boolean }) {
  if (synced.length > 0) {
    return (
      <EmptyState icon={ImportIcon} title="Your bank sends these by itself" noAction="Every account is filled by the bank connection, so no file is needed.">
        {`${nameList(synced)} ${synced.length === 1 ? 'is' : 'are'} connected. New transactions arrive on their own.`}
      </EmptyState>
    );
  }
  return (
    <EmptyState
      icon={ImportIcon}
      title="Add an account first"
      action={
        isAdmin ? (
          <Link href={PLACES.accounts.href} className={buttonClass('primary')}>
            Add an account
          </Link>
        ) : null
      }
    >
      {isAdmin ? 'A statement is imported into an account.' : 'A statement is imported into an account. Ask whoever runs this app at home to add one.'}
    </EmptyState>
  );
}
