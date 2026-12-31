'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ActionMenu, type ActionMenuItem } from '@/components/ui/ActionMenu';
import { buttonClass } from '@/components/ui/Button';
import { DetailPanel } from '@/components/ui/DetailPanel';
import { RowDialog } from '@/components/ui/RowDialog';
import { SplitDialog } from '@/components/transactions/SplitDialog';
import { itemHref } from '@/lib/item-links';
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
  /** Who was picked for it in the list and is not saved yet. Shown here, and saved with the first answer given. */
  person?: number | null;
  /** Another person was saved here, so the list's pick is over; or that was undone, and this is the pick again. */
  onPerson?: (person: number | null | undefined) => void;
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

type Said = { kind: 'saving' } | { kind: 'saved'; message: string; changeIds: number[]; loanId?: number } | { kind: 'error'; message: string } | null;

function Panel({ rowId, title, onClose, onChanged, onDeleted, version, undone, person, onPerson }: TransactionPanelProps) {
  const [row, setRow] = useState<PanelData | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [said, setSaid] = useState<Said>(null);
  const [dialog, setDialog] = useState<'split' | 'delete' | null>(null);
  // Only the newest answer is shown when two overlap. A save always gets its answer shown, also when
  // the row is read again meanwhile; what was read before a save is out of date after it.
  const reads = useRef(0);
  const saves = useRef(0);

  const load = useCallback(async () => {
    const mine = ++reads.current;
    const since = saves.current;
    const loaded = await loadPanelAction(rowId).catch(() => ({ error: 'Could not load this one. The app may be busy.' }));
    if (mine !== reads.current || since !== saves.current) return;
    if ('error' in loaded) setFailed(loaded.error);
    else {
      setFailed(null);
      setRow(loaded.row);
    }
  }, [rowId]);
  useEffect(() => void load(), [load, version]);

  // Splitting takes away the very button it was opened with; the keyboard goes on at the one in its place.
  const splitButton = useRef<HTMLButtonElement | null>(null);
  const split = row === null ? null : row.divided;
  const wasSplit = useRef(split);
  useEffect(() => {
    if (wasSplit.current !== null && wasSplit.current !== split && document.activeElement === document.body) splitButton.current?.focus();
    wasSplit.current = split;
  }, [split]);

  // The list's pick stands in for the person until one is saved here. Another pick there counts again.
  const [replaced, setReplaced] = useState(false);
  const [picked, setPicked] = useState(person);
  if (picked !== person) {
    setPicked(person);
    setReplaced(false);
  }
  const drafted = row?.waiting === true && !row.selfOnly && !replaced ? person : undefined;
  const nameOf = (personId: number | null) => row?.people.find((one) => one.id === personId)?.name ?? null;
  const asPerson = (personId: number | null) => ({ personId, personName: nameOf(personId) });
  const withPerson = drafted === undefined ? {} : { personId: drafted };
  const shown = row === null || drafted === undefined ? row : { ...row, ...asPerson(drafted) };
  /** The save that took the place of the list's pick, for its Undo. */
  const tookOver = useRef<{ changeIds: readonly number[]; person: number | null } | null>(null);

  /** Shows the choice at once, saves it, and puts the old one back if it was refused. Gives the changes it made, or null. */
  async function save(send: () => Promise<RowSaved>, choice: Partial<PanelData> = {}): Promise<readonly number[] | null> {
    const mine = ++saves.current;
    const before = row;
    setRow((now) => (now === null ? null : { ...now, ...choice }));
    setSaid({ kind: 'saving' });
    const done = await send().catch(() => ({ ok: false as const, error: NO_ANSWER }));
    if (done.ok) onChanged?.(done, before);
    if (mine !== saves.current) return done.ok ? done.changeIds : null;
    if (!done.ok) {
      setRow(before);
      setSaid({ kind: 'error', message: done.error });
      return null;
    }
    if (done.row !== null) setRow(done.row);
    setSaid({ kind: 'saved', message: done.message, changeIds: done.changeIds, loanId: done.loanId });
    return done.changeIds;
  }
  const edit = (change: Omit<RowEditInput, 'rowId'>, choice: Partial<PanelData>) => save(() => saveRowAction({ rowId, ...change }), choice);

  async function pickPerson(personId: number | null) {
    setReplaced(drafted !== undefined);
    const changeIds = await edit({ personId }, asPerson(personId));
    if (changeIds === null) setReplaced(false);
    else if (drafted !== undefined) {
      tookOver.current = { changeIds, person: drafted };
      onPerson?.(undefined);
    }
  }

  async function undo(changeIds: number[]) {
    const from = tookOver.current;
    const done = await save(() => undoAction({ changeIds, rowId }));
    if (done !== null && from !== null && changeIds.some((id) => from.changeIds.includes(id))) onPerson?.(from.person);
  }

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
        onUndo={(changeIds) => void undo(changeIds)}
        onDelete={() => setDialog('delete')}
      />
    );
  return (
    <>
      <DetailPanel open title={name} onClose={onClose} footer={footer}>
        {shown === null ? (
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
          fields(shown)
        )}
      </DetailPanel>
      {shown !== null && dialog === 'split' ? (
        <SplitDialog
          target={{ id: shown.id, merchant: shown.name, date: shown.day, amountCents: shown.amountCents, personName: shown.personName }}
          // A part that follows its transaction shows the category it has from it.
          existing={shown.parts.map((part) =>
            part.categoryId === null && part.loan === null && !shown.waiting ? { ...part, categoryId: shown.categoryId } : part,
          )}
          categories={shown.categories}
          loans={shown.loans}
          people={shown.people}
          action={(sent) => {
            if (drafted !== undefined) sent.set('personId', drafted === null ? 'household' : String(drafted));
            void save(() => form(saveSplitsAction({}, sent)));
          }}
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
    // Its own category says something: it has no parts, or what is left beside them follows it.
    const filed = !row.transfer && (row.parts.length === 0 || row.restCents !== null);
    return (
      <>
        <div className="flex flex-col gap-0.5">
          <p className="tabnum text-3xl font-bold tracking-tight">{money(row.amountCents)}</p>
          <NameLine row={row} onSave={(typed, all) => void save(() => renameRowAction({ rowId, name: typed, all }))} />
        </div>
        {store === null ? null : <SwitchedNotice store={store} onKeep={() => void save(() => keepFilingAction(rowId))} />}
        {row.divided ? <Parts row={row} button={splitButton} onChange={() => setDialog('split')} /> : null}
        {!filed ? null : (
          <CategoryField
            row={row}
            button={splitButton}
            onPick={(categoryId) =>
              void (categoryId === null
                ? edit({ categoryId }, { categoryId, waiting: true })
                : edit({ categoryId, ...withPerson }, { categoryId, waiting: false, personId: row.personId, personName: row.personName }))
            }
            onSplit={() => setDialog('split')}
          />
        )}
        {!filed || store === null ? null : (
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
              onPick={(personId) => void pickPerson(personId)}
            />
            {row.parts.length > 0 ? null : <KindField row={row} onPick={(kind) => void edit({ kind, ...withPerson }, { transfer: kind === 'transfer' })} />}
            <PartOfField
              row={row}
              onPick={async (to) => (await save(() => savePartAction({ rowId, to, ...(to.kind === 'loan' ? withPerson : {}) }))) !== null}
              onNewLoan={(loan, direction) => void save(() => newLoanAction({ rowId, name: loan, direction, ...withPerson }))}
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
  const words = useRef<HTMLDivElement | null>(null);
  const more: ActionMenuItem[] = [
    ...(row.store === null
      ? []
      : [{ label: `Show all from ${row.store.name}`, href: transactionsHref({ range: null, person: null }, { kind: 'store', store: row.store.key }) }]),
    ...(row.canDelete ? [{ label: 'Delete…', danger: true, onSelect: onDelete }] : []),
  ];
  return (
    <div className="flex items-center gap-3">
      <div ref={words} tabIndex={-1} className="min-w-0 flex-1 outline-none">
        {/* Always here, so a screen reader hears its words change. */}
        <p role="status" className={said?.kind === 'saved' ? 'text-positive' : 'text-muted'}>
          {said === null ? 'Changes save right away' : said.kind === 'saving' ? 'Saving…' : said.kind === 'saved' ? said.message : ''}
        </p>
        {said?.kind === 'error' ? (
          <p role="alert" className="text-negative">
            {said.message}
          </p>
        ) : null}
        {said?.kind === 'saved' && said.loanId !== undefined ? (
          <Link href={itemHref(said.loanId)} className={buttonClass('text', 'sm', '-ml-2')}>
            Open the loan
          </Link>
        ) : null}
      </div>
      {said?.kind === 'saved' && said.changeIds.length > 0 ? (
        <button
          type="button"
          onClick={() => {
            // It goes away with the press; the keyboard stays at the words that say what came of it.
            words.current?.focus();
            onUndo(said.changeIds);
          }}
          className={buttonClass('text', 'sm', 'shrink-0')}
        >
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
          {row.divided ? <li>Its {row.parts.length} parts go with it.</li> : null}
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
