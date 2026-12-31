'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react';
import Link from 'next/link';
import { CategorySelect } from '@/components/transactions/CategorySelect';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureSummary } from '@/components/ui/Disclosure';
import { hintClass, inputClass, labelClass, selectClass, textareaClass } from '@/components/ui/form';
import { itemHref } from '@/lib/item-links';
import { centsToInput, parseAmountToCents } from '@/lib/money';
import { PLACES } from '@/lib/places';
import { effectivePartPerson } from '@/lib/split-person';
import { isLoanRepayment, LOAN_DIRECTION_LABELS, loanPartProblem, type LoanDirection } from '@/lib/warranty/constants';
import { previewRowRuleAction } from './actions';
import type { BillAnswer, PanelData, PanelLink, PanelLoan, PanelPart, PanelStore, PartOf, StoreNextTime } from './row-types';
import { money, SHARED, TRANSFER_HINT } from './words';

/** The panel's fields. Each draws one thing and hands back what was chosen; the panel saves it. */

/** `action` sits at the right end of the label's line. */
function Labelled({ label, action, children }: { label: string; action?: ReactNode; children: (id: string) => ReactNode }) {
  const id = useId();
  const words = (
    <label htmlFor={id} className={labelClass}>
      {label}
    </label>
  );
  return (
    <div className="flex flex-col gap-1">
      {action ? (
        <div className="flex items-center justify-between gap-x-3">
          {words}
          {action}
        </div>
      ) : (
        words
      )}
      {children(id)}
    </div>
  );
}

/** Two or three answers side by side, each one tap. */
function Answers<T>({ label, options, onPick }: { label: string; options: { label: string; value: T; on: boolean }[]; onPick: (value: T) => void }) {
  const id = useId();
  return (
    <div className="flex flex-col items-start gap-1">
      <span id={id} className={labelClass}>
        {label}
      </span>
      <div role="group" aria-labelledby={id} className="flex max-w-full flex-wrap gap-0.5 rounded-md bg-surface-3 p-0.5">
        {options.map((option) => (
          <button
            key={option.label}
            type="button"
            aria-pressed={option.on}
            onClick={() => (option.on ? undefined : onPick(option.value))}
            className={`min-h-11 rounded-sm px-3 py-1 text-left text-sm wrap-anywhere sm:min-h-8 ${
              option.on ? 'bg-surface font-semibold text-ink shadow-flat' : 'font-medium text-muted hover:text-ink'
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

const nameOf = (row: PanelData, categoryId: number | null) =>
  categoryId === null ? 'No category' : (row.categories.find((one) => one.id === categoryId)?.name ?? 'that category');

export function NameLine({ row, onSave }: { row: PanelData; onSave: (name: string, all: boolean) => void }) {
  const [editing, setEditing] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const id = useId();
  const place = (
    <p className="text-sm text-muted">
      {row.day}, {row.accountName}
    </p>
  );
  if (row.selfOnly) return place;

  function close() {
    setEditing(false);
    // The field that had focus is about to go.
    requestAnimationFrame(() => button.current?.focus());
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    onSave(String(form.get('name') ?? ''), form.get('all') === 'on');
    close();
  }
  if (!editing) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        {place}
        <button ref={button} type="button" onClick={() => setEditing(true)} className={buttonClass('text', 'sm', '-mr-2')}>
          Edit name
        </button>
      </div>
    );
  }
  return (
    <form
      onSubmit={save}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        close();
      }}
      className="flex flex-col gap-2.5"
    >
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className={labelClass}>
          Name
        </label>
        {/* A person asked for this field, so the keyboard belongs in it. */}
        <input id={id} name="name" autoFocus maxLength={200} defaultValue={row.name} placeholder={row.bankText} className={inputClass} />
        {row.renamed ? <span className={hintClass}>Leave it empty to show the bank’s name again.</span> : null}
      </div>
      {row.store === null ? null : (
        <label className="flex min-h-11 items-center gap-2.5 text-sm sm:min-h-0">
          <input type="checkbox" name="all" />
          For everything from {row.store.name}, now and later
        </label>
      )}
      <div className="flex gap-2">
        <button type="submit" className={buttonClass('secondary', 'sm')}>
          Save name
        </button>
        <button type="button" onClick={close} className={buttonClass('text', 'sm')}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function SwitchedNotice({ store, onKeep }: { store: PanelStore; onKeep: () => void }) {
  if (store.switchedFrom === null) return null;
  return (
    <div className="flex flex-col items-start gap-2 rounded-md bg-warning-soft px-3.5 py-2.5 text-sm text-warning-soft-fg">
      <p>You filed {store.name} under more than one category, so it asks from now on.</p>
      <button type="button" onClick={onKeep} className={buttonClass('secondary', 'sm')}>
        Keep filing as {store.switchedFrom.name}
      </button>
    </div>
  );
}

/** What a part is: a loan, what a payment on one was spent on, a category, or what its transaction is filed under. */
function partName(row: PanelData, part: PanelPart): string {
  const own = part.categoryId ?? (row.waiting ? null : row.categoryId);
  if (part.loan === null) return own === null ? 'Needs a category' : nameOf(row, own);
  return part.categoryId === null ? part.loan : `${part.loan}, ${nameOf(row, part.categoryId)}`;
}

export function Parts({ row, button, onChange }: { row: PanelData; button: Ref<HTMLButtonElement>; onChange: () => void }) {
  return (
    <div className="flex flex-col gap-1">
      <h3 className={labelClass}>{row.selfOnly ? 'Your part' : 'Split into parts'}</h3>
      <ul className="text-sm">
        {row.parts.map((part) => {
          const person = effectivePartPerson(part, row.personId);
          const who = row.people.find((one) => one.id === person)?.name;
          return (
            <li key={part.id} className="flex items-baseline gap-3 border-t border-line py-1.5 first:border-t-0">
              <span className="min-w-0 flex-1 wrap-anywhere">
                {partName(row, part)}
                {part.personSet && !row.selfOnly ? <span className="text-muted">, {who ?? SHARED}</span> : null}
                {part.note ? <span className="block text-xs text-muted">{part.note}</span> : null}
              </span>
              <span className="tabnum shrink-0">{money(part.amountCents)}</span>
            </li>
          );
        })}
      </ul>
      {row.selfOnly ? null : (
        <button ref={button} type="button" onClick={onChange} className={buttonClass('secondary', 'sm', 'self-start')}>
          Change the split…
        </button>
      )}
    </div>
  );
}

export function CategoryField({
  row,
  button,
  onPick,
  onSplit,
}: {
  row: PanelData;
  button: Ref<HTMLButtonElement>;
  onPick: (categoryId: number | null) => void;
  onSplit: () => void;
}) {
  const { waiting, categoryId, restCents } = row;
  // Nothing to share out, not theirs to share out, or its parts are listed above with a button of their own.
  const canSplit = !row.selfOnly && row.amountCents !== 0 && !row.divided;
  const rest = restCents === null ? null : money(Math.abs(restCents));
  return (
    <Labelled
      label="Category"
      action={
        canSplit ? (
          <button ref={button} type="button" onClick={onSplit} className={buttonClass('text', 'sm', '-mr-2')}>
            Split…
          </button>
        ) : null
      }
    >
      {(id) => (
        <>
          <CategorySelect
            id={id}
            categories={row.categories}
            value={waiting ? null : categoryId}
            empty={waiting ? 'Needs a category' : 'No category'}
            onPick={(picked) => (waiting && picked === null ? undefined : onPick(picked))}
            className={`field-control ${waiting ? 'field-control--need' : ''}`}
          />
          {waiting && categoryId !== null ? (
            <span className="flex flex-wrap items-center gap-x-2 text-sm text-muted">
              Suggested: {nameOf(row, categoryId)}
              <button type="button" onClick={() => onPick(categoryId)} className={buttonClass('text', 'sm')}>
                Use it
              </button>
            </span>
          ) : null}
          {rest === null ? null : (
            <span className={hintClass}>
              {/* Somebody who does not see the loan below is told here where the difference is. */}
              {row.divided ? `For ${rest} of it.` : row.selfOnly ? `For the other ${rest}, after ${row.partly}.` : `For the other ${rest}.`}
            </span>
          )}
        </>
      )}
    </Labelled>
  );
}

export function NextTimeField({
  row,
  store,
  onPick,
  onRemember,
}: {
  row: PanelData;
  store: PanelStore;
  onPick: (nextTime: Exclude<StoreNextTime, { mode: 'unset' }>) => void;
  onRemember: (form: FormData) => void;
}) {
  const { nextTime } = store;
  // What it files under now, then what this purchase is filed under, when that is another one.
  const files = nextTime.mode === 'file' ? [nextTime.categoryId] : [];
  const own = row.waiting ? undefined : row.categories.find((one) => one.id === row.categoryId && !one.isArchived);
  if (own !== undefined && !files.includes(own.id)) files.push(own.id);
  return (
    <div className="flex flex-col gap-1.5">
      <Answers
        label={`Next time, for ${store.name}`}
        options={[
          ...files.map((categoryId) => ({
            label: `File as ${nameOf(row, categoryId)}`,
            value: { mode: 'file' as const, categoryId },
            on: nextTime.mode === 'file' && nextTime.categoryId === categoryId,
          })),
          { label: 'Ask me', value: { mode: 'ask' as const }, on: nextTime.mode === 'ask' },
        ]}
        onPick={onPick}
      />
      {nextTime.mode === 'unset' ? (
        <span className={hintClass}>{row.waiting ? 'Not decided yet. Picking a category decides it.' : 'Not decided yet.'}</span>
      ) : null}
      <MoreOptions row={row} store={store} onRemember={onRemember} />
    </div>
  );
}

/** About the store, not this purchase: does it come back, so that it belongs under Bills? */
export function BillField({ store, bill, onPick }: { store: PanelStore; bill: BillAnswer | 'unset'; onPick: (mark: BillAnswer) => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Answers
        label={`Is ${store.name} a bill?`}
        options={[
          { label: 'Yes, it comes back', value: 'recurring' as const, on: bill === 'recurring' },
          { label: 'Not a bill', value: 'not_recurring' as const, on: bill === 'not_recurring' },
        ]}
        onPick={onPick}
      />
      {bill === 'unset' ? <span className={hintClass}>Not decided yet. The same charge every month counts by itself.</span> : null}
    </div>
  );
}

/** Only about this amount, and the person: what the two answers above cannot say. */
function MoreOptions({ row, store, onRemember }: { row: PanelData; store: PanelStore; onRemember: (form: FormData) => void }) {
  const [open, setOpen] = useState(false);
  const [aboutOnly, setAboutOnly] = useState(false);
  const [person, setPerson] = useState('');
  const [reach, setReach] = useState('');
  const id = useId();
  const asks = store.nextTime.mode === 'ask';
  // A store that asks files nothing by itself, whatever the amount.
  const categoryId = asks || row.waiting ? null : row.categoryId;
  const { minCents, maxCents } = row.about;
  const ready = person !== '' || (aboutOnly && categoryId !== null);

  const fields = new URLSearchParams({
    normalizedMerchant: store.merchant,
    amountMin: aboutOnly ? centsToInput(minCents) : '',
    amountMax: aboutOnly ? centsToInput(maxCents) : '',
    categoryId: categoryId === null ? '' : String(categoryId),
    person,
  }).toString();

  // It changes purchases already filed too, so it says how many before anything is pressed.
  useEffect(() => {
    if (!open || !ready) return;
    let gone = false;
    void previewRowRuleAction({}, asForm(fields)).then(
      (read) => (gone ? undefined : setReach(read.message ?? read.error ?? '')),
      () => undefined,
    );
    return () => {
      gone = true;
    };
  }, [open, ready, fields]);

  return (
    <details className="group/disclosure text-sm" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <DisclosureSummary className="min-h-11 sm:min-h-0">More options</DisclosureSummary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onRemember(asForm(fields));
        }}
        className="flex flex-col gap-2.5 pt-2"
      >
        <label className="flex min-h-11 items-center gap-2.5 sm:min-h-0">
          <input type="checkbox" checked={aboutOnly} onChange={(event) => setAboutOnly(event.target.checked)} />
          <span>
            Only when the amount is about this much
            <span className="block text-xs text-muted">
              {money(minCents)} to {money(maxCents)}
            </span>
          </span>
        </label>
        <div className="flex flex-col gap-1">
          <label htmlFor={id} className={labelClass}>
            Also set the person to
          </label>
          <select id={id} value={person} onChange={(event) => setPerson(event.target.value)} className={selectClass}>
            <option value="">Leave it as it is</option>
            <option value="household">{SHARED}</option>
            {row.people.map((one) => (
              <option key={one.id} value={one.id}>
                {one.name}
              </option>
            ))}
          </select>
        </div>
        <p role="status" className={hintClass}>
          {ready ? `${categoryId === null ? '' : `Files as ${nameOf(row, categoryId)}. `}${reach}` : ''}
        </p>
        <button type="submit" disabled={!ready} className={buttonClass('secondary', 'sm', 'self-start')}>
          Remember this
        </button>
      </form>
    </details>
  );
}

function asForm(fields: string): FormData {
  const form = new FormData();
  for (const [key, value] of new URLSearchParams(fields)) form.set(key, value);
  return form;
}

export function PersonField({ row, onPick }: { row: PanelData; onPick: (personId: number | null) => void }) {
  const { personId, people } = row;
  return (
    <Labelled label="Person">
      {(id) => (
        <select
          id={id}
          value={personId ?? ''}
          onChange={(event) => onPick(event.target.value === '' ? null : Number(event.target.value))}
          className={selectClass}
        >
          <option value="">{SHARED}</option>
          {/* Somebody who has left the household still owns what they bought. */}
          {personId !== null && !people.some((one) => one.id === personId) ? <option value={personId}>{row.personName}</option> : null}
          {people.map((one) => (
            <option key={one.id} value={one.id}>
              {one.name}
            </option>
          ))}
        </select>
      )}
    </Labelled>
  );
}

export function KindField({ row, onPick }: { row: PanelData; onPick: (kind: 'spending' | 'transfer') => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Answers
        label="Kind"
        options={[
          { label: row.amountCents > 0 ? 'Money in' : 'Spending', value: 'spending' as const, on: !row.transfer },
          { label: 'Transfer', value: 'transfer' as const, on: row.transfer },
        ]}
        onPick={onPick}
      />
      {row.transfer ? <span className={hintClass}>{TRANSFER_HINT}</span> : null}
    </div>
  );
}

/** Can only some of it be on a loan? A split says how much in its own dialog, and a transfer has no parts. */
const canBeInPart = (row: PanelData) => !row.divided && !row.transfer && Math.abs(row.amountCents) > 1;

/** Brings what just opened into view, buttons and all: focus brings only a field, and a phone's foot can cover the rest. */
function useIntoView<T extends Element>(again?: unknown) {
  const place = useRef<T | null>(null);
  useEffect(() => {
    // Braces: newer browsers answer with a promise, which an effect may not return.
    place.current?.scrollIntoView?.({ block: 'nearest' });
  }, [again]);
  return place;
}

/** Only some of a transaction on a loan. The whole of it is typed as an amount too, and is a link of the whole again. */
function HowMuch({ start, row, onSave, onClose }: { start: number | null; row: PanelData; onSave: (cents: number) => Promise<boolean>; onClose: () => void }) {
  const whole = Math.abs(row.amountCents);
  const [typed, setTyped] = useState(() => centsToInput(start ?? undefined));
  const [problem, setProblem] = useState<string | null>(null);
  const field = useRef<HTMLInputElement | null>(null);
  const form = useIntoView<HTMLFormElement>(problem);
  const problemId = useId();

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cents = parseAmountToCents(typed);
    const wrong = loanPartProblem(cents, whole);
    setProblem(wrong);
    if (cents === null || wrong !== null) return field.current?.focus();
    // A refusal is said at the foot, and what was typed stays to be put right.
    if (await onSave(cents)) onClose();
  }
  return (
    <form
      ref={form}
      onSubmit={(event) => void save(event)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        onClose();
      }}
      className="flex scroll-mb-4 flex-col gap-2.5 pb-1.5"
    >
      <Labelled label="How much of it">
        {(id) => (
          <>
            {/* A person asked for this field, so the keyboard belongs in it. */}
            <input
              ref={field}
              id={id}
              autoFocus
              inputMode="decimal"
              placeholder="0.00"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              aria-invalid={problem !== null || undefined}
              aria-describedby={problem === null ? undefined : problemId}
              className={`${inputClass} tabnum`}
            />
            {problem === null ? null : (
              <span id={problemId} role="alert" className="text-sm text-negative">
                {problem}
              </span>
            )}
          </>
        )}
      </Labelled>
      <div className="flex gap-2">
        <button type="submit" className={buttonClass('secondary', 'sm')}>
          Save
        </button>
        <button type="button" onClick={onClose} className={buttonClass('text', 'sm')}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * Whether a loan asks before it takes all of a transaction: money that came in can be pay with something
 * paid back in it, and nobody pays back more than is owed. Exactly what is owed speaks for itself.
 */
function asksHowMuch(row: PanelData, { direction, owingCents }: PanelLoan): boolean {
  const whole = Math.abs(row.amountCents);
  if (!canBeInPart(row) || !isLoanRepayment(direction, row.amountCents) || owingCents === whole) return false;
  return row.amountCents > 0 || (owingCents !== null && whole > owingCents);
}

/** That question. Everything else here saves at once, so it says that this has not. */
function AllOrPart({ loan, row, onSave, onClose }: { loan: PanelLoan; row: PanelData; onSave: (cents?: number) => Promise<boolean>; onClose: () => void }) {
  const [part, setPart] = useState(false);
  const place = useIntoView<HTMLDivElement>();
  const whole = Math.abs(row.amountCents);
  const owed = loan.owingCents !== null && loan.owingCents < whole ? loan.owingCents : null;
  return (
    <div ref={place} className="flex scroll-mb-4 flex-col gap-2.5 pl-3">
      <div className="flex flex-col gap-1.5">
        <Answers
          label={`Is all ${money(whole)} for ${loan.name}?`}
          options={[
            { label: 'All of it', value: false, on: false },
            { label: 'Only part…', value: true, on: part },
          ]}
          onPick={(only) => (only ? setPart(true) : void onSave().then((saved) => (saved ? onClose() : undefined)))}
        />
        <span className={hintClass}>
          {owed === null ? '' : `${loan.direction === 'lent' ? 'They owe' : 'You owe'} ${money(owed)}. `}Not saved until you answer.
        </span>
      </div>
      {part ? <HowMuch start={owed === 0 ? null : owed} row={row} onSave={onSave} onClose={onClose} /> : null}
    </div>
  );
}

/** One loan or bill the transaction is on, how much of it counts there, and the way to change that, unless it is about to move. */
function LinkLine({ link, row, moving, onPick }: { link: PanelLink; row: PanelData; moving: boolean; onPick: (to: PartOf) => Promise<boolean> }) {
  const [asking, setAsking] = useState(false);
  // "Only part…" and "Change…" are two buttons, and one takes over from the other when the answer
  // arrives. Whoever had the focus passes it on.
  const hadFocus = useRef(false);
  const button = useCallback((node: HTMLButtonElement) => {
    if (hadFocus.current) node.focus();
    return () => {
      hadFocus.current = document.activeElement === node;
    };
  }, []);
  const whole = Math.abs(row.amountCents);
  const partly = link.cents !== whole;
  // Next to a second one, from before a transaction was on one loan at a time, all of it would still count there.
  const canChange = link.kind === 'loan' && canBeInPart(row) && row.links.length === 1 && !moving;
  const what = row.parts.find((part) => part.loanItemId === link.itemId && part.categoryId !== null)?.categoryId ?? null;
  const change = (label: string, name?: string) =>
    canChange && !asking ? (
      <button ref={button} type="button" aria-label={name} onClick={() => setAsking(true)} className={buttonClass('text', 'sm', partly ? '' : '-my-1')}>
        {label}
      </button>
    ) : null;
  return (
    <li className="flex flex-col">
      <div className="flex items-center gap-1 text-sm">
        <span className="min-w-0 flex-1 wrap-anywhere">
          <Link href={itemHref(link.itemId)} className="text-accent-text hover:underline">
            {link.name}
          </Link>
          {link.detail === null ? null : <span className="text-muted">, {link.detail}</span>}
          {partly ? (
            <span className="tabnum text-muted">
              , {money(link.cents)} of {money(whole)}
            </span>
          ) : null}
          {partly && !row.divided && what !== null ? <span className="block text-xs text-muted">Filed as {nameOf(row, what)}</span> : null}
        </span>
        {partly ? change('Change…', `Change how much is on ${link.name}`) : null}
        <button
          type="button"
          aria-label={`Unlink from ${link.name}`}
          onClick={() => void onPick({ kind: 'unlink', itemId: link.itemId })}
          className={buttonClass('text', 'sm', '-mr-2')}
        >
          Unlink
        </button>
      </div>
      {link.kind === 'bill' || partly ? null : (
        <span className="flex flex-wrap items-center gap-x-2 text-sm text-muted">
          Counts the whole {money(whole)}.{change('Only part…')}
        </span>
      )}
      {asking && !moving ? (
        <HowMuch
          start={partly ? link.cents : link.owedCents}
          row={row}
          onSave={(amountCents) => onPick({ kind: 'loan', itemId: link.itemId, amountCents })}
          onClose={() => {
            // The field that had focus is about to go.
            hadFocus.current = true;
            setAsking(false);
          }}
        />
      ) : null}
    </li>
  );
}

export function PartOfField({
  row,
  onPick,
  onNewLoan,
}: {
  row: PanelData;
  /** Whether it was saved. */
  onPick: (to: PartOf) => Promise<boolean>;
  onNewLoan: (name: string, direction: LoanDirection) => void;
}) {
  const [starting, setStarting] = useState<'choose' | 'loan' | null>(null);
  /** The loan that was picked and first asks how much of it. */
  const [asking, setAsking] = useState<number | null>(null);
  // Its buttons go with the answer. Whoever had the keyboard there goes on at what is left.
  const place = useRef<HTMLElement | null>(null);
  const wasAsking = useRef(false);
  useEffect(() => {
    if (wasAsking.current && asking === null && document.activeElement === document.body) place.current?.focus();
    wasAsking.current = asking !== null;
  }, [asking]);
  // Money that came in pays no bill and buys nothing, but it can be a loan.
  const fresh = row.amountCents > 0 ? 'loan' : 'choose';
  const linked = row.links.length > 0;
  // It is part of something now, so nothing is being started; an Undo finds the list closed.
  if (linked && starting !== null) setStarting(null);

  // What pays a bill pays nothing else. What pays a loan in full can move to another one; by its parts, the split says which.
  const taken = row.links.some((link) => link.kind === 'bill' || link.cents !== Math.abs(row.amountCents));
  const loans = taken ? [] : row.loans.filter((loan) => !row.links.some((link) => link.itemId === loan.id));
  const loanOptions = loans.map((loan) => (
    <option key={loan.id} value={`loan:${loan.id}`}>
      {loan.name}
    </option>
  ));
  // Made a transfer meanwhile, it has no parts to ask about.
  const asked = canBeInPart(row) ? loans.find((loan) => loan.id === asking) : undefined;
  const question =
    asked === undefined ? null : (
      <AllOrPart
        key={asked.id}
        loan={asked}
        row={row}
        onSave={(amountCents) => onPick({ kind: 'loan', itemId: asked.id, ...(amountCents === undefined ? {} : { amountCents }) })}
        onClose={() => setAsking(null)}
      />
    );

  function pick(value: string) {
    setStarting(value === 'new' ? fresh : null);
    const [kind, itemId, installmentId] = value.split(':');
    const loan = kind === 'loan' ? loans.find((one) => one.id === Number(itemId)) : undefined;
    const asks = loan !== undefined && asksHowMuch(row, loan);
    setAsking(asks ? loan.id : null);
    if (loan !== undefined && !asks) void onPick({ kind: 'loan', itemId: loan.id });
    if (kind === 'bill') void onPick({ kind, itemId: Number(itemId), installmentId: Number(installmentId) });
  }
  if (linked) {
    return (
      <div className="flex flex-col gap-1">
        <h3 ref={(node) => void (place.current = node)} tabIndex={-1} className={`${labelClass} outline-none`}>
          Part of
        </h3>
        <ul>
          {row.links.map((link) => (
            <LinkLine key={`${link.kind}-${link.itemId}`} link={link} row={row} moving={asked !== undefined} onPick={onPick} />
          ))}
        </ul>
        {loans.length === 0 ? null : (
          <Labelled label="Move to another loan">
            {(id) => (
              <select id={id} value={asked === undefined ? '' : `loan:${asked.id}`} onChange={(event) => pick(event.target.value)} className={selectClass}>
                <option value="">Pick a loan</option>
                {loanOptions}
              </select>
            )}
          </Labelled>
        )}
        {question}
      </div>
    );
  }
  return (
    <>
      <Labelled label="Part of a bill or loan">
        {(id) => (
          <select
            ref={(node) => void (place.current = node)}
            id={id}
            value={starting !== null ? 'new' : asked === undefined ? '' : `loan:${asked.id}`}
            onChange={(event) => pick(event.target.value)}
            className={selectClass}
          >
            <option value="">None</option>
            {row.dues.length === 0 ? null : (
              <optgroup label="Bills">
                {row.dues.map((due) => (
                  <option key={due.installmentId} value={`bill:${due.itemId}:${due.installmentId}`}>
                    {due.label}
                  </option>
                ))}
              </optgroup>
            )}
            {loans.length === 0 ? null : <optgroup label="Loans">{loanOptions}</optgroup>}
            <option value="new">{fresh === 'loan' ? 'New loan…' : 'New bill, loan or warranty…'}</option>
          </select>
        )}
      </Labelled>
      {question}
      {starting === 'choose' ? (
        <div role="group" aria-label="Start a new one from this transaction" className="flex flex-wrap items-center gap-2 pl-3">
          <Link href={newItemHref('bill', row.id)} className={buttonClass('secondary', 'sm')}>
            Bill
          </Link>
          {/* Asked here: this transaction is the loan's first entry, which the page for a new loan cannot make it. */}
          <button type="button" onClick={() => setStarting('loan')} className={buttonClass('secondary', 'sm')}>
            Loan
          </button>
          <Link href={newItemHref('warranty', row.id)} className={buttonClass('secondary', 'sm')}>
            Warranty
          </Link>
        </div>
      ) : null}
      {starting === 'loan' ? <NewLoan row={row} onCancel={() => setStarting(null)} onSave={onNewLoan} /> : null}
    </>
  );
}

const newItemHref = (kind: 'bill' | 'warranty', rowId: number) => `${PLACES.bills.href}/new?kind=${kind}&transactionId=${rowId}`;

function NewLoan({ row, onCancel, onSave }: { row: PanelData; onCancel: () => void; onSave: (name: string, direction: LoanDirection) => void }) {
  // Money that came in cannot be the first thing we lent. Money that went out most likely is.
  const directions: LoanDirection[] = row.amountCents > 0 ? ['owed'] : ['lent', 'owed'];
  const [direction, setDirection] = useState(directions[0] as LoanDirection);
  const place = useIntoView<HTMLFormElement>();
  return (
    <form
      ref={place}
      onSubmit={(event) => {
        event.preventDefault();
        onSave(String(new FormData(event.currentTarget).get('name') ?? ''), direction);
      }}
      className="flex scroll-mb-4 flex-col gap-2.5 pl-3"
    >
      <Labelled label="Name of the loan">
        {(id) => <input id={id} name="name" required maxLength={80} autoFocus className={inputClass} />}
      </Labelled>
      <Answers
        label="Who owes"
        options={directions.map((one) => ({ label: LOAN_DIRECTION_LABELS[one], value: one, on: one === direction }))}
        onPick={setDirection}
      />
      <div className="flex gap-2">
        <button type="submit" className={buttonClass('secondary', 'sm')}>
          Start this loan
        </button>
        <button type="button" onClick={onCancel} className={buttonClass('text', 'sm')}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Saves on leaving the field, and when the panel goes away with words still in it. */
export function NoteField({ note, onSave, onLeave }: { note: string; onSave: (note: string) => void; onLeave: (note: string) => void }) {
  const [draft, setDraft] = useState(note);
  const [known, setKnown] = useState(note);
  if (known !== note) {
    // Saved, or undone: follow it, unless more was typed since.
    setKnown(note);
    if (draft.trim() === known.trim()) setDraft(note);
  }
  const changed = draft.trim() !== note.trim();
  const leave = useRef<() => void>(() => {});
  useEffect(() => {
    leave.current = () => {
      if (changed) onLeave(draft);
    };
  });
  useEffect(() => () => leave.current(), []);

  return (
    <Labelled label="Note">
      {(id) => (
        <textarea
          id={id}
          rows={2}
          maxLength={500}
          value={draft}
          placeholder="Add a note"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => (changed ? onSave(draft) : undefined)}
          className={textareaClass}
        />
      )}
    </Labelled>
  );
}
