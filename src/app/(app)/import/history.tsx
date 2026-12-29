'use client';

import { Fragment, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { AUTO_SAVE_THROW_ERROR } from '@/components/ui/AutoSave';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureButton } from '@/components/ui/Disclosure';
import { localDateTimeOf } from '@/lib/dates';
import type { ImportHistoryRow, UndoSideEffects } from '@/lib/import/commit';
import { transactionsHref } from '@/lib/transaction-links';
import { loadImportHistoryAction } from './actions';
import { count } from './files';
import { postJson } from './post-json';

/** A bank connection names its own rows `simplefin <date> <time>`. */
const FROM_BANK = /^simplefin\b/i;

type Item = { kind: 'row'; row: ImportHistoryRow } | { kind: 'run'; rows: ImportHistoryRow[] };

/**
 * Bank updates that brought nothing, one after another, become one line: a quiet day must not push a
 * statement and its Undo off the list. One that brought rows, or could not read some, is news.
 */
function foldQuietUpdates(rows: readonly ImportHistoryRow[]): Item[] {
  const items: Item[] = [];
  for (const row of rows) {
    const quiet = FROM_BANK.test(row.filename) && row.rowsAdded === 0 && row.rowsError === 0;
    const last = items.at(-1);
    if (quiet && last?.kind === 'run') last.rows.push(row);
    else items.push(quiet ? { kind: 'run', rows: [row] } : { kind: 'row', row });
  }
  return items.map((item): Item => (item.kind === 'run' && item.rows.length === 1 ? { kind: 'row', row: item.rows[0] } : item));
}

const EFFECTS: readonly [keyof UndoSideEffects, one: string, many: string][] = [
  ['splitRows', 'split goes too', 'splits go too'],
  ['notedRows', 'note goes too', 'notes go too'],
  ['manualCategories', 'category set by hand goes too', 'categories set by hand go too'],
  ['renamedRows', 'renamed transaction goes too', 'renamed transactions go too'],
  ['itemLinks', 'receipt or warranty loses its purchase', 'receipts or warranties lose their purchase'],
  ['loanPayments', 'loan payment is taken back', 'loan payments are taken back'],
  ['installments', 'bill is unpaid again', 'bills are unpaid again'],
  ['snapshots', 'account balance goes too', 'account balances go too'],
  ['heldRows', 'possible duplicate leaves Review', 'possible duplicates leave Review'],
];

interface UndoCounts {
  willDelete: number;
  willKeep: number;
  alsoRemoved?: Partial<UndoSideEffects>;
}

export function ImportHistory({
  rows,
  hasMore,
  tz,
  onUndone,
}: {
  /** The newest imports, fresh from the server on every visit and after every import. */
  rows: ImportHistoryRow[];
  hasMore: boolean;
  tz: string;
  onUndone: (importId: number) => void;
}) {
  /** Everything loaded by Show more, with what was on screen when it was pressed. */
  const [older, setOlder] = useState<{ rows: ImportHistoryRow[]; hasMore: boolean } | null>(null);
  const [undone, setUndone] = useState<ReadonlySet<number>>(new Set());
  const [openRuns, setOpenRuns] = useState<ReadonlySet<number>>(new Set());
  const [asking, setAsking] = useState<{ row: ImportHistoryRow; counts: UndoCounts } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const undoButtons = useRef(new Map<number, HTMLButtonElement>());
  const list = useRef<HTMLUListElement>(null);

  const shown = [...rows, ...(older?.rows ?? []).filter((row) => !rows.some((newer) => newer.id === row.id))]
    .filter((row) => !undone.has(row.id))
    .sort((a, b) => b.id - a.id);
  const more = older?.hasMore ?? hasMore;

  async function showMore() {
    const oldest = shown.at(-1);
    if (oldest === undefined) return;
    setError(null);
    setBusy(true);
    setSaid('Loading…');
    const page = await loadImportHistoryAction(oldest.id).catch(() => ({ error: AUTO_SAVE_THROW_ERROR, rows: undefined, hasMore: undefined }));
    setBusy(false);
    setSaid('');
    if (page.rows === undefined) {
      setError(page.error ?? AUTO_SAVE_THROW_ERROR);
      return;
    }
    setOlder({ rows: [...shown, ...page.rows], hasMore: page.hasMore === true });
  }

  async function ask(row: ImportHistoryRow) {
    setError(null);
    setSaid('');
    setBusy(true);
    const answer = await postJson<UndoCounts>('/api/import/undo', { importId: row.id });
    setBusy(false);
    if (answer.ok) setAsking({ row, counts: answer.value });
    else setError(answer.error);
  }

  function keep() {
    const id = asking?.row.id;
    setAsking(null);
    if (id !== undefined) undoButtons.current.get(id)?.focus();
  }

  async function undo(row: ImportHistoryRow) {
    setBusy(true);
    const answer = await postJson<{ deleted: number; kept: number }>('/api/import/undo', { importId: row.id, confirm: true });
    setBusy(false);
    if (!answer.ok) {
      setError(answer.error);
      return;
    }
    const { deleted, kept } = answer.value;
    setAsking(null);
    setUndone((current) => new Set(current).add(row.id));
    setSaid(`${count(deleted, 'transaction', 'transactions')} taken out${kept > 0 ? `, ${kept} kept because another import has them too` : ''}.`);
    list.current?.focus();
    onUndone(row.id);
  }

  function renderRow(row: ImportHistoryRow) {
    const facts = [row.accountName, `${row.rowsAdded} added`];
    if (row.rowsDuplicate > 0) facts.push(`${row.rowsDuplicate} already here`);
    if (row.rowsError > 0) facts.push(`${row.rowsError} could not be read`);
    return (
      <li key={row.id} className="border-t border-line py-2.5 text-sm first:border-t-0">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <div className="min-w-0 flex-1 basis-60">
            <p className="truncate font-medium text-ink" title={row.filename}>
              {row.filename}
            </p>
            <p className="text-muted">{facts.join(', ')}</p>
            <p className="text-muted">{`${localDateTimeOf(row.createdAt, tz)}, ${row.importedByName}`}</p>
          </div>
          <div className="flex gap-2">
            {row.rowsAdded > 0 ? (
              <Link
                href={transactionsHref({ range: null, person: null }, { kind: 'import', importId: row.id })}
                className={buttonClass('text', 'sm', 'min-h-11 sm:min-h-0')}
              >
                See them{' '}<span className="sr-only">from {row.filename}</span>
              </Link>
            ) : null}
            <button
              ref={(button) => {
                if (button === null) undoButtons.current.delete(row.id);
                else undoButtons.current.set(row.id, button);
              }}
              type="button"
              disabled={busy}
              onClick={() => void ask(row)}
              className={buttonClass('secondary', 'sm', 'min-h-11 sm:min-h-0')}
            >
              Undo{' '}<span className="sr-only">the import of {row.filename}</span>
            </button>
          </div>
        </div>
        {asking?.row.id === row.id ? <Confirm counts={asking.counts} busy={busy} onUndo={() => void undo(row)} onKeep={keep} /> : null}
      </li>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {error === null ? null : (
        <p role="alert" className="text-sm text-negative">
          {error}
        </p>
      )}
      <p role="status" className={said === '' ? 'sr-only' : 'text-sm text-ink'}>
        {said}
      </p>
      {shown.length === 0 ? (
        <p className="text-sm text-muted">Nothing has been imported yet.</p>
      ) : (
        <ul ref={list} tabIndex={-1} aria-label="Past imports" className="border-y border-line outline-none">
          {foldQuietUpdates(shown).map((item) => {
            if (item.kind === 'row') return renderRow(item.row);
            const newest = item.rows[0];
            const oldest = item.rows[item.rows.length - 1];
            const open = openRuns.has(newest.id);
            return (
              <Fragment key={`run-${newest.id}`}>
                <li className="border-t border-line py-2.5 text-sm first:border-t-0">
                  <DisclosureButton
                    open={open}
                    onToggle={() => setOpenRuns(new Set(open ? [...openRuns].filter((id) => id !== newest.id) : [...openRuns, newest.id]))}
                  >
                    {`${item.rows.length} bank updates with nothing new`}
                  </DisclosureButton>
                  <p className="text-muted">{`${localDateTimeOf(oldest.createdAt, tz)} to ${localDateTimeOf(newest.createdAt, tz)}`}</p>
                </li>
                {open ? item.rows.map(renderRow) : null}
              </Fragment>
            );
          })}
        </ul>
      )}
      {more ? (
        <button type="button" disabled={busy} onClick={() => void showMore()} className={buttonClass('secondary', 'sm', 'min-h-11 self-start sm:min-h-0')}>
          Show more
        </button>
      ) : null}
    </div>
  );
}

function Confirm({ counts, busy, onUndo, onKeep }: { counts: UndoCounts; busy: boolean; onUndo: () => void; onKeep: () => void }) {
  const keepButton = useRef<HTMLButtonElement>(null);
  useEffect(() => keepButton.current?.focus(), []);
  const also = EFFECTS.flatMap(([key, one, many]) => {
    const n = counts.alsoRemoved?.[key] ?? 0;
    return n === 0 ? [] : [count(n, one, many)];
  });
  return (
    <div className="mt-2 flex flex-col gap-2 border-t border-line pt-3">
      <p className="font-medium text-ink">
        {`Take ${count(counts.willDelete, 'transaction', 'transactions')} out again?${counts.willKeep > 0 ? ` ${counts.willKeep} stay because another import has them too.` : ''}`}
      </p>
      {also.length === 0 ? null : (
        <ul className="list-disc pl-5 text-muted">
          {also.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <button ref={keepButton} type="button" onClick={onKeep} disabled={busy} className={buttonClass('secondary', 'sm', 'min-h-11 sm:min-h-0')}>
          Keep them
        </button>
        <button type="button" onClick={onUndo} disabled={busy} className={buttonClass('danger', 'sm', 'min-h-11 sm:min-h-0')}>
          Undo this import
        </button>
      </div>
    </div>
  );
}
