'use client';

import { useEffect, useState } from 'react';
import { Field, hintClass, inputClass, labelClass, selectClass } from '@/components/ui/form';
import type { CategoryRecord } from '@/lib/categories';
import type { MatchType, RuleKind } from '@/lib/categorize/rules';
import { categoryOptionGroups } from '@/lib/category-order';
import { FormDialog } from '../row-actions';
import { countRuleRowsAction, deleteRuleAction, previewRerunAllAction, rerunAllAction, saveRuleAction } from './actions';
import type { EditableRule, StoreLine } from './lines';
import { setStoreNextTimeAction } from './store-actions';
import { amountField, MATCHES, takesAmounts, takesWholeWord, WRITTEN_KINDS, type WrittenKind } from './words';

export interface PersonChoice {
  id: number;
  name: string;
  isActive: boolean;
}

interface DialogProps {
  onClose: () => void;
  onDone: (message: string, undo?: string) => void;
}

const transactionsWord = (count: number) => `${count} ${count === 1 ? 'transaction' : 'transactions'}`;

/** What a rule did, asked of the server when its dialog opens. null until the answer is there, and for a rule with nothing to count. */
function useRuleRows(rule: EditableRule | null): { undoes: number; sendsBack: number } | null {
  const [rows, setRows] = useState<{ undoes: number; sendsBack: number } | null>(null);
  const id = rule?.id ?? null;
  useEffect(() => {
    if (id === null) return;
    let open = true;
    countRuleRowsAction(id).then(
      (counted) => {
        if (open) setRows(counted);
      },
      // Without a count the tick is not offered; the dialog still does its first job.
      () => undefined,
    );
    return () => {
      open = false;
    };
  }, [id]);
  return rows;
}

function Tick({ name, label, hint }: { name: string; label: string; hint: string }) {
  return (
    <div>
      <label className="flex min-h-11 items-center gap-2.5 text-ink">
        <input type="checkbox" name={name} value="1" aria-describedby={`${name}-hint`} />
        {label}
      </label>
      <p id={`${name}-hint`} className={hintClass}>
        {hint}
      </p>
    </div>
  );
}

/** Live categories, then the one a rule holds when it is archived: shown, and not to be picked. */
function CategoryOptions({ categories, current }: { categories: CategoryRecord[]; current: number | null }) {
  return categoryOptionGroups(categories, { kind: 'assign', current }).map((group) => {
    const options = group.options.map((option) => (
      <option key={option.id} value={option.id} disabled={option.disabled}>
        {option.label}
      </option>
    ));
    return group.label === null ? (
      options
    ) : (
      <optgroup key={group.label} label={group.label}>
        {options}
      </optgroup>
    );
  });
}

/** One store: what it does next time, and with a tick what is still open from before. */
export function EditStore({ line, categories, onClose, onDone }: DialogProps & { line: StoreLine; categories: CategoryRecord[] }) {
  const { rule } = line;
  const holds = rule === null || rule.ruleKind === 'always_ask' ? 'ask' : String(rule.categoryId);
  const [choice, setChoice] = useState(holds);
  const rows = useRuleRows(rule);
  return (
    <FormDialog
      dialogId="edit-store"
      title={`Edit ${line.name}`}
      description={rule?.off ? 'Saving turns it on again.' : undefined}
      action={setStoreNextTimeAction}
      fields={{ merchant: line.merchant }}
      onClose={onClose}
      onDone={onDone}
    >
      <Field label="Next time">
        <select name="nextTime" value={choice} onChange={(event) => setChoice(event.target.value)} className={selectClass}>
          <option value="ask">Ask me</option>
          <CategoryOptions categories={categories} current={rule?.categoryId ?? null} />
        </select>
      </Field>
      {choice !== 'ask' ? (
        <Tick key="file" name="past" label="Also file past transactions" hint="Only those still waiting or suggested. What you filed yourself stays." />
      ) : rows !== null && rows.sendsBack > 0 ? (
        <Tick key="ask" name="past" label={`Also send ${rows.sendsBack} back to Review`} hint="They were filed or suggested for you, not by you." />
      ) : null}
    </FormDialog>
  );
}

/** Any rule but a store's Next time. A new one asks first what it should do, and shows only what that needs. */
export function RuleForm({
  rule,
  categories,
  people,
  onClose,
  onDone,
}: DialogProps & { rule: EditableRule | null; categories: CategoryRecord[]; people: PersonChoice[] }) {
  const [kind, setKind] = useState<RuleKind>(rule?.ruleKind ?? 'category');
  const [match, setMatch] = useState<MatchType>(rule?.matchType ?? 'word');
  const rows = useRuleRows(rule?.ruleKind === 'always_ask' ? rule : null);

  const pickKind = (next: WrittenKind) => {
    setKind(next);
    if (match === 'word' && !takesWholeWord(next)) setMatch('contains');
  };

  return (
    <FormDialog
      dialogId="rule"
      title={rule === null ? 'Add rule' : `Edit ${rule.pattern}`}
      description={rule?.preset ? 'This came with the preset rules. Once you save it, it is yours, and an update leaves it alone.' : undefined}
      action={saveRuleAction}
      fields={rule === null ? {} : { fromRuleId: rule.id, ruleKind: rule.ruleKind }}
      submitLabel={rule === null ? 'Add rule' : 'Save'}
      onClose={onClose}
      onDone={onDone}
    >
      {rule === null ? (
        <Field label="What it does">
          <select name="ruleKind" value={kind} onChange={(event) => pickKind(event.target.value as WrittenKind)} className={selectClass}>
            {WRITTEN_KINDS.map((choice) => (
              <option key={choice.kind} value={choice.kind}>
                {choice.label}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
      <Field label="When the bank text">
        <select name="matchType" value={match} onChange={(event) => setMatch(event.target.value as MatchType)} className={selectClass}>
          {MATCHES.filter((choice) => choice.match !== 'word' || takesWholeWord(kind)).map((choice) => (
            <option key={choice.match} value={choice.match}>
              {choice.label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Text" htmlFor="rule-text" hint={match === 'contains' ? 'It is also found inside a longer word: IGA is in MICHIGAN.' : undefined}>
        <input id="rule-text" name="pattern" required maxLength={200} defaultValue={rule?.pattern} autoComplete="off" autoCapitalize="characters" className={inputClass} />
      </Field>

      {kind === 'category' ? (
        <Field label="Category">
          <select name="categoryId" required defaultValue={rule?.categoryId ?? ''} className={selectClass}>
            <option value="" disabled>
              Pick one
            </option>
            <CategoryOptions categories={categories} current={rule?.categoryId ?? null} />
          </select>
        </Field>
      ) : null}
      {kind === 'attribution' ? (
        <Field label="Person">
          <select name="attributedUserId" defaultValue={rule?.attributedUserId ?? ''} className={selectClass}>
            <option value="">Shared</option>
            {people
              .filter((person) => person.isActive || person.id === rule?.attributedUserId)
              .map((person) => (
                <option key={person.id} value={person.id}>
                  {person.isActive ? person.name : `${person.name} (deactivated)`}
                </option>
              ))}
          </select>
        </Field>
      ) : null}
      {kind === 'rename' ? (
        <Field label="Name to show">
          <input name="renameTo" required maxLength={200} defaultValue={rule?.renameTo ?? ''} autoComplete="off" className={inputClass} />
        </Field>
      ) : null}
      {takesAmounts(kind) ? (
        <fieldset className="flex flex-col gap-1.5">
          <legend className={labelClass}>Only for amounts</legend>
          <div className="flex items-center gap-2">
            <input name="amountMin" inputMode="decimal" aria-label="From" placeholder="Any" defaultValue={amountField(rule?.amountMinCents ?? null)} className={`${inputClass} tabnum min-w-0`} />
            <span aria-hidden="true">–</span>
            <input name="amountMax" inputMode="decimal" aria-label="To" placeholder="Any" defaultValue={amountField(rule?.amountMaxCents ?? null)} className={`${inputClass} tabnum min-w-0`} />
          </div>
        </fieldset>
      ) : null}

      {kind === 'rename' ? <p className={hintClass}>Past transactions show the new name too.</p> : null}
      {kind === 'always_ask' && rows !== null && rows.sendsBack > 0 ? (
        <Tick key="ask" name="past" label={`Also send ${rows.sendsBack} back to Review`} hint="They were filed or suggested for you, not by you." />
      ) : null}
      {kind !== 'rename' && kind !== 'always_ask' ? (
        <Tick
          key="past"
          name="past"
          label="Also apply it to past transactions"
          hint={kind === 'attribution' ? 'Every one it matches goes to this person.' : 'Only those still waiting or suggested. What you filed yourself stays.'}
        />
      ) : null}
    </FormDialog>
  );
}

/** What stays and what changes when a rule goes, by its kind. */
function afterwards(rule: EditableRule, mixed: boolean, undoes: number | null): string {
  switch (rule.ruleKind) {
    case 'category':
      return mixed ? 'What it filed stays filed. This store asks from now on.' : 'What it filed stays filed.';
    case 'always_ask':
      return mixed ? 'This store still asks, because it sells a bit of everything.' : 'Its purchases can be filed for you again.';
    case 'transfer':
      return 'What it marked stays a transfer.';
    case 'not_transfer':
      return 'The app may count these as transfers again.';
    case 'attribution':
      return 'What it put on a person stays there.';
    case 'rename':
      if (undoes === null) return 'The names go back to the bank’s wording.';
      return undoes === 0 ? 'No transaction shows this name.' : `${transactionsWord(undoes)} ${undoes === 1 ? 'goes' : 'go'} back to the bank’s wording.`;
    case 'recurring':
    case 'not_recurring':
      return 'The app decides again by itself whether this is a bill.';
  }
}

export function DeleteRule({ rule, name, mixed, onClose, onDone }: DialogProps & { rule: EditableRule; name: string; mixed: boolean }) {
  const rows = useRuleRows(rule);
  const canUndo = (rule.ruleKind === 'category' || rule.ruleKind === 'transfer') && rows !== null && rows.undoes > 0;
  return (
    <FormDialog
      dialogId="delete-rule"
      title={`Delete the rule for ${name}?`}
      description={`${afterwards(rule, mixed, rows?.undoes ?? null)} This cannot be undone.`}
      action={deleteRuleAction}
      fields={{ ruleId: rule.id }}
      submitLabel="Delete"
      danger
      onClose={onClose}
      onDone={onDone}
    >
      {canUndo ? (
        <Tick
          name="undo"
          label={`Also undo what it did to ${transactionsWord(rows.undoes)}`}
          hint={rule.ruleKind === 'transfer' ? 'They count as spending again.' : 'They go back to Review with no category.'}
        />
      ) : null}
    </FormDialog>
  );
}

/** Every rule again, over what is still open. Says how much would change before anything does. */
export function RerunRules({ onClose, onDone }: DialogProps) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [preview, setPreview] = useState<{ wouldChange: number; error?: string } | null>(null);

  useEffect(() => {
    let latest = true;
    setPreview(null);
    previewRerunAllAction(from || null, to || null).then(
      (result) => {
        if (latest) setPreview(result);
      },
      () => undefined,
    );
    return () => {
      latest = false;
    };
  }, [from, to]);

  return (
    <FormDialog
      dialogId="rerun-rules"
      title="Apply all rules to past transactions"
      description="Only those still waiting or suggested can change. What you filed yourself stays."
      action={rerunAllAction}
      submitLabel="Apply"
      onClose={onClose}
      onDone={onDone}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="From">
          <input type="date" name="from" value={from} onChange={(event) => setFrom(event.target.value)} className={inputClass} />
        </Field>
        <Field label="To">
          <input type="date" name="to" value={to} onChange={(event) => setTo(event.target.value)} className={inputClass} />
        </Field>
      </div>
      <p className="text-ink" role="status">
        {preview === null ? 'Counting…' : (preview.error ?? (preview.wouldChange === 0 ? 'Nothing would change.' : `${transactionsWord(preview.wouldChange)} would change.`))}
      </p>
    </FormDialog>
  );
}
