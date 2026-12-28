// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  countRuleRowsAction,
  deleteRuleAction,
  previewRerunAllAction,
  rerunAllAction,
  saveRuleAction,
  setRuleDisabledAction,
} from '@/app/(app)/settings/merchant-rules/actions';
import type { EditableRule, KindGroup, RememberedRules, RuleLine, StoreLine } from '@/app/(app)/settings/merchant-rules/lines';
import { applyCanadianPackUpdateAction, installCanadianPackAction, removeCanadianPackAction } from '@/app/(app)/settings/merchant-rules/preset-actions';
import type { PresetPack } from '@/app/(app)/settings/merchant-rules/preset-pack';
import { RulesClient } from '@/app/(app)/settings/merchant-rules/rules-client';
import { setStoreNextTimeAction, undoStoreAction } from '@/app/(app)/settings/merchant-rules/store-actions';
import type { CanadianPackState, CanadianPackUpdateDiff } from '@/lib/canadian-pack';
import type { CategoryRecord } from '@/lib/categories';

vi.mock('@/app/(app)/settings/merchant-rules/actions', () => ({
  countRuleRowsAction: vi.fn(),
  deleteRuleAction: vi.fn(),
  previewRerunAllAction: vi.fn(),
  rerunAllAction: vi.fn(),
  saveRuleAction: vi.fn(),
  setRuleDisabledAction: vi.fn(),
}));
vi.mock('@/app/(app)/settings/merchant-rules/preset-actions', () => ({
  applyCanadianPackUpdateAction: vi.fn(),
  installCanadianPackAction: vi.fn(),
  removeCanadianPackAction: vi.fn(),
}));
vi.mock('@/app/(app)/settings/merchant-rules/store-actions', () => ({ seenSwitchedAction: vi.fn(), setStoreNextTimeAction: vi.fn(), undoStoreAction: vi.fn() }));

beforeEach(() => {
  vi.mocked(countRuleRowsAction).mockResolvedValue({ undoes: 0, sendsBack: 0 });
  vi.mocked(previewRerunAllAction).mockResolvedValue({ wouldChange: 4 });
  for (const action of [saveRuleAction, deleteRuleAction, setRuleDisabledAction, rerunAllAction, installCanadianPackAction, removeCanadianPackAction, applyCanadianPackUpdateAction]) {
    vi.mocked(action).mockResolvedValue({ message: 'Done.' });
  }
});
afterEach(() => cleanup());

const category = (id: number, name: string, over: Partial<CategoryRecord> = {}): CategoryRecord => ({
  id,
  name,
  parentId: null,
  icon: null,
  color: null,
  isIncome: false,
  isArchived: false,
  sortOrder: id,
  taxRelevant: false,
  ...over,
});
const CATEGORIES = [category(1, 'Groceries'), category(2, 'Household'), category(3, 'Takeout', { isArchived: true })];
const PEOPLE = [
  { id: 7, name: 'Alex', isActive: true },
  { id: 8, name: 'Riley', isActive: false },
];

const rule = (over: Partial<EditableRule> = {}): EditableRule => ({
  id: 1,
  pattern: 'CORNER BISTRO',
  matchType: 'exact',
  ruleKind: 'category',
  categoryId: 1,
  renameTo: null,
  amountMinCents: null,
  amountMaxCents: null,
  attributedUserId: null,
  preset: false,
  off: false,
  ...over,
});
const store = (name: string, over: Partial<StoreLine> = {}, ruleOver: Partial<EditableRule> = {}): StoreLine => {
  const own = rule({ id: name.length * 100, pattern: name, ...ruleOver });
  return {
    id: `rule-${own.id}`,
    merchant: name,
    name,
    detail: null,
    nextTime: own.ruleKind === 'always_ask' ? 'ask' : String(own.categoryId),
    rule: own,
    mixed: false,
    ...over,
  };
};
const asks = (name: string, over: Partial<StoreLine> = {}) => store(name, over, { ruleKind: 'always_ask', categoryId: null });
const line = (title: string, detail: string, over: Partial<EditableRule> = {}): RuleLine => ({ title, detail, rule: rule(over) });

const NO_PACK: PresetPack = {
  state: { installed: false, installedVersion: null, bundledVersion: 1, updateAvailable: false, presentCount: 0, totalCount: 190, noticeDismissed: false },
  install: { totalRules: 190, categoryRules: 174, renameRules: 16, wouldWrite: 190, alreadyPresent: 0 },
  removal: null,
  update: null,
};
const INSTALLED: CanadianPackState = { ...NO_PACK.state, installed: true, installedVersion: 1, presentCount: 188 };

function show({
  ask = [],
  file = [],
  preset = [],
  more = {},
  pack = NO_PACK,
  search = '',
}: {
  ask?: StoreLine[];
  file?: StoreLine[];
  preset?: RuleLine[];
  more?: Partial<Record<KindGroup, RuleLine[]>>;
  pack?: PresetPack;
  search?: string;
} = {}) {
  const rules = (over: Partial<RememberedRules> = {}): RememberedRules => ({
    ask,
    file,
    preset,
    more: { text: [], amount: [], person: [], name: [], transfer: [], bill: [], ...more },
    ...over,
  });
  const page = (shown: RememberedRules) => <RulesClient rules={shown} switched={[]} categories={CATEGORIES} people={PEOPLE} pack={pack} search={search} />;
  const view = render(page(rules()));
  return { ...view, then: (over: Partial<RememberedRules>) => view.rerender(page(rules(over))) };
}

const headings = () => screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
const unfold = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const nextTime = (name: string) => screen.getByLabelText<HTMLSelectElement>(`Next time for ${name}`);
function menuOf(name: string) {
  fireEvent.click(screen.getByRole('button', { name: `More for ${name}` }));
  return screen.getAllByRole('menuitem');
}
function choose(name: string, item: string) {
  menuOf(name);
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
}
const sentTo = (action: unknown, call = 0) => Object.fromEntries(vi.mocked(action as (previous: object, formData: FormData) => unknown).mock.calls[call]![1]);
const dialog = () => screen.getByRole('dialog');
const press = (name: string) => fireEvent.click(within(dialog()).getByRole('button', { name }));

describe('Remembered rules: the page', () => {
  it('lists the stores that ask first, then the ones filed for you, then the folded rest', () => {
    show({
      ask: [asks('NORTH MARKET')],
      file: [store('GREEN GROCER')],
      preset: [line('TIM HORTONS', 'Files as Groceries', { id: 40, preset: true })],
      more: { text: [line('Names with “TOY” in them', 'Files as Household', { id: 41 })] },
    });
    expect(headings()).toEqual(['Stores that ask', 'Stores filed for you', 'Preset rules (1)', 'More kinds of rule (1)']);
    expect(screen.queryByText('TIM HORTONS')).toBeNull();
    expect(screen.queryByText('Names with “TOY” in them')).toBeNull();

    unfold(/^Preset rules/);
    expect(screen.getByText('TIM HORTONS')).toBeTruthy();
    unfold(/^More kinds of rule/);
    expect(screen.getByRole('region', { name: 'Part of a name' }).textContent).toContain('Names with “TOY” in them');
  });

  it('says what to do while there is no store yet', () => {
    show();
    expect(screen.getByText('No stores yet')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to Review' }).getAttribute('href')).toBe('/transactions?review=1');
    expect(headings()).toEqual(['Preset rules (0)', 'More kinds of rule (0)']);
  });

  it('draws a long list a part at a time', () => {
    show({ file: Array.from({ length: 40 }, (_, index) => store(`STORE ${String(index).padStart(2, '0')}`, { id: `rule-${index}` }, { id: index })) });
    const rows = () => within(screen.getByRole('region', { name: 'Stores filed for you' })).getAllByRole('listitem').length;
    expect(rows()).toBe(30);
    fireEvent.click(screen.getByRole('button', { name: 'Show 10 more' }));
    expect(rows()).toBe(40);
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(rows()).toBe(30);
  });
});

describe('Remembered rules: finding one', () => {
  const all = {
    ask: [asks('NORTH MARKET')],
    file: [store('GREEN GROCER')],
    preset: [line('TIM HORTONS', 'Files as Groceries', { id: 40, pattern: 'TIM HORTONS', preset: true })],
    more: { name: [line('Names with “AMZN” in them', 'Shown as Amazon', { id: 41, pattern: 'AMZN', ruleKind: 'rename' as const, categoryId: null, renameTo: 'Amazon' })] },
  };

  it('opens on the rule a transaction links to, with its group unfolded', () => {
    show({ ...all, search: 'AMZN' });
    expect(headings()).toEqual(['More kinds of rule (1)']);
    expect(screen.getByText('Names with “AMZN” in them')).toBeTruthy();
  });

  it('finds by store, by category and by what a rule does, as it is typed', () => {
    show(all);
    const type = (value: string) => fireEvent.change(screen.getByLabelText('Find a store or a rule'), { target: { value } });
    type('north');
    expect(headings()).toEqual(['Stores that ask']);
    type('groceries');
    expect(headings()).toEqual(['Stores filed for you', 'Preset rules (1)']);
    type('zzz');
    expect(screen.getByText('Nothing matches “zzz”')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show everything' }));
    expect(headings()).toHaveLength(4);
  });
});

describe('Remembered rules: a store’s Next time', () => {
  it('shows it on the row, asking first and then every live category', () => {
    show({ ask: [asks('NORTH MARKET')], file: [store('GREEN GROCER', { detail: '12 transactions' })] });
    expect(nextTime('NORTH MARKET').value).toBe('ask');
    expect(nextTime('GREEN GROCER').selectedOptions[0]!.textContent).toBe('Groceries');
    expect([...nextTime('GREEN GROCER').options].map((option) => option.textContent)).toEqual(['Ask me', 'Groceries', 'Household']);
  });

  it('shows an archived category it still holds, and does not offer it again', () => {
    show({ file: [store('GREEN GROCER', {}, { categoryId: 3 })] });
    const [option] = nextTime('GREEN GROCER').selectedOptions;
    expect([option!.textContent, option!.disabled]).toEqual(['Takeout (archived)', true]);
  });

  it('saves the moment it is changed, says so, and offers Undo', async () => {
    vi.mocked(setStoreNextTimeAction).mockResolvedValue({ message: 'NORTH MARKET files as Household from now on.', undo: '12' });
    vi.mocked(undoStoreAction).mockResolvedValue({ message: 'Undone.' });
    show({ ask: [asks('NORTH MARKET')] });
    fireEvent.change(nextTime('NORTH MARKET'), { target: { value: '2' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(sentTo(setStoreNextTimeAction)).toEqual({ merchant: 'NORTH MARKET', nextTime: '2' });
    await screen.findByText('Undone.');
    expect(sentTo(undoStoreAction)).toEqual({ undo: '12' });
  });

  it('goes back and says why when it is refused', async () => {
    vi.mocked(setStoreNextTimeAction).mockResolvedValue({ error: 'That category no longer exists.' });
    show({ ask: [asks('NORTH MARKET')] });
    fireEvent.change(nextTime('NORTH MARKET'), { target: { value: '2' } });
    await screen.findByText('That category no longer exists.');
    expect(nextTime('NORTH MARKET').value).toBe('ask');
  });

  it('keeps the keyboard on a store that moves to the other list', async () => {
    vi.mocked(setStoreNextTimeAction).mockResolvedValue({ message: 'NORTH MARKET files as Household from now on.', undo: '12' });
    const { then } = show({ ask: [asks('NORTH MARKET')] });
    nextTime('NORTH MARKET').focus();
    fireEvent.change(nextTime('NORTH MARKET'), { target: { value: '2' } });
    await screen.findByRole('button', { name: 'Undo' });
    then({ ask: [], file: [store('NORTH MARKET', { id: 'rule-9' }, { categoryId: 2 })] });
    expect(document.activeElement).toBe(nextTime('NORTH MARKET'));
    expect(document.activeElement!.closest('li')!.id).toBe('rule-9');
  });

  it('a store that asks by itself has the choice and no rule to change', () => {
    show({ ask: [asks('GIANT TIGER', { rule: null, detail: 'Asks unless you say otherwise', mixed: true })] });
    expect(nextTime('GIANT TIGER')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^More for/ })).toBeNull();
  });
});

describe('Remembered rules: the menu', () => {
  it('is Edit, Turn off, then Delete under a divider', () => {
    show({ file: [store('GREEN GROCER')] });
    expect(menuOf('GREEN GROCER').map((item) => item.textContent)).toEqual(['Edit…', 'Turn off', 'Delete…']);
    const divider = screen.getByRole('separator');
    expect(divider.nextElementSibling?.textContent).toBe('Delete…');
  });

  it('turns a rule off at once, and a rule that is off on again', async () => {
    show({ file: [store('GREEN GROCER'), store('BAKERY', { nextTime: null, detail: 'Turned off · Files as Groceries' }, { off: true })] });
    expect(screen.queryByLabelText('Next time for BAKERY')).toBeNull();
    choose('GREEN GROCER', 'Turn off');
    await screen.findByText('Done.');
    expect(sentTo(setRuleDisabledAction)).toEqual({ ruleId: '1200', disabled: '1' });
    choose('BAKERY', 'Turn on');
    await waitFor(() => expect(setRuleDisabledAction).toHaveBeenCalledTimes(2));
    expect(sentTo(setRuleDisabledAction, 1)).toEqual({ ruleId: '600', disabled: '0' });
  });

  it('has no Edit on a bill mark, which is answered on Bills & loans', () => {
    show({ more: { bill: [line('STREAMBOX', 'A bill', { ruleKind: 'recurring', categoryId: null })] } });
    unfold(/^More kinds of rule/);
    expect(menuOf('STREAMBOX').map((item) => item.textContent)).toEqual(['Turn off', 'Delete…']);
  });
});

describe('Remembered rules: editing a store', () => {
  it('changes its Next time, and files what is still open with a tick', async () => {
    vi.mocked(setStoreNextTimeAction).mockResolvedValue({ message: 'Saved for GREEN GROCER.' });
    show({ file: [store('GREEN GROCER')] });
    choose('GREEN GROCER', 'Edit…');
    expect(dialog().textContent).toContain('Edit GREEN GROCER');
    fireEvent.change(within(dialog()).getByLabelText('Next time'), { target: { value: '2' } });
    fireEvent.click(within(dialog()).getByLabelText('Also file past transactions'));
    press('Save');
    await screen.findByText('Saved for GREEN GROCER.');
    expect(sentTo(setStoreNextTimeAction)).toEqual({ merchant: 'GREEN GROCER', nextTime: '2', past: '1' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a store that asks can send back what was filed for the person, and says how many', async () => {
    vi.mocked(countRuleRowsAction).mockResolvedValue({ undoes: 0, sendsBack: 5 });
    show({ ask: [asks('NORTH MARKET')] });
    choose('NORTH MARKET', 'Edit…');
    expect(await within(dialog()).findByLabelText('Also send 5 back to Review')).toBeTruthy();
    fireEvent.change(within(dialog()).getByLabelText('Next time'), { target: { value: '1' } });
    expect(within(dialog()).queryByLabelText('Also send 5 back to Review')).toBeNull();
  });

  it('offers nothing to send back when there is nothing', async () => {
    show({ ask: [asks('NORTH MARKET')] });
    choose('NORTH MARKET', 'Edit…');
    await waitFor(() => expect(countRuleRowsAction).toHaveBeenCalled());
    expect(within(dialog()).queryByRole('checkbox')).toBeNull();
  });
});

describe('Remembered rules: editing any other rule', () => {
  const open = (over: Partial<EditableRule>, group: KindGroup = 'text') => {
    show({ more: { [group]: [line('INSUREMART', 'a rule', { id: 5, pattern: 'INSUREMART', ...over })] } });
    unfold(/^More kinds of rule/);
    choose('INSUREMART', 'Edit…');
  };

  it('sends the rule it was opened on, its amounts included, so that rule is the one replaced', async () => {
    open({ amountMinCents: 12500, amountMaxCents: 15500 }, 'amount');
    expect(within(dialog()).queryByLabelText('What it does')).toBeNull();
    press('Save');
    await screen.findByText('Done.');
    expect(sentTo(saveRuleAction)).toEqual({
      fromRuleId: '5',
      ruleKind: 'category',
      pattern: 'INSUREMART',
      matchType: 'exact',
      categoryId: '1',
      amountMin: '125.00',
      amountMax: '155.00',
    });
  });

  it('sends the person a person rule names, one who has been deactivated too', async () => {
    open({ ruleKind: 'attribution', categoryId: null, attributedUserId: 8 }, 'person');
    const person = within(dialog()).getByLabelText<HTMLSelectElement>('Person');
    expect([...person.options].map((option) => option.textContent)).toEqual(['Shared', 'Alex', 'Riley (deactivated)']);
    press('Save');
    await screen.findByText('Done.');
    expect(sentTo(saveRuleAction)).toMatchObject({ ruleKind: 'attribution', attributedUserId: '8' });
  });

  it('shows the archived category a rule holds and cannot send it', () => {
    open({ categoryId: 3 });
    const [option] = within(dialog()).getByLabelText<HTMLSelectElement>('Category').selectedOptions;
    expect([option!.textContent, option!.disabled]).toEqual(['Takeout (archived)', true]);
  });

  it('tells a preset rule’s editor, and nobody else, that it becomes theirs', () => {
    open({});
    expect(dialog().textContent).not.toContain('preset');
    cleanup();
    show({ preset: [line('TIM HORTONS', 'Files as Groceries', { preset: true })] });
    unfold(/^Preset rules/);
    choose('TIM HORTONS', 'Edit…');
    expect(dialog().textContent).toContain('an update leaves it alone');
  });

  it('keeps what was typed when it is refused', async () => {
    vi.mocked(saveRuleAction).mockResolvedValue({ error: 'You already have a rule for that text. Edit that one instead.' });
    open({});
    const text = within(dialog()).getByLabelText<HTMLInputElement>('Text');
    fireEvent.change(text, { target: { value: 'BAKERY' } });
    press('Save');
    await within(dialog()).findByText(/already have a rule/);
    expect(text.value).toBe('BAKERY');
  });
});

describe('Remembered rules: adding one', () => {
  beforeEach(() => {
    show();
    unfold(/^More kinds of rule/);
    fireEvent.click(screen.getByRole('button', { name: 'Add rule…' }));
  });
  const kind = (label: string) => {
    const select = within(dialog()).getByLabelText<HTMLSelectElement>('What it does');
    fireEvent.change(select, { target: { value: [...select.options].find((option) => option.textContent === label)!.value } });
  };
  const fields = () => [...dialog().querySelectorAll('input:not([type=hidden]), select')].map((field) => (field as HTMLInputElement).name);

  it('asks only for what the kind needs', () => {
    expect(fields()).toEqual(['ruleKind', 'matchType', 'pattern', 'categoryId', 'amountMin', 'amountMax', 'past']);
    kind('Ask me every time');
    expect(fields()).toEqual(['ruleKind', 'matchType', 'pattern']);
    kind('Put it on a person');
    expect(fields()).toEqual(['ruleKind', 'matchType', 'pattern', 'attributedUserId', 'amountMin', 'amountMax', 'past']);
    kind('Show another name');
    expect(fields()).toEqual(['ruleKind', 'matchType', 'pattern', 'renameTo']);
    kind('Count it as a transfer');
    expect(fields()).toEqual(['ruleKind', 'matchType', 'pattern', 'past']);
  });

  it('starts at a whole word, and leaves it when the kind cannot match one', () => {
    const match = () => within(dialog()).getByLabelText<HTMLSelectElement>('When the bank text');
    expect(match().value).toBe('word');
    kind('Count it as a transfer');
    expect(match().value).toBe('contains');
    expect([...match().options].map((option) => option.value)).toEqual(['contains', 'exact']);
    expect(dialog().textContent).toContain('IGA is in MICHIGAN');
  });

  it('says that no rule was opened, so none is replaced', async () => {
    fireEvent.change(within(dialog()).getByLabelText('Text'), { target: { value: 'market' } });
    fireEvent.change(within(dialog()).getByLabelText('Category'), { target: { value: '1' } });
    press('Add rule');
    await screen.findByText('Done.');
    expect(sentTo(saveRuleAction)).toEqual({ ruleKind: 'category', matchType: 'word', pattern: 'market', categoryId: '1', amountMin: '', amountMax: '' });
  });
});

describe('Remembered rules: deleting one', () => {
  const askToDelete = (target: StoreLine | RuleLine, group?: KindGroup) => {
    if ('name' in target) show(target.nextTime === 'ask' ? { ask: [target] } : { file: [target] });
    else show({ more: { [group!]: [target] } });
    if (group) unfold(/^More kinds of rule/);
    choose('name' in target ? target.name : target.title, 'Delete…');
  };

  it('asks once, says what stays, and can undo what the rule did', async () => {
    vi.mocked(countRuleRowsAction).mockResolvedValue({ undoes: 12, sendsBack: 0 });
    askToDelete(store('GREEN GROCER'));
    expect(dialog().textContent).toContain('What it filed stays filed. This cannot be undone.');
    fireEvent.click(await within(dialog()).findByLabelText('Also undo what it did to 12 transactions'));
    expect(dialog().textContent).toContain('They go back to Review with no category.');
    press('Delete');
    await screen.findByText('Done.');
    expect(sentTo(deleteRuleAction)).toEqual({ ruleId: '1200', undo: '1' });
  });

  it('is a plain delete when the rule did nothing, and when the tick is left alone', async () => {
    askToDelete(store('GREEN GROCER'));
    await waitFor(() => expect(countRuleRowsAction).toHaveBeenCalledWith(1200));
    expect(within(dialog()).queryByRole('checkbox')).toBeNull();
    press('Delete');
    await screen.findByText('Done.');
    expect(sentTo(deleteRuleAction)).toEqual({ ruleId: '1200' });
  });

  it('Cancel deletes nothing', () => {
    askToDelete(store('GREEN GROCER'));
    press('Cancel');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(deleteRuleAction).not.toHaveBeenCalled();
  });

  it('says that a store known to sell everything asks without its rule', () => {
    askToDelete(asks('GIANT TIGER', { mixed: true }));
    expect(dialog().textContent).toContain('This store still asks');
  });

  it('a name rule says how many names go back, and has no tick', async () => {
    vi.mocked(countRuleRowsAction).mockResolvedValue({ undoes: 3, sendsBack: 0 });
    askToDelete(line('AMZN', 'Shown as Amazon', { ruleKind: 'rename', categoryId: null, renameTo: 'Amazon' }), 'name');
    await within(dialog()).findByText(/3 transactions go back to the bank’s wording/);
    expect(within(dialog()).queryByRole('checkbox')).toBeNull();
  });

  it.each([
    ['not_transfer', 'transfer', 'The app may count these as transfers again.'],
    ['attribution', 'person', 'What it put on a person stays there.'],
    ['recurring', 'bill', 'The app decides again by itself whether this is a bill.'],
  ] as const)('never offers to undo a %s rule', async (ruleKind, group, words) => {
    vi.mocked(countRuleRowsAction).mockResolvedValue({ undoes: 9, sendsBack: 0 });
    askToDelete(line('GYM ONE', 'a rule', { ruleKind, categoryId: null }), group);
    await waitFor(() => expect(countRuleRowsAction).toHaveBeenCalled());
    expect(dialog().textContent).toContain(words);
    expect(within(dialog()).queryByRole('checkbox')).toBeNull();
  });
});

describe('Remembered rules: applying every rule again', () => {
  it('says how many would change for the days chosen, before anything does', async () => {
    show();
    unfold(/^More kinds of rule/);
    fireEvent.click(screen.getByRole('button', { name: 'Apply all rules to past transactions…' }));
    await within(dialog()).findByText('4 transactions would change.');
    vi.mocked(previewRerunAllAction).mockResolvedValue({ wouldChange: 0 });
    fireEvent.change(within(dialog()).getByLabelText('From'), { target: { value: '2026-03-01' } });
    await within(dialog()).findByText('Nothing would change.');
    expect(previewRerunAllAction).toHaveBeenLastCalledWith('2026-03-01', null);
    expect(rerunAllAction).not.toHaveBeenCalled();
    press('Apply');
    await screen.findByText('Done.');
    expect(sentTo(rerunAllAction)).toEqual({ from: '2026-03-01', to: '' });
  });
});

describe('Remembered rules: the preset pack', () => {
  const update = (over: Partial<CanadianPackUpdateDiff> = {}): PresetPack => ({
    state: { ...INSTALLED, bundledVersion: 2, updateAvailable: true },
    install: null,
    removal: { ruleCount: 188, transactionsRevert: 0 },
    update: { fromVersion: 1, toVersion: 2, added: [], changed: [], removed: [], skippedEdited: [], editedAway: [], unchangedCount: 180, ...over },
  });
  const entry = (pattern: string) => ({ pattern, matchType: 'exact' as const, ruleKind: 'category' as const, categoryLabel: 'Groceries', renameTo: null });
  const row = () => screen.getByRole('list', { name: 'Preset pack' });

  it('adds the rules after saying how many, what they do at once, and which two to check', async () => {
    show({ pack: { ...NO_PACK, install: { ...NO_PACK.install!, wouldWrite: 187, alreadyPresent: 3 } } });
    unfold(/^Preset rules/);
    expect(row().textContent).toContain('190 rules, not added yet');
    fireEvent.click(screen.getByRole('button', { name: 'Add…' }));
    const words = dialog().textContent;
    expect(words).toContain('Adds 187 of 190 rules: 174 give a category, 16 give a cleaner name. The 3 you already have stay as they are.');
    expect(words).toContain('Names change at once. Categories apply to what you add from now on.');
    expect(words).toMatch(/FORTIS and ATCO/);
    press('Add');
    await screen.findByText('Done.');
    expect(installCanadianPackAction).toHaveBeenCalledTimes(1);
  });

  it('removes them all after saying what goes back', async () => {
    show({ pack: { state: INSTALLED, install: null, removal: { ruleCount: 188, transactionsRevert: 24 }, update: null } });
    unfold(/^Preset rules/);
    expect(row().textContent).toContain('188 of 190 rules · version 1');
    choose('common Canadian stores', 'Remove all…');
    expect(dialog().textContent).toContain('Remove 188 preset rules?');
    expect(dialog().textContent).toContain('24 transactions go back to the bank’s wording. A rule you changed is yours and stays.');
    expect(removeCanadianPackAction).not.toHaveBeenCalled();
    press('Remove all');
    await screen.findByText('Done.');
    expect(removeCanadianPackAction).toHaveBeenCalledTimes(1);
  });

  it('opens by itself when an update waits, and shows every change before applying it', async () => {
    show({
      pack: update({
        added: [entry('PETRO SHOP')],
        changed: [{ pattern: 'GASMART', matchType: 'contains', ruleKind: 'rename', before: 'Gasmart', after: 'Gasmart Fuel' }],
        removed: [entry('OLDCO')],
        skippedEdited: [entry('GREEN GROCER')],
        editedAway: [
          { ...entry('CORNER BISTRO'), savedAs: [{ pattern: 'BISTRO', matchType: 'exact' }] },
          { ...entry('IGA'), savedAs: [{ pattern: 'IGA', matchType: 'word' }] },
        ],
      }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update to version 2…' }));
    const words = dialog().textContent;
    expect(words).toContain('You have version 1. 180 rules stay the same, and one you turned off stays off.');
    expect(words).toContain('1 newPETRO SHOP');
    expect(words).toContain('GASMART: Gasmart is now Gasmart Fuel');
    expect(words).toContain('1 left alone, because you changed themGREEN GROCER');
    expect(words).toContain('CORNER BISTRO: yours is BISTRO');
    expect(words).toContain('IGA: yours is IGA, as a whole word');
    expect(words).toContain('1 no longer in the preset rulesOLDCO');

    fireEvent.click(within(dialog()).getByLabelText('Delete it too'));
    press('Update');
    await screen.findByText('Done.');
    expect(sentTo(applyCanadianPackUpdateAction)).toEqual({ deleteRemoved: '1' });
  });

  it('offers to delete nothing when no rule was dropped', () => {
    show({ pack: update() });
    fireEvent.click(screen.getByRole('button', { name: 'Update to version 2…' }));
    expect(within(dialog()).queryByRole('checkbox')).toBeNull();
  });
});

it('never says "merchant rule", on the page or in a dialog', () => {
  show({
    ask: [asks('NORTH MARKET')],
    file: [store('GREEN GROCER')],
    preset: [line('TIM HORTONS', 'Files as Groceries', { id: 40, preset: true })],
    more: { person: [line('GYM ONE', 'For Alex', { id: 41, ruleKind: 'attribution', attributedUserId: 7 })] },
  });
  unfold(/^Preset rules/);
  unfold(/^More kinds of rule/);
  const said = () => document.body.textContent ?? '';
  expect(said()).not.toMatch(/merchant/i);
  for (const [name, item] of [
    ['GREEN GROCER', 'Edit…'],
    ['GREEN GROCER', 'Delete…'],
    ['GYM ONE', 'Edit…'],
  ] as const) {
    choose(name, item);
    expect(said()).not.toMatch(/merchant/i);
    press('Cancel');
  }
});
