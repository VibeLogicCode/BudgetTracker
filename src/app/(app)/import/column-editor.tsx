'use client';

import { useEffect, useRef, useState } from 'react';
import { ColumnChooser } from '@/components/ColumnChooser';
import { AUTO_SAVE_THROW_ERROR } from '@/components/ui/AutoSave';
import { buttonClass } from '@/components/ui/Button';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { openOn } from '@/lib/import/column-questions';
import { completeMapping, EMPTY_DRAFT, type ColumnDraft } from '@/lib/import/columns';
import type { ImportMapping } from '@/lib/import/mapping';
import { fileState, guessFor, type AccountOption, type FormatOption, type ImportFile } from './files';
import { postJson } from './post-json';

/** Enough lines to find a day past the twelfth, which settles the order of the date. */
const LINES_READ = 500;

/** Columns somebody settled on. Without a format they are saved as a new one, under `bank`. */
export interface ChosenColumns {
  formatId: number | null;
  mapping: ImportMapping;
  /** As typed; null for the account's own bank. */
  bank: string | null;
}

/** Which column of this file holds what. A new bank opens on what the file itself says. */
export function ColumnEditor({
  file,
  account,
  formats,
  today,
  main,
  onUse,
  onDone,
}: {
  file: ImportFile;
  account: AccountOption | undefined;
  formats: FormatOption[];
  today: string;
  /** Nothing on the page is ready to import, so this is the one filled button. */
  main: boolean;
  /** Answers with what went wrong, or null when the file was read with these columns. */
  onUse: (columns: ChosenColumns) => Promise<string | null>;
  onDone: () => void;
}) {
  const [rows, setRows] = useState<string[][] | null>(null);
  const [draft, setDraft] = useState<ColumnDraft>(() => {
    const guess = guessFor(file.found, account)?.mapping;
    // Columns that read none of this file are not worth starting from.
    return (fileState(file) === 'columns' ? (guess ?? file.mapping) : (file.mapping ?? guess)) ?? EMPTY_DRAFT;
  });
  const [formatId, setFormatId] = useState(file.formatId);
  const [bank, setBank] = useState(file.bank ?? account?.bank ?? '');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bankField = useRef<HTMLInputElement>(null);
  const { stagingId } = file;
  const { encoding } = draft;

  useEffect(() => {
    let left = false;
    void postJson<{ rows: string[][] }>('/api/import/raw-preview', { stagingId, encoding, limit: LINES_READ }).then((answer) => {
      if (left) return;
      if (!answer.ok) {
        setError(answer.error);
        return;
      }
      setRows(answer.value.rows);
      setDraft((current) => openOn(current, answer.value.rows));
    });
    return () => {
      left = true;
    };
  }, [stagingId, encoding]);

  function change(next: ColumnDraft) {
    setDraft(next);
    setError(null);
  }

  function chooseFormat(value: string) {
    const format = formats.find((one) => String(one.id) === value);
    setFormatId(format?.id ?? null);
    if (format !== undefined) change(openOn(format.mapping, rows ?? []));
  }

  async function use() {
    setError(null);
    const mapping = completeMapping(draft);
    if (mapping === null) {
      setTried(true);
      return;
    }
    const typed = bank.trim();
    if (formatId === null && typed === '') {
      setError('Type the name of the bank.');
      bankField.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const problem = await onUse({ formatId, mapping, bank: formatId === null && typed !== account?.bank ? typed : null });
      if (problem === null) onDone();
      else setError(problem);
    } catch {
      setError(AUTO_SAVE_THROW_ERROR);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      noValidate
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void use();
      }}
    >
      {rows === null ? (
        error === null ? <p className="text-sm text-muted">Opening the file…</p> : null
      ) : (
        <>
          <ColumnChooser
            rows={rows}
            draft={draft}
            onChange={change}
            today={today}
            card={account?.card}
            correcting={file.mapping !== null}
            tried={tried}
            more={
              formats.length === 0 ? null : (
                <Field label="Use a saved format" className="sm:max-w-80">
                  <select value={formatId ?? ''} onChange={(event) => chooseFormat(event.target.value)} className={selectClass}>
                    <option value="">No, save this as a new one</option>
                    {formats.map((format) => (
                      <option key={format.id} value={format.id}>
                        {format.name}
                      </option>
                    ))}
                  </select>
                </Field>
              )
            }
          />
          {formatId === null ? (
            <Field label="Name of the bank" className="sm:max-w-80">
              <input ref={bankField} value={bank} onChange={(event) => setBank(event.target.value)} maxLength={80} className={inputClass} />
            </Field>
          ) : null}
        </>
      )}
      {error === null ? null : (
        <p role="alert" className="text-sm text-negative">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {rows === null ? null : (
          <button type="submit" disabled={busy} className={buttonClass(main ? 'primary' : 'secondary')}>
            {busy ? 'Reading…' : 'Use these columns'}
          </button>
        )}
        <button type="button" onClick={onDone} className={buttonClass('text')}>
          Close
        </button>
      </div>
    </form>
  );
}
