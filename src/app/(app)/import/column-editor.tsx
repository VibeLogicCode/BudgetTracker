'use client';

import { useEffect, useMemo, useState } from 'react';
import { MappingEditor } from '@/components/MappingEditor';
import { buttonClass } from '@/components/ui/Button';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { TableWrap } from '@/components/ui/Table';
import { AUTO_SAVE_THROW_ERROR } from '@/components/ui/AutoSave';
import { detectDateFormat } from '@/lib/import/detect-date-format';
import type { ImportMapping } from '@/lib/import/mapping';
import { saveFormatAction } from './actions';
import type { FormatOption } from './files';
import { postJson } from './post-json';

/** The choice that is not a saved format yet. */
const NEW = 'new';

/**
 * Which column of a bank's file holds what, beside the file's own first rows. A bank already known
 * is corrected, and the import remembers it for the account; a new one is saved under a name.
 */
export function ColumnEditor({
  stagingId,
  formatId,
  mapping,
  formats,
  starterMapping,
  onFormat,
  onUse,
  onDone,
}: {
  stagingId: string;
  formatId: number | null;
  mapping: ImportMapping | null;
  formats: FormatOption[];
  starterMapping: ImportMapping;
  onFormat: (format: FormatOption) => void;
  onUse: (formatId: number, mapping: ImportMapping) => Promise<string | null>;
  onDone: () => void;
}) {
  const [rows, setRows] = useState<string[][] | null>(null);
  const [chosen, setChosen] = useState<string>(formatId === null ? NEW : String(formatId));
  const [draft, setDraft] = useState<ImportMapping>(mapping ?? starterMapping);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let left = false;
    void postJson<{ rows: string[][] }>('/api/import/raw-preview', { stagingId }).then((answer) => {
      if (left) return;
      if (answer.ok) setRows(answer.value.rows);
      else setError(answer.error);
    });
    return () => {
      left = true;
    };
  }, [stagingId]);

  // The header rows are left out of the sample, or the word "Date" reads as a date nobody knows.
  const dates = useMemo(() => {
    if (rows === null) return null;
    const skip = draft.hasHeader ? Math.max(draft.headerRows, 1) : draft.headerRows;
    return detectDateFormat(rows.slice(skip).map((row) => row[draft.dateCol] ?? ''));
  }, [rows, draft.hasHeader, draft.headerRows, draft.dateCol]);

  const width = Math.max(0, ...(rows ?? []).map((row) => row.length));
  const columns = Array.from({ length: width }, (_, index) => ({
    index,
    label: (draft.hasHeader ? rows?.[Math.max(draft.headerRows, 1) - 1]?.[index] : undefined) || `Column ${index}`,
  }));

  function chooseFormat(value: string) {
    setChosen(value);
    setDraft(formats.find((format) => String(format.id) === value)?.mapping ?? starterMapping);
  }

  async function use() {
    setError(null);
    setBusy(true);
    try {
      let id = Number(chosen);
      if (chosen === NEW) {
        const form = new FormData();
        form.set('name', name);
        form.set('mapping', JSON.stringify(draft));
        const saved = await saveFormatAction({}, form);
        if (saved.format === undefined) {
          setError(saved.error ?? AUTO_SAVE_THROW_ERROR);
          return;
        }
        id = saved.format.id;
        onFormat({ id, name: saved.format.name, mapping: draft });
        // Saved already: whatever goes wrong next, a second press must not save it again.
        setChosen(String(id));
      }
      const problem = await onUse(id, draft);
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
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void use();
      }}
    >
      {rows === null ? null : (
        <TableWrap>
          <caption className="sr-only">The first rows of the file, by column number</caption>
          <thead>
            <tr>
              {columns.map(({ index }) => (
                <th scope="col" key={index}>
                  {index}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, at) => (
              <tr key={at}>
                {columns.map(({ index }) => (
                  <td key={index} className="max-w-40 truncate text-xs" title={row[index] ?? ''}>
                    {row[index] ?? ''}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </TableWrap>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Format">
          <select value={chosen} onChange={(event) => chooseFormat(event.target.value)} className={selectClass}>
            <option value={NEW}>A bank not listed here</option>
            {formats.map((format) => (
              <option key={format.id} value={format.id}>
                {format.name}
              </option>
            ))}
          </select>
        </Field>
        {chosen === NEW ? (
          <Field label="Name of the bank">
            <input value={name} onChange={(event) => setName(event.target.value)} required maxLength={80} className={inputClass} />
          </Field>
        ) : null}
      </div>
      <MappingEditor mapping={draft} onChange={setDraft} dateFormatDetection={dates} busy={busy} cardColumnOptions={columns} />
      {error === null ? null : (
        <p role="alert" className="text-sm text-negative">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={buttonClass('secondary')}>
          {busy ? 'Reading…' : 'Use these columns'}
        </button>
        <button type="button" onClick={onDone} className={buttonClass('text')}>
          Close
        </button>
      </div>
    </form>
  );
}
