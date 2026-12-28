'use client';

import { useId, useRef, useState, type RefObject } from 'react';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureButton } from '@/components/ui/Disclosure';
import { selectClass } from '@/components/ui/form';
import type { ImportMapping } from '@/lib/import/mapping';
import { ColumnEditor } from './column-editor';
import { FileDetails } from './file-details';
import { canRead, count, countsLine, fileState, type AccountOption, type FormatOption, type ImportFile, type PersonOption } from './files';

interface FileActions {
  onAccount: (file: ImportFile, accountId: number | null) => void;
  /** Answers with what went wrong, or null when the file was read with these columns. */
  onColumns: (file: ImportFile, formatId: number, mapping: ImportMapping) => Promise<string | null>;
  onFormat: (format: FormatOption) => void;
  onRead: (file: ImportFile) => void;
  onPatch: (key: string, change: Partial<ImportFile>) => void;
  onRemove: (key: string) => void;
}

interface Choices {
  accounts: AccountOption[];
  formats: FormatOption[];
  starterMapping: ImportMapping;
  people: PersonOption[];
}

export function FileList({
  files,
  headingRef,
  ...rest
}: { files: ImportFile[]; headingRef: RefObject<HTMLHeadingElement | null> } & Choices & FileActions) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <h2 ref={headingRef} tabIndex={-1} className="text-lg font-bold text-ink">
        {count(files.length, 'file', 'files')}
      </h2>
      <ul className="border-y border-line">
        {files.map((file) => (
          <FileRow key={file.key} file={file} {...rest} />
        ))}
      </ul>
    </div>
  );
}

/** What the file is, in one line under its name. */
function lineFor(file: ImportFile): string {
  switch (fileState(file)) {
    case 'skipped':
      return file.reason ?? 'This file could not be read.';
    case 'reading':
      return 'Reading…';
    case 'account':
      return 'Choose the account it belongs to.';
    case 'columns':
      return file.counts === null ? 'This bank is new here. Say which column is which.' : 'No row could be read with these columns.';
    case 'unread':
      return 'This file has not been read yet.';
    case 'nothing':
      return file.counts?.totalRows === 0 ? 'There are no transactions in it.' : countsLine(file);
    case 'ready':
      return countsLine(file);
  }
}

const STATUS: Partial<Record<ReturnType<typeof fileState>, { label: string; tone: string }>> = {
  ready: { label: 'Ready', tone: 'text-positive' },
  nothing: { label: 'Nothing to add', tone: 'text-muted' },
  skipped: { label: 'Skipped', tone: 'text-muted' },
};

function FileRow({
  file,
  accounts,
  formats,
  starterMapping,
  people,
  onAccount,
  onColumns,
  onFormat,
  onRead,
  onPatch,
  onRemove,
}: { file: ImportFile } & Choices & FileActions) {
  const id = useId();
  const [open, setOpen] = useState(file.guessed);
  const [editing, setEditing] = useState(false);
  const columnsButton = useRef<HTMLButtonElement>(null);
  const state = fileState(file);
  const status = STATUS[state];
  const skipped = state === 'skipped';
  const newBank = !file.isOfx && file.mapping === null;

  function toggle() {
    if (!open && file.preview === null && canRead(file)) onRead(file);
    setOpen(!open);
  }

  return (
    <li className="flex min-w-0 flex-col gap-3 border-t border-line py-3 first:border-t-0">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-60">
          {skipped ? (
            <p className="truncate font-medium text-ink" title={file.filename}>
              {file.filename}
            </p>
          ) : (
            <DisclosureButton open={open} onToggle={toggle} controls={`${id}-details`} className="max-w-full min-w-0">
              <span className="min-w-0 truncate" title={file.filename}>
                {file.filename}
              </span>
            </DisclosureButton>
          )}
          <p role="status" className="text-sm text-muted">
            {lineFor(file)}
          </p>
        </div>
        {skipped ? null : <AccountChoice file={file} accounts={accounts} onAccount={onAccount} />}
        {status === undefined ? null : <span className={`text-sm font-medium ${status.tone}`}>{status.label}</span>}
      </div>

      {file.error === null ? null : (
        <p role="alert" className="text-sm text-negative">
          {file.error}
        </p>
      )}
      {state === 'unread' ? (
        <button type="button" className={buttonClass('secondary', 'sm', 'min-h-11 self-start sm:min-h-0')} onClick={() => onRead(file)}>
          Try again
        </button>
      ) : null}

      {skipped || file.isOfx ? null : (
        <button
          ref={columnsButton}
          type="button"
          aria-expanded={editing}
          aria-controls={`${id}-columns`}
          className={buttonClass(newBank ? 'secondary' : 'text', 'sm', 'min-h-11 self-start sm:min-h-0')}
          onClick={() => setEditing(!editing)}
        >
          {newBank ? 'Choose the columns' : 'Columns look wrong?'}
          <span className="sr-only"> {file.filename}</span>
        </button>
      )}
      <div id={`${id}-columns`} hidden={!editing || skipped}>
        {editing && file.stagingId !== null ? (
          <ColumnEditor
            stagingId={file.stagingId}
            formatId={file.formatId}
            mapping={file.mapping}
            formats={formats}
            starterMapping={starterMapping}
            onFormat={onFormat}
            onUse={(formatId, mapping) => onColumns(file, formatId, mapping)}
            onDone={() => {
              setEditing(false);
              columnsButton.current?.focus();
            }}
          />
        ) : null}
      </div>

      <div id={`${id}-details`} hidden={!open || skipped}>
        {open && !skipped ? (
          <FileDetails
            file={file}
            formatName={formats.find((format) => format.id === file.formatId)?.name ?? null}
            people={people}
            onPatch={(change) => onPatch(file.key, change)}
            onRemove={() => onRemove(file.key)}
          />
        ) : null}
      </div>
    </li>
  );
}

function AccountChoice({ file, accounts, onAccount }: { file: ImportFile; accounts: AccountOption[]; onAccount: FileActions['onAccount'] }) {
  const only = accounts.length === 1 ? accounts[0] : null;
  if (only !== null && file.accountId === only.id) return <span className="max-w-full truncate text-sm text-ink">{only.name}</span>;
  return (
    <select
      aria-label={`Account for ${file.filename}`}
      className={`${selectClass} w-full sm:w-52`}
      value={file.accountId ?? ''}
      onChange={(event) => onAccount(file, event.target.value === '' ? null : Number(event.target.value))}
    >
      {file.accountId === null ? <option value="">Which account?</option> : null}
      {accounts.map((account) => (
        <option key={account.id} value={account.id}>
          {account.name}
        </option>
      ))}
    </select>
  );
}
