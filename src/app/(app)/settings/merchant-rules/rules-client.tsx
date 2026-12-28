'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ActionMenu, type ActionMenuItem } from '@/components/ui/ActionMenu';
import { AutoSaveSelect } from '@/components/ui/AutoSave';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureButton } from '@/components/ui/Disclosure';
import { EmptyState } from '@/components/ui/EmptyState';
import { Field, inputClass } from '@/components/ui/form';
import type { CategoryRecord } from '@/lib/categories';
import { categorySelectOptions } from '@/lib/category-order';
import { PLACES } from '@/lib/places';
import { Row, Rows, RowText, Section, SettingsFrame } from '../parts';
import { useRowActions } from '../row-actions';
import { setRuleDisabledAction } from './actions';
import type { EditableRule, RememberedRules, RuleLine, StoreLine } from './lines';
import { PresetPackRow, type PresetPack } from './preset-pack';
import { DeleteRule, EditStore, RerunRules, RuleForm, type PersonChoice } from './rule-dialogs';
import { seenSwitchedAction, setStoreNextTimeAction, undoStoreAction } from './store-actions';
import { KIND_GROUPS } from './words';

const PAGE = 30;

type Dialog =
  | { kind: 'store'; line: StoreLine }
  | { kind: 'rule'; rule: EditableRule | null }
  | { kind: 'delete'; rule: EditableRule; name: string; mixed: boolean }
  | { kind: 'rerun' };

/** The bank's words, the name shown and what the rule does, so "Riley" or "Groceries" finds a rule too. */
const ruleText = (line: RuleLine) => `${line.rule.pattern} ${line.title} ${line.detail}`;

export function RulesClient({
  rules,
  switched,
  categories,
  people,
  pack,
  search,
}: {
  rules: RememberedRules;
  /** The stores the app made ask since this person last looked: the ones Home names. */
  switched: string[];
  categories: CategoryRecord[];
  people: PersonChoice[];
  pack: PresetPack;
  /** From the address, when a transaction links here to one rule. */
  search: string;
}) {
  const { run, say, errorLine, note } = useRowActions(undoStoreAction);
  const [query, setQuery] = useState(search);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  // An update waiting is what the Updates page sends people here for.
  const [presetOpen, setPresetOpen] = useState(pack.update !== null);
  const [moreOpen, setMoreOpen] = useState(false);
  const follow = useMovedStore(rules, dialog !== null);

  const wanted = query.trim().toUpperCase();
  const news = useSeenOnce(switched, wanted === '');
  const finds = (text: string) => text.toUpperCase().includes(wanted);
  const categoryOf = (line: StoreLine) => categories.find((category) => String(category.id) === line.nextTime)?.name ?? '';
  const findsStore = (line: StoreLine) => finds(`${line.name} ${line.merchant} ${categoryOf(line)}`);
  const asking = rules.ask.filter(findsStore);
  const nowAsk = asking.filter((line) => news.includes(line.merchant));
  const ask = asking.filter((line) => !news.includes(line.merchant));
  const file = rules.file.filter(findsStore);
  const preset = rules.preset.filter((line) => finds(ruleText(line)));
  const groups = KIND_GROUPS.map((group) => ({ ...group, lines: rules.more[group.id].filter((line) => finds(ruleText(line))) })).filter((group) => group.lines.length > 0);
  const moreCount = groups.reduce((sum, group) => sum + group.lines.length, 0);
  const stores = rules.ask.length + rules.file.length;
  const nothing = wanted !== '' && asking.length + file.length + preset.length + moreCount === 0;

  const ruleMenu = (name: string, rule: EditableRule, onEdit: (() => void) | null, mixed = false) => {
    const items: ActionMenuItem[] = [
      { label: rule.off ? 'Turn on' : 'Turn off', onSelect: () => run(setRuleDisabledAction, { ruleId: rule.id, disabled: rule.off ? '0' : '1' }) },
      { label: 'Delete…', danger: true, onSelect: () => setDialog({ kind: 'delete', rule, name, mixed }) },
    ];
    return <ActionMenu label="More" subject={name} items={onEdit === null ? items : [{ label: 'Edit…', onSelect: onEdit }, ...items]} />;
  };

  const storeRow = (line: StoreLine) => (
    <Row key={line.id} id={line.id}>
      <span className="flex min-w-0 flex-1 flex-col gap-x-4 gap-y-2 sm:flex-row sm:items-center">
        <RowText title={line.name} detail={line.detail} />
        {line.nextTime === null ? null : (
          <span className="flex items-center gap-2 text-sm">
            <span aria-hidden="true" className="text-muted max-sm:hidden">
              Next time
            </span>
            <AutoSaveSelect
              name="nextTime"
              ariaLabel={`Next time for ${line.name}`}
              defaultValue={line.nextTime}
              options={[
                { value: 'ask', label: 'Ask me' },
                ...categorySelectOptions(categories, { kind: 'assign', current: line.nextTime === 'ask' ? null : Number(line.nextTime) }),
              ]}
              fields={{ merchant: line.merchant }}
              action={async (formData) => {
                follow(line.name);
                const result = await setStoreNextTimeAction({}, formData);
                if (result.message === undefined) follow(null);
                else say(result.message, result.undo);
                return result;
              }}
              className="field-control min-h-11 w-52 sm:min-h-0"
            />
          </span>
        )}
      </span>
      {/* A store on the app's own list has no rule to turn off, and its select still lines up. */}
      <span className={`flex w-20 shrink-0 justify-end ${line.rule === null ? 'max-sm:hidden' : ''}`}>
        {line.rule === null ? null : ruleMenu(line.name, line.rule, () => setDialog({ kind: 'store', line }), line.mixed)}
      </span>
    </Row>
  );

  const ruleRow = (line: RuleLine) => {
    const { rule } = line;
    // Whether a store is a bill is answered on Bills & loans, so there is nothing to edit here.
    const edit = rule.ruleKind === 'recurring' || rule.ruleKind === 'not_recurring' ? null : () => setDialog({ kind: 'rule', rule });
    return (
      <Row key={rule.id}>
        <RowText title={line.title} detail={line.detail} />
        {ruleMenu(line.title, rule, edit)}
      </Row>
    );
  };

  const close = () => setDialog(null);

  return (
    <SettingsFrame title={PLACES.rules.label}>
      {errorLine}
      <Field label="Find a store or a rule" htmlFor="find-rule">
        <input id="find-rule" type="search" value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" className={`${inputClass} max-w-sm`} />
      </Field>

      {stores === 0 && wanted === '' ? (
        <EmptyState
          title="No stores yet"
          action={
            <Link href={PLACES.review.href} className={buttonClass('secondary')}>
              Go to {PLACES.review.label}
            </Link>
          }
        >
          File a purchase, and what its store does next time shows here.
        </EmptyState>
      ) : null}
      {nothing ? (
        <EmptyState
          title={`Nothing matches “${query.trim()}”`}
          action={
            <button type="button" className={buttonClass('secondary')} onClick={() => setQuery('')}>
              Show everything
            </button>
          }
        >
          Try part of the name, the way the bank writes it.
        </EmptyState>
      ) : null}

      {nowAsk.length > 0 ? (
        <Section title="Now ask each time" id="now-ask">
          <Paged key={wanted} lines={nowAsk}>
            {storeRow}
          </Paged>
        </Section>
      ) : null}
      {ask.length > 0 ? (
        <Section title="Stores that ask" id="ask">
          <Paged key={wanted} lines={ask}>
            {storeRow}
          </Paged>
        </Section>
      ) : null}
      {file.length > 0 ? (
        <Section title="Stores filed for you" id="filed">
          <Paged key={wanted} lines={file}>
            {storeRow}
          </Paged>
        </Section>
      ) : null}

      {wanted === '' || preset.length > 0 ? (
        <Folded title={`Preset rules (${preset.length})`} open={presetOpen} onToggle={wanted === '' ? () => setPresetOpen(!presetOpen) : null}>
          <PresetPackRow pack={pack} onDone={say} />
          {preset.length > 0 ? (
            <Paged key={wanted} label="Preset rules" lines={preset}>
              {ruleRow}
            </Paged>
          ) : null}
        </Folded>
      ) : null}

      {wanted === '' || moreCount > 0 ? (
        <Folded title={`More kinds of rule (${moreCount})`} open={moreOpen} onToggle={wanted === '' ? () => setMoreOpen(!moreOpen) : null}>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonClass('secondary')} onClick={() => setDialog({ kind: 'rule', rule: null })}>
              Add rule…
            </button>
            <button type="button" className={buttonClass('ghost')} onClick={() => setDialog({ kind: 'rerun' })}>
              Apply all rules to past transactions…
            </button>
          </div>
          {groups.map((group) => (
            <section key={group.id} aria-label={group.title} className="flex flex-col gap-2 pt-2">
              <div>
                <h3 className="font-semibold text-ink">{group.title}</h3>
                <p className="text-sm text-muted">{group.about}</p>
              </div>
              <Paged key={wanted} label={group.title} lines={group.lines}>
                {ruleRow}
              </Paged>
            </section>
          ))}
        </Folded>
      ) : null}

      {dialog?.kind === 'store' ? (
        <EditStore
          line={dialog.line}
          categories={categories}
          onClose={close}
          onDone={(message, undo) => {
            follow(dialog.line.name);
            say(message, undo);
          }}
        />
      ) : null}
      {dialog?.kind === 'rule' ? <RuleForm rule={dialog.rule} categories={categories} people={people} onClose={close} onDone={say} /> : null}
      {dialog?.kind === 'delete' ? <DeleteRule rule={dialog.rule} name={dialog.name} mixed={dialog.mixed} onClose={close} onDone={say} /> : null}
      {dialog?.kind === 'rerun' ? <RerunRules onClose={close} onDone={say} /> : null}
      {note}
    </SettingsFrame>
  );
}

/**
 * The stores that are news on this visit. Showing them all is what clears the line on Home, and they
 * stay news until the page is left, though that very answer draws the page again without them.
 */
function useSeenOnce(switched: string[], showsAll: boolean): string[] {
  const [news] = useState(switched);
  const told = useRef(false);
  useEffect(() => {
    if (!showsAll || news.length === 0 || told.current) return;
    told.current = true;
    // Lost on the way, the line stays on Home, and the next visit clears it.
    seenSwitchedAction(news).catch(() => undefined);
  }, [news, showsAll]);
  return news;
}

/**
 * A store that changes sides leaves one list for the other, and the control the person was on goes
 * with it. This puts the keyboard back on it there, once no dialog is open. The page does not move.
 */
function useMovedStore(rules: RememberedRules, dialogOpen: boolean): (name: string | null) => void {
  const followed = useRef<string | null>(null);
  useEffect(() => {
    if (followed.current === null || dialogOpen) return;
    const name = followed.current;
    followed.current = null;
    if (document.activeElement !== document.body) return;
    const line = [...rules.ask, ...rules.file].find((candidate) => candidate.name === name && candidate.nextTime !== null);
    if (line !== undefined) document.getElementById(line.id)?.querySelector('select')?.focus({ preventScroll: true });
  }, [rules, dialogOpen]);
  return (name) => {
    followed.current = name;
  };
}

/** `onToggle` is null while a search holds it open. */
function Folded({ title, open, onToggle, children }: { title: string; open: boolean; onToggle: (() => void) | null; children: ReactNode }) {
  return (
    <Section
      title={
        onToggle === null ? (
          title
        ) : (
          <DisclosureButton open={open} onToggle={onToggle}>
            {title}
          </DisclosureButton>
        )
      }
    >
      {open || onToggle === null ? children : null}
    </Section>
  );
}

/** Each store row holds a list of every category, so a long list is drawn a part at a time. */
function Paged<Line>({ label, lines, children }: { label?: string; lines: readonly Line[]; children: (line: Line) => ReactNode }) {
  const [shown, setShown] = useState(PAGE);
  const left = lines.length - shown;
  return (
    <>
      <Rows label={label}>{lines.slice(0, shown).map(children)}</Rows>
      {left > 0 || shown > PAGE ? (
        <button type="button" className={buttonClass('ghost', 'md', 'self-start')} onClick={() => setShown(left > 0 ? shown + PAGE : PAGE)}>
          {left > 0 ? `Show ${Math.min(left, PAGE)} more` : 'Show fewer'}
        </button>
      ) : null}
    </>
  );
}
