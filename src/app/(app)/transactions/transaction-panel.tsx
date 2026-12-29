'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ActionMenu, type ActionMenuItem } from '@/components/ui/ActionMenu';
import { buttonClass } from '@/components/ui/Button';
import { DetailPanel } from '@/components/ui/DetailPanel';
import { RowDialog } from '@/components/ui/RowDialog';
import { SplitDialog } from '@/components/transactions/SplitDialog';
import { transactionsHref } from '@/lib/transaction-links';
import { createRulesFromRowAction, deleteTransactionAction, saveSplitsAction, type ActionState } from './actions';
import { BillField, CategoryField, KindField, NameLine, NextTimeField, NoteField, PartOfField, Parts, PersonField, SwitchedNotice } from './panel-fields';
import {
  keepFilingAction,
  loadPanelAction,
  newLoanAction,
  renameRowAction,
  saveBillMarkAction,
  saveNextTimeAction,
  savePartAction,
  saveRowAction,
  undoAction,
} from './row-actions';
import type { PanelData, RowEditInput, RowSaved, SavedRow } from './row-types';
import { money, NO_ANSWER } from './words';

export interface TransactionPanelProps {
  rowId: number;
  /** The name the list already shows, for the moment before the rest arrives. */
  title?: string;
  onClose: () => void;
  /** After every save and undo, with what came of it and how it read before, for a page whose own list has to follow. */
  onChanged?: (saved?: SavedRow, before?: PanelData | null) => void;
  /** After it is deleted; the panel has closed by then. */
  onDeleted?: (name: string) => void;
  /** Read it again when this changes, for a list that changes the same row itself. */
  version?: unknown;
  /** Changes the list has taken back itself, so the panel's foot stops offering their Undo. */
  undone?: ReadonlySet<number>;
}

/**
 * One transaction and everything that can be changed about it: beside the list on a desktop, over
 * the page on a phone. Every control saves when changed. It needs only the id, so any page can open
 * it; put it in a `.detail-split` element, after the list.
 */
export function TransactionPanel(props: TransactionPanelProps) {
  // Another transaction is a new panel: its own drafts, its own Undo, and focus moves in again.
  return <Panel key={props.rowId} {...props} />;
}

type Said = { kind: 'saving' } | { kind: 'saved'; message: string; changeIds: number[] } | { kind: 'error'; message: string } | null;

function Panel({ rowId, title, onClose, onChanged, onDeleted, version, undone }: TransactionPanelProps) {
  const [row, setRow] = useState<PanelData | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [said, setSaid] = useState<Said>(null);
  const [dialog, setDialog] = useState<'split' | 'delete' | null>(null);
  // Only the newest answer is shown when two saves overlap.
  const turn = useRef(0);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    const loaded = await loadPanelAction(rowId).catch(() => ({ error: 'Could not load this one. The app may be busy.' }));
    if (mine !== turn.current) return;
    if ('error' in loaded) setFailed(loaded.error);
    else {
      setFailed(null);
      setRow(loaded.row);
    }
  }, [rowId]);
  useEffect(() => void load(), [load, version]);

  // Splitting takes away the very button it was opened with; the keyboard goes on at the one in its place.
  const splitButton = useRef<HTMLButtonElement | null>(null);
  const split = row === null ? null : row.parts.length > 0;
  const wasSplit = useRef(split);
  useEffect(() => {
    if (wasSplit.current !== null && wasSplit.current !== split && document.activeElement === document.body) splitButton.current?.focus();
    wasSplit.current = split;
  }, [split]);

  /** Shows the choice at once, saves it, and puts the old one back if it was refused. */
  async function save(send: () => Promise<RowSaved>, choice: Partial<PanelData> = {}) {
    const mine = ++turn.current;
    const before = row;
    setRow((now) => (now === null ? null : { ...now, ...choice }));
    setSaid({ kind: 'saving' });
    const done = await send().catch(() => ({ ok: false as const, error: NO_ANSWER }));
    if (done.ok) onChanged?.(done, before);
    if (mine !== turn.current) return;
    if (!done.ok) {
      setRow(before);
      setSaid({ kind: 'error', message: done.error });
      return;
    }
    if (done.row !== null) setRow(done.row);
    setSaid({ kind: 'saved', message: done.message, changeIds: done.changeIds });
  }
  const edit = (change: Omit<RowEditInput, 'rowId'>, choice: Partial<PanelData>) => save(() => saveRowAction({ rowId, ...change }), choice);

  /** The form actions answer with a sentence, so the transaction is read again after them. */
  async function form(sent: Promise<ActionState>, say: (message: string) => string = () => 'Saved'): Promise<RowSaved> {
    const done = await sent;
    if (done.error !== undefined) return { ok: false, error: done.error };
    const again = await loadPanelAction(rowId);
    return { ok: true, message: say(done.message ?? ''), changeIds: done.changeIds ?? [], at: done.at ?? '', row: 'row' in again ? again.row : null };
  }

  const name = row?.name ?? title ?? 'Transaction';
  const footer =
    row === null ? undefined : (
      <Footer
        row={row}
        said={said?.kind === 'saved' && said.changeIds.some((id) => undone?.has(id)) ? null : said}
        onUndo={(changeIds) => void save(() => undoAction({ changeIds, rowId }))}
        onDelete={() => setDialog('delete')}
      />
    );
  return (
    <>
      <DetailPanel open title={name} onClose={onClose} footer={footer}>
        {row === null ? (
          failed === null ? (
            <p role="status" className="text-sm text-muted">
              Loading…
            </p>
          ) : (
            <div role="alert" className="flex flex-col items-start gap-2 text-sm">
              <p className="text-negative">{failed}</p>
              <button type="button" onClick={() => void load()} className={buttonClass('secondary', 'sm')}>
                Try again
              </button>
            </div>
          )
        ) : (
          fields(row)
        )}
      </DetailPanel>
      {row !== null && dialog === 'split' ? (
        <SplitDialog
          target={{ id: row.id, merchant: row.name, date: row.day, amountCents: row.amountCents, personName: row.personName }}
          existing={row.parts}
          categories={row.categories}
          people={row.people}
          action={(sent) => void save(() => form(saveSplitsAction({}, sent)))}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {row !== null && dialog === 'delete' ? (
        <DeleteDialog
          row={row}
          onClose={() => setDialog(null)}
          onDeleted={() => {
            onClose();
            onChanged?.();
            onDeleted?.(row.name);
          }}
        />
      ) : null}
    </>
  );

  function fields(row: PanelData): ReactNode {
    const { store } = row;
    const split = row.parts.length > 0;
    return (
      <>
        <div className="flex flex-col gap-0.5">
          <p className="tabnum text-3xl font-bold tracking-tight">{money(row.amountCents)}</p>
          <NameLine row={row} onSave={(typed, all) => void save(() => renameRowAction({ rowId, name: typed, all }))} />
        </div>
        {store === null ? null : <SwitchedNotice store={store} onKeep={() => void save(() => keepFilingAction(rowId))} />}
        {split ? <Parts row={row} button={splitButton} onChange={() => setDialog('split')} /> : null}
        {split || row.transfer ? null : (
          <CategoryField
            row={row}
            button={splitButton}
            onPick={(categoryId) => void edit({ categoryId }, { categoryId, waiting: categoryId === null })}
            onSplit={() => setDialog('split')}
          />
        )}
        {split || row.transfer || store === null ? null : (
          <NextTimeField
            row={row}
            store={store}
            onPick={(nextTime) => void save(() => saveNextTimeAction({ rowId, nextTime }), { store: { ...store, nextTime, switchedFrom: null } })}
            onRemember={(sent) => void save(() => form(createRulesFromRowAction({}, sent), (message) => `Saved. ${message}`))}
          />
        )}
        {store === null || row.bill === null ? null : (
          <BillField store={store} bill={row.bill} onPick={(mark) => void save(() => saveBillMarkAction({ rowId, mark }), { bill: mark })} />
        )}
        {row.selfOnly ? null : (
          <>
            <PersonField
              row={row}
              onPick={(personId) => void edit({ personId }, { personId, personName: row.people.find((one) => one.id === personId)?.name ?? null })}
            />
            {split ? null : <KindField row={row} onPick={(kind) => void edit({ kind }, { transfer: kind === 'transfer' })} />}
            <PartOfField
              row={row}
              onPick={(to) => void save(() => savePartAction({ rowId, to }))}
              onNewLoan={(loan, direction) => void save(() => newLoanAction({ rowId, name: loan, direction }))}
            />
          </>
        )}
        <NoteField
          note={row.note}
          onSave={(note) => void edit({ note }, { note: note.trim() })}
          // The panel is gone by the time this one is answered.
          onLeave={(note) => void saveRowAction({ rowId, note }).then((done) => onChanged?.(done.ok ? done : undefined), () => undefined)}
        />
        <p className="text-sm wrap-anywhere text-muted">
          From the bank: {row.bankText}
          {row.filedBy === null ? null : <span className="block">{row.filedBy}</span>}
        </p>
      </>
    );
  }
}

function Footer({ row, said, onUndo, onDelete }: { row: PanelData; said: Said; onUndo: (changeIds: number[]) => void; onDelete: () => void }) {
  const more: ActionMenuItem[] = [
    ...(row.store === null
      ? []
      : [{ label: `Show all from ${row.store.name}`, href: transactionsHref({ range: null, person: null }, { kind: 'store', store: row.store.key }) }]),
    ...(row.canDelete ? [{ label: 'Delete…', danger: true, onSelect: onDelete }] : []),
  ];
  return (
    <div className="flex items-center gap-3">
      <div className="min-w-0 flex-1">
        {/* Always here, so a screen reader hears its words change. */}
        <p role="status" className={said?.kind === 'saved' ? 'text-positive' : 'text-muted'}>
          {said === null ? 'Changes save right away' : said.kind === 'saving' ? 'Saving…' : said.kind === 'saved' ? said.message : ''}
        </p>
        {said?.kind === 'error' ? (
          <p role="alert" className="text-negative">
            {said.message}
          </p>
        ) : null}
      </div>
      {said?.kind === 'saved' && said.changeIds.length > 0 ? (
        <button type="button" onClick={() => onUndo(said.changeIds)} className={buttonClass('text', 'sm', 'shrink-0')}>
          Undo
        </button>
      ) : null}
      {row.selfOnly || more.length === 0 ? null : <ActionMenu label="More" subject={row.name} items={more} />}
    </div>
  );
}

function DeleteDialog({ row, onClose, onDeleted }: { row: PanelData; onClose: () => void; onDeleted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send() {
    setBusy(true);
    const form = new FormData();
    form.set('transactionId', String(row.id));
    const done: ActionState = await deleteTransactionAction(form).catch(() => ({ error: NO_ANSWER }));
    if (done.error === undefined) return onDeleted();
    setBusy(false);
    setError(done.error);
  }
  return (
    <RowDialog dialogId="delete-transaction" title="Delete this transaction?" onClose={onClose} maxWidthClassName="max-w-md">
      <div className="flex flex-col gap-3">
        <p>
          <b className="font-semibold">{row.name}</b>, {money(row.amountCents)}, {row.day}, {row.accountName}.
        </p>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
          <li>It leaves every total: the budget, the reports and Home.</li>
          {row.parts.length > 0 ? <li>Its {row.parts.length} parts go with it.</li> : null}
          {row.links.map((link) => (
            <li key={link.itemId}>
              {link.kind === 'loan' ? `${link.name} no longer counts it as a payment.` : `${link.name}, ${link.detail ?? ''}, is unpaid again.`}
            </li>
          ))}
          {row.imported ? <li>Importing the same statement again leaves it out.</li> : null}
        </ul>
        <p className="text-sm text-muted">This can’t be undone.</p>
        {error === null ? null : (
          <p role="alert" className="text-sm text-negative">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className={buttonClass('secondary')}>
            Cancel
          </button>
          <button type="button" disabled={busy} onClick={() => void send()} className={buttonClass('danger')}>
            {busy ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      </div>
    </RowDialog>
  );
}
