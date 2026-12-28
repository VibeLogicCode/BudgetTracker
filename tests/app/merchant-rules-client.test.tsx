// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { MerchantRulesClient } from '@/app/(app)/settings/merchant-rules/merchant-rules-client';
import { saveRuleAction } from '@/app/(app)/settings/merchant-rules/actions';
import type { CanadianPackState, CanadianPackUpdateDiff } from '@/lib/canadian-pack';
import type { CategoryRecord } from '@/lib/categories';
import type { MerchantRuleRecord, RuleKind } from '@/lib/categorize/rules';

vi.mock('@/app/(app)/settings/merchant-rules/actions', () => ({
  saveRuleAction: vi.fn(async () => ({})),
  deleteRuleAction: vi.fn(async () => ({})),
  deleteRuleAndClearAction: vi.fn(async () => ({})),
  bulkDeleteRulesAction: vi.fn(async () => ({})),
  bulkSetDisabledAction: vi.fn(async () => ({})),
  setRuleDisabledAction: vi.fn(async () => ({})),
  applyRuleNowAction: vi.fn(async () => ({})),
  rerunAllAction: vi.fn(async () => ({})),
  previewRerunAllAction: vi.fn(async () => ({ eligible: 10, wouldChange: 4 })),
  previewRuleClearAction: vi.fn(async () => ({ affected: 41, kind: 'category' as const })),
  installCanadianPackAction: vi.fn(async () => ({})),
  removeCanadianPackAction: vi.fn(async () => ({})),
  applyCanadianPackUpdateAction: vi.fn(async () => ({})),
}));

// v1.56.1: an Always ask rule's row reuses the Transactions dialog's Send back action.
vi.mock('@/app/(app)/transactions/actions', () => ({
  sendBackToReviewAction: vi.fn(async () => ({})),
}));

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

function category(over: Partial<CategoryRecord> = {}): CategoryRecord {
  return {
    id: 1, name: 'Coffee', parentId: null, icon: null, color: null, isIncome: false, isArchived: false,
    sortOrder: 0, taxRelevant: false, ...over,
  };
}

function rule(over: Partial<MerchantRuleRecord> = {}): MerchantRuleRecord {
  return {
    id: 1, pattern: 'TIM HORTONS', matchType: 'exact', ruleKind: 'category', categoryId: 1, renameTo: null,
    createdBy: null, hitCount: 0, lastUsedAt: null, createdAt: '2026-08-16T00:00:00.000Z', lastModifiedBy: null,
    disabledAt: null, packSource: null, packVersion: null, installedAt: null,
    amountMinCents: null, amountMaxCents: null, attributedUserId: null, corrections: 0, switchedFrom: null, categoryArchived: false, ...over,
  };
}

function updateDiffFixture(over: Partial<CanadianPackUpdateDiff> = {}): CanadianPackUpdateDiff {
  return {
    fromVersion: 1,
    toVersion: 2,
    added: [],
    changed: [],
    removed: [],
    skippedEdited: [],
    editedAway: [],
    unchangedCount: 180,
    ...over,
  };
}

function baseProps(overrides: Partial<Parameters<typeof MerchantRulesClient>[0]> = {}): Parameters<typeof MerchantRulesClient>[0] {
  return {
    categories: [category()],
    rows: [rule()],
    total: 1,
    page: 1,
    pageCount: 1,
    currentQuery: '',
    searchValue: '',
    activeKind: null,
    redundantOnly: false,
    presetOnly: false,
    presetCount: 0,
    kindCounts: { category: 1, transfer: 0, rename: 0, not_transfer: 0, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 0 },
    people: [],
    redundantCount: 0,
    impactCounts: {},
    redundantByRuleId: {},
    rulesPackRows: [],
    canadianPack: { installed: false, installedVersion: null, bundledVersion: 1, updateAvailable: false, presentCount: 0, totalCount: 190, noticeDismissed: false },
    canadianInstallPreview: { totalRules: 190, categoryRules: 174, renameRules: 16, wouldWrite: 190, alreadyPresent: 0 },
    canadianRemovalPreview: null,
    canadianUpdateDiff: null,
    ...overrides,
  };
}

function openRowMenu(name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${escaped}`) }));
}

describe('MerchantRulesClient — rendering the row', () => {
  it('shows the pattern, kind badge, category label and the live impact figure', () => {
    render(<MerchantRulesClient {...baseProps({ impactCounts: { 1: 7 } })} />);
    expect(screen.getByText('TIM HORTONS')).toBeTruthy();
    expect(screen.getByText('Category')).toBeTruthy();
    expect(screen.getByText('Coffee')).toBeTruthy();
    expect(screen.getByText('7 transactions')).toBeTruthy();
    expect(screen.getByText('enabled')).toBeTruthy();
  });

  it('marks a category rule whose category is archived as not applied, instead of enabled', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ categoryArchived: true })] })} />);
    expect(screen.getByText('Category archived, not applied')).toBeTruthy();
    expect(screen.queryByText('enabled')).toBeNull();
  });

  it('shows a disabled badge, and never an Apply now item, for a disabled rule', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ disabledAt: '2026-08-20T00:00:00.000Z' })] })} />);
    expect(screen.getByText('disabled')).toBeTruthy();
    openRowMenu('Actions for TIM HORTONS');
    expect(screen.queryByRole('menuitem', { name: /apply now/i })).toBeNull();
    expect(screen.getByRole('menuitem', { name: /enable/i })).toBeTruthy();
  });

  /**
   * v1.27.0, owner finding: this used to name only the covering rule's ID, in a `title` attribute
   * nobody sees without hovering -- a household cannot judge "is this safe to delete" from a
   * number alone. The row now shows the covering rule's own pattern and match type in view.
   */
  it('shows a redundant badge naming the covering rule\'s pattern and match type, in view', () => {
    render(<MerchantRulesClient {...baseProps({ redundantByRuleId: { 1: { id: 42, pattern: 'IGA', matchType: 'word' } } })} />);
    expect(screen.getByText('covered by word "IGA"')).toBeTruthy();
    expect(screen.getByTitle('Already covered by the word rule "IGA"')).toBeTruthy();
  });

  it('renders a rename rule showing its rename target, not a category', () => {
    render(
      <MerchantRulesClient
        {...baseProps({ rows: [rule({ ruleKind: 'rename', categoryId: null, renameTo: "McDonald's" })], kindCounts: { category: 0, transfer: 0, rename: 1, not_transfer: 0, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 0 } })}
      />,
    );
    expect(screen.getByText("McDonald's")).toBeTruthy();
    expect(screen.getByText('Rename')).toBeTruthy();
  });

  it('shows an empty state, with a clear-filters action, when nothing matches', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [], total: 0 })} />);
    expect(screen.getByText(/no rules match this filter/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /clear filters/i })).toBeTruthy();
  });
});

describe('MerchantRulesClient — filter chips and search (item 10)', () => {
  it('renders one chip per kind, with counts, and highlights the active one', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          activeKind: 'rename',
          kindCounts: { category: 5, transfer: 2, rename: 3, not_transfer: 1, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    expect(screen.getByText('All (11)')).toBeTruthy();
    expect(screen.getByText('Category (5)')).toBeTruthy();
    expect(screen.getByText('Rename (3)')).toBeTruthy();
    expect(screen.getByText('Transfer (2)')).toBeTruthy();
    expect(screen.getByText('Not a transfer (1)')).toBeTruthy();
    const renameLink = screen.getByText('Rename (3)').closest('a')!;
    expect(renameLink.getAttribute('href')).toContain('kind=rename');
  });

  it('shows a Redundant chip only when at least one rule is redundant', () => {
    const { rerender } = render(<MerchantRulesClient {...baseProps({ redundantCount: 0 })} />);
    expect(screen.queryByText(/Redundant/)).toBeNull();
    rerender(<MerchantRulesClient {...baseProps({ redundantCount: 4 })} />);
    expect(screen.getByText('Redundant (4)')).toBeTruthy();
  });

  /**
   * v1.27.0, owner finding: a warning banner that catches the eye without saying what to do about it -- a
   * redundant rule changes NO categorization today, so 'warning' overstated it. Checked on the
   * rendered class list rather than a snapshot, since Pill's TONE_CLASS map is what actually
   * decides the colour (see Pill.tsx).
   */
  it('the Redundant chip is never warning-toned, active or not', () => {
    const { rerender } = render(<MerchantRulesClient {...baseProps({ redundantCount: 4, redundantOnly: false })} />);
    expect(screen.getByText('Redundant (4)').className).not.toMatch(/warning/);
    rerender(<MerchantRulesClient {...baseProps({ redundantCount: 4, redundantOnly: true })} />);
    expect(screen.getByText('Redundant (4)').className).not.toMatch(/warning/);
  });

  it('the search box carries the current search value', () => {
    render(<MerchantRulesClient {...baseProps({ searchValue: 'WALMART' })} />);
    expect((screen.getByLabelText(/search by pattern/i) as HTMLInputElement).value).toBe('WALMART');
  });
});

/**
 * v1.27.0, owner finding in full: nobody could tell what a redundant rule does on the merchant
 * rules page, or whether it does any harm; the yellow banner caught the eye without saying what to
 * do, and the user needed a clearer explanation. The explanation used to be the last sentence of
 * a long PageGuide paragraph, out of view unless that panel was expanded, and the chip itself said
 * nothing. This block pins the in-view explanation (both halves) and the Delete these N action
 * that follows from it -- reusing the SAME bulk-delete confirm the multi-select toolbar already
 * uses, not a second delete mechanism.
 */
describe('MerchantRulesClient — the redundant filter explains itself and offers an action (v1.27.0)', () => {
  function redundantProps(overrides: Partial<Parameters<typeof MerchantRulesClient>[0]> = {}) {
    return baseProps({
      redundantCount: 3,
      redundantOnly: true,
      rows: [rule({ id: 1 }), rule({ id: 2, pattern: 'WENDYS' })],
      // Rule 3 is redundant but not on THIS page -- redundantByRuleId carries every redundant
      // rule regardless of pagination (see that prop's own docblock), and Delete these N has to
      // act on all of them, not just the ones currently rendered.
      redundantByRuleId: {
        1: { id: 10, pattern: 'WAL', matchType: 'contains' },
        2: { id: 10, pattern: 'WAL', matchType: 'contains' },
        3: { id: 10, pattern: 'WAL', matchType: 'contains' },
      },
      ...overrides,
    });
  }

  it('renders no explanation or Delete action when the filter is not active', () => {
    render(<MerchantRulesClient {...redundantProps({ redundantOnly: false })} />);
    expect(screen.queryByText(/changes nothing about how transactions are categorized today/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /delete these/i })).toBeNull();
  });

  it('states both halves -- nothing changes today, and the later risk if the broader rule is edited', () => {
    render(<MerchantRulesClient {...redundantProps()} />);
    expect(screen.getByText(/changes nothing about how transactions are categorized today/i)).toBeTruthy();
    expect(screen.getByText(/keeps overriding it for that one merchant string/i)).toBeTruthy();
  });

  it('offers Delete these N, naming the total redundant count', () => {
    render(<MerchantRulesClient {...redundantProps()} />);
    expect(screen.getByRole('button', { name: 'Delete these 3' })).toBeTruthy();
  });

  it('Delete these N opens the SAME bulk-delete confirm dialog used by multi-select, stating the count and every redundant id -- including one off the current page', () => {
    render(<MerchantRulesClient {...redundantProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete these 3' }));
    const dialog = screen.getByRole('dialog', { name: /delete 3 rules/i });
    const idsInput = dialog.querySelector('input[name="ids"]') as HTMLInputElement | null;
    expect(idsInput?.value).toBe('1,2,3');
  });

  it('Cancel writes nothing', async () => {
    const { bulkDeleteRulesAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(<MerchantRulesClient {...redundantProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete these 3' }));
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(bulkDeleteRulesAction).not.toHaveBeenCalled();
  });

  it('confirming deletes exactly those rules', async () => {
    const { bulkDeleteRulesAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(<MerchantRulesClient {...redundantProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete these 3' }));
    fireEvent.click(screen.getByRole('button', { name: /delete permanently/i }));
    expect(bulkDeleteRulesAction).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('MerchantRulesClient — paging', () => {
  it('shows Prev and Next, correctly bounded, across a page count', () => {
    render(<MerchantRulesClient {...baseProps({ page: 2, pageCount: 3, total: 60 })} />);
    expect(screen.getByText('Page 2 of 3 · 60 rules')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Prev' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Next' })).toBeTruthy();
  });

  it('hides Prev on the first page and Next on the last', () => {
    render(<MerchantRulesClient {...baseProps({ page: 1, pageCount: 2, total: 40 })} />);
    expect(screen.queryByRole('link', { name: 'Prev' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Next' })).toBeTruthy();
  });
});

describe('MerchantRulesClient — multi-select and bulk delete states its real consequence (item 10)', () => {
  it('selecting a row reveals the bulk toolbar with the right count', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ id: 1 }), rule({ id: 2, pattern: 'WENDYS' })] })} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select rule TIM HORTONS' }));
    expect(screen.getByText('1 selected')).toBeTruthy();
  });
});

/**
 * Asked 2026-08-31: this confirm moved from a plain bordered div under the toolbar to a
 * RowDialog (see that component's own docblock, and merchant-rules-client.tsx's bulkDeleteDialog
 * docblock, for why: page-level, a multi-row selection rather than one row to keep looking at,
 * and a real consequence to read first). The shell RowDialog itself owes every caller -- role,
 * aria-modal, Escape, backdrop, focus trap, focus-restore-to-trigger -- is asserted once, in full,
 * against the split editor in transactions-client.test.tsx (its first caller); this block only
 * pins THIS dialog's own content: the disclaimer wording is unchanged from the pre-dialog version.
 */
describe('MerchantRulesClient — bulk delete confirm (RowDialog, item 10)', () => {
  it('opens a labelled dialog naming how many rules it will delete', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ id: 1 }), rule({ id: 2, pattern: 'WENDYS' })] })} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select rule TIM HORTONS' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select rule WENDYS' }));
    fireEvent.click(screen.getByRole('button', { name: /delete selected/i }));
    expect(screen.getByRole('dialog', { name: /delete 2 rules/i })).toBeTruthy();
  });

  it('states how many TRANSACTIONS a bulk delete of rename rules will revert, not just the rule count', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ id: 1, ruleKind: 'rename', categoryId: null, renameTo: "McDonald's" }), rule({ id: 2, ruleKind: 'rename', categoryId: null, renameTo: "Wendy's", pattern: 'WENDYS' })],
          impactCounts: { 1: 5, 2: 3 },
        })}
      />,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select rule TIM HORTONS' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select rule WENDYS' }));
    fireEvent.click(screen.getByRole('button', { name: /delete selected/i }));
    expect(screen.getByText(/8 transactions using a rename rule among them will revert/)).toBeTruthy();
  });

  it('a non-rename bulk selection says the delete cannot be undone, with no invented transaction count', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ id: 1 })] })} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select rule TIM HORTONS' }));
    fireEvent.click(screen.getByRole('button', { name: /delete selected/i }));
    expect(screen.getByText(/this cannot be undone/i)).toBeTruthy();
  });

  it('cancelling the bulk delete confirm submits nothing and closes the dialog', async () => {
    const { bulkDeleteRulesAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ id: 1 })] })} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select rule TIM HORTONS' }));
    fireEvent.click(screen.getByRole('button', { name: /delete selected/i }));
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: /delete permanently/i })).toBeNull();
    expect(bulkDeleteRulesAction).not.toHaveBeenCalled();
  });
});

describe('MerchantRulesClient — the rule dialog (RowDialog, item 10)', () => {
  it('"New rule" opens a blank dialog', () => {
    render(<MerchantRulesClient {...baseProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'New rule' }));
    expect(screen.getByRole('dialog', { name: /new merchant rule/i })).toBeTruthy();
    expect((screen.getByPlaceholderText('WALMART') as HTMLInputElement).value).toBe('');
  });

  it('Edit opens the dialog pre-filled with this row\'s own values', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ pattern: 'WALMART' })] })} />);
    openRowMenu('Actions for WALMART');
    fireEvent.click(screen.getByRole('menuitem', { name: /^edit$/i }));
    expect(screen.getByRole('dialog', { name: /edit rule for "walmart"/i })).toBeTruthy();
    expect((screen.getByPlaceholderText('WALMART') as HTMLInputElement).value).toBe('WALMART');
  });

  it('Edit shows the rule\'s archived category labelled (archived) and keeps it selected', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          categories: [category({ id: 1, name: 'Coffee', isArchived: true }), category({ id: 2, name: 'Groceries' })],
          rows: [rule({ categoryId: 1, categoryArchived: true })],
        })}
      />,
    );
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: /^edit$/i }));
    const select = screen.getByRole('dialog').querySelector('select[name="categoryId"]') as HTMLSelectElement;
    expect(select.value).toBe('1');
    expect(Array.from(select.options).some((o) => o.textContent === 'Coffee (archived)')).toBe(true);
  });

  /** v1.57.2: the one picker rule -- the held archived category is shown, disabled, after the live ones. */
  it("lists the rule's archived category after the live ones, disabled", () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          categories: [category({ id: 1, name: 'Coffee', isArchived: true }), category({ id: 2, name: 'Groceries' })],
          rows: [rule({ categoryId: 1, categoryArchived: true })],
        })}
      />,
    );
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: /^edit$/i }));
    const select = screen.getByRole('dialog').querySelector('select[name="categoryId"]') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => [o.value, o.disabled])).toEqual([
      ['', false],
      ['2', false],
      ['1', true],
    ]);
  });

  it('offers no archived category the rule is not on', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          categories: [
            category({ id: 1, name: 'Coffee', isArchived: true }),
            category({ id: 2, name: 'Groceries' }),
            category({ id: 3, name: 'Fuel', isArchived: true }),
          ],
          rows: [rule({ categoryId: 1, categoryArchived: true })],
        })}
      />,
    );
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: /^edit$/i }));
    const select = screen.getByRole('dialog').querySelector('select[name="categoryId"]') as HTMLSelectElement;
    const labels = Array.from(select.options).map((o) => o.textContent);
    expect(labels.some((l) => l?.includes('Fuel'))).toBe(false);
    expect(labels.some((l) => l === 'Groceries')).toBe(true);
  });

  it('closing the dialog removes it', () => {
    render(<MerchantRulesClient {...baseProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'New rule' }));
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

/**
 * v1.25.0 (backlog item 18). Both halves of the same promise, at the two surfaces that make it:
 * the rule dialog, which is where a household decides to replace a preset rule, and the update
 * review, which is where the pack would otherwise put the original back. Every assertion here is
 * about a sentence, not a layout, because the recurring failure in this area has been a dialog
 * that said something the code did not do.
 */
describe('MerchantRulesClient — replacing a preset rule under a new pattern (item 18)', () => {
  it('the edit dialog submits the row id, which is what lets a re-key inherit the preset origin', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ id: 42, pattern: 'TIM HORTONS', packSource: 'canadian-merchants', packVersion: 2 })] })} />);
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: /^edit$/i }));
    const dialog = screen.getByRole('dialog', { name: /edit rule for "tim hortons"/i });
    const hidden = dialog.querySelector('input[name="fromRuleId"]') as HTMLInputElement | null;
    expect(hidden).not.toBeNull();
    expect(hidden?.value).toBe('42');
  });

  it('a brand-new rule submits no row id -- there is nothing for it to descend from', () => {
    render(<MerchantRulesClient {...baseProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'New rule' }));
    const dialog = screen.getByRole('dialog', { name: /new merchant rule/i });
    expect(dialog.querySelector('input[name="fromRuleId"]')).toBeNull();
  });

  it('only a preset rule is told that a later pack update will leave the replacement alone', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ pattern: 'TIM HORTONS', packSource: 'canadian-merchants', packVersion: 2 })] })} />);
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: /^edit$/i }));
    const dialog = screen.getByRole('dialog', { name: /edit rule for "tim hortons"/i });
    expect(dialog.textContent).toMatch(/creates a separate rule rather than renaming this one in place/i);
    expect(dialog.textContent).toMatch(/came from the preset pack/i);
    expect(dialog.textContent).toMatch(/leaves your version alone instead of adding this one back/i);
  });

  it('a rule the household wrote gets the re-key note without any preset promise attached to it', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ pattern: 'CORNER STORE', packSource: null })] })} />);
    openRowMenu('Actions for CORNER STORE');
    fireEvent.click(screen.getByRole('menuitem', { name: /^edit$/i }));
    const dialog = screen.getByRole('dialog', { name: /edit rule for "corner store"/i });
    expect(dialog.textContent).toMatch(/creates a separate rule rather than renaming this one in place/i);
    expect(dialog.textContent).not.toMatch(/preset pack/i);
  });
});

describe('MerchantRulesClient — per-rule Apply now (item 11: scoped, understandable, safe)', () => {
  it('offers Apply now, labelled with the live impact figure already on the row, for an enabled non-rename rule', async () => {
    const { applyRuleNowAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ ruleKind: 'category' })], impactCounts: { 1: 6 } })} />);
    openRowMenu('Actions for TIM HORTONS');
    const item = screen.getByRole('menuitem', { name: /apply now \(6 would affect\)/i });
    fireEvent.click(item);
    expect(applyRuleNowAction).toHaveBeenCalled();
  });

  it('never offers Apply now for a rename rule -- it is already retroactive', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ ruleKind: 'rename', categoryId: null, renameTo: "McDonald's" })] })} />);
    openRowMenu('Actions for TIM HORTONS');
    expect(screen.queryByRole('menuitem', { name: /apply now/i })).toBeNull();
  });
});

/**
 * v1.24.0 (asked 2026-09-01: re-run should open a dialogue, a blurred popup with a proper
 * disclaimer). The preview-then-confirm behaviour item 11 built is unchanged; it moved
 * from an inline strip into a RowDialog and gained the all-time/date-range choice. See
 * RunRulesDialog's own docblock in merchant-rules-client.tsx (and the retired carve-out in
 * RowDialog.tsx) for why the earlier "this one stays inline" reasoning was reversed.
 */
describe('MerchantRulesClient — Run rules now (dialog 4, RowDialog, v1.24.0)', () => {
  it('opens a labelled dialog stating the preview counts, and a Cancel that never submits', async () => {
    const { rerunAllAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(<MerchantRulesClient {...baseProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Re-run rules' }));
    const dialog = screen.getByRole('dialog', { name: /run rules now\?/i });
    // The eligible/wouldChange numbers render split across <strong> tags (real UI, not a test
    // artifact), so a single getByText regex cannot span them -- check the dialog's whole
    // rendered text instead of one of its child nodes.
    await screen.findByText(/would actually change/);
    const text = dialog.textContent ?? '';
    expect(text).toMatch(/look at\s*10\s*transaction/);
    expect(text).toMatch(/about\s*4\s*would actually change/);
    // The disclosure has to match ELIGIBLE, not flatter it: a hand-categorized row, a split row
    // and a row a rule already settled are all skipped.
    expect(text).toMatch(/categorized by hand, split into parts, or that a rule has already settled/);
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(rerunAllAction).not.toHaveBeenCalled();
  });

  it('defaults to All time and reveals two date inputs when Date range is chosen', async () => {
    const { previewRerunAllAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(<MerchantRulesClient {...baseProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Re-run rules' }));
    expect((screen.getByRole('radio', { name: 'All time' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByLabelText('From')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Date range' }));
    expect(screen.getByLabelText('From')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-01-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-03-31' } });
    // The count is re-previewed for the narrowed range, not left showing the all-time figure.
    await screen.findByText(/would actually change/);
    expect(previewRerunAllAction).toHaveBeenCalledWith('2026-01-01', '2026-03-31');
  });

  it('refuses a backwards range in the dialog rather than after submitting', () => {
    render(<MerchantRulesClient {...baseProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Re-run rules' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Date range' }));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-03-31' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-01-01' } });
    expect(screen.getByRole('alert').textContent).toMatch(/ends before it starts/);
    expect((screen.getByRole('button', { name: 'Run rules' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

/**
 * v1.24.0, dialogs 1-3. The report was that deleting a rule left the transactions it had
 * already changed exactly as the rule made them, with nothing on screen saying so ("user deletes
 * the rule but nothing gets fixed"). The fix is two menu items and three dialogs whose copy is
 * kind-true: a category/transfer clear genuinely cannot be undone (nothing records the previous
 * category), while a rename revert genuinely can be described as restoring the bank's own text.
 * The shell RowDialog owes every caller -- role, aria-modal, Escape, backdrop, focus trap,
 * focus-restore -- is asserted once, in full, against the split editor in
 * transactions-client.test.tsx; these tests pin THIS content.
 */
describe('MerchantRulesClient — Delete this rule? (dialog 1, v1.24.0)', () => {
  it('replaces the window.confirm with a dialog saying what a plain delete does NOT change', () => {
    render(<MerchantRulesClient {...baseProps()} />);
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete rule' }));
    const dialog = screen.getByRole('dialog', { name: /delete this rule\?/i });
    expect(dialog.textContent).toMatch(/cannot be undone/i);
    expect(dialog.textContent).toMatch(/Transactions it already changed keep what it gave them/);
  });

  it('cancelling submits nothing and closes', async () => {
    const { deleteRuleAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(<MerchantRulesClient {...baseProps()} />);
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete rule' }));
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(deleteRuleAction).not.toHaveBeenCalled();
  });

  it('a not-a-transfer override also warns that the card-payment patterns can re-flag the merchant', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ ruleKind: 'not_transfer', categoryId: null })],
          kindCounts: { category: 0, transfer: 0, rename: 0, not_transfer: 1, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete rule' }));
    expect(screen.getByRole('dialog').textContent).toMatch(/card-payment patterns can flag that merchant as a transfer again/);
  });

  it('never offers the clear option for a not-a-transfer rule -- clearing it would re-flag money as transfers', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ ruleKind: 'not_transfer', categoryId: null })],
          kindCounts: { category: 0, transfer: 0, rename: 0, not_transfer: 1, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    openRowMenu('Actions for TIM HORTONS');
    expect(screen.queryByRole('menuitem', { name: /clear from transactions/i })).toBeNull();
  });
});

describe('MerchantRulesClient — Delete rule and clear it from transactions (dialog 2, v1.24.0)', () => {
  it('states the server-side count, the no-undo warning and that other rules are not re-run', async () => {
    render(<MerchantRulesClient {...baseProps()} />);
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: /clear from transactions/i }));
    expect(screen.getByRole('dialog', { name: /delete rule and clear it from transactions\?/i })).toBeTruthy();
    await screen.findByText(/41 transactions were categorized by this rule/);
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).toMatch(/This cannot be undone/);
    expect(text).toMatch(/returns them to Needs review/);
    expect(text).toMatch(/is not recorded and cannot be brought back/);
    expect(text).toMatch(/other rules are not\s+re-run/i);
  });

  /**
   * v1.25.0, owner finding 1. The old sentence ("Other rules are not re-run, so these stay
   * uncategorized until you run rules again") was unqualified and read as "deleting one rule
   * un-categorizes everything". Clearing only ever touches the rows this one rule accounts for, and
   * the paragraph actually describes shadowing -- a second rule that also matches one of them not
   * taking over on its own. The wording is now conditional, so it stops asserting a case that may
   * not apply. See the comment above it in merchant-rules-client.tsx for why the real number is not
   * stated here.
   */
  it('states the shadowing consequence conditionally, never as an unqualified threat', async () => {
    render(<MerchantRulesClient {...baseProps()} />);
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: /clear from transactions/i }));
    await screen.findByText(/41 transactions were categorized by this rule/);
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).toMatch(/If another rule also matches one of these, it will not take over automatically/);
    // The unqualified claim the report read as "everything becomes uncategorized" must be gone.
    expect(text).not.toMatch(/so these stay uncategorized until you run rules again/);
  });

  /**
   * v1.25.0, owner finding 2. A count of zero used to get "This cannot be undone. 0 transactions
   * were categorized by this rule.", three paragraphs of consequence, a date-range picker and a red
   * Delete and clear -- for an action that would change nothing.
   */
  describe('a count of zero is a no-op, and says so', () => {
    async function openAtZero(over: Partial<MerchantRuleRecord> = {}, kind: RuleKind = 'category') {
      const { previewRuleClearAction } = await import('@/app/(app)/settings/merchant-rules/actions');
      vi.mocked(previewRuleClearAction).mockResolvedValue({ affected: 0, kind });
      render(
        <MerchantRulesClient
          {...baseProps({
            rows: [rule(over)],
            kindCounts: {
              category: kind === 'category' ? 1 : 0,
              transfer: kind === 'transfer' ? 1 : 0,
              rename: kind === 'rename' ? 1 : 0,
              not_transfer: 0,
              attribution: kind === 'attribution' ? 1 : 0, recurring: 0, not_recurring: 0, always_ask: 0,
            },
          })}
        />,
      );
      openRowMenu('Actions for TIM HORTONS');
      fireEvent.click(
        screen.getByRole('menuitem', { name: kind === 'rename' ? 'Delete rule' : /clear from transactions/i }),
      );
      return screen.findByText(/nothing to clear|no descriptions to restore/i);
    }

    it('a category rule says there is nothing to clear, in one line', async () => {
      await openAtZero();
      const text = screen.getByRole('dialog').textContent ?? '';
      expect(text).toMatch(/No transactions were categorized by this rule, so there is nothing to clear/);
      expect(text).toMatch(/Deleting it removes the rule and nothing else/);
      // None of the consequence paragraphs, and not the leading warning that reads as nonsense at 0.
      expect(text).not.toMatch(/This cannot be undone/);
      expect(text).not.toMatch(/returns them to Needs review/);
      expect(text).not.toMatch(/If another rule also matches/);
    });

    it('offers an ordinary delete, never a destructive-styled button, and no date range', async () => {
      const { deleteRuleAction, deleteRuleAndClearAction } = await import('@/app/(app)/settings/merchant-rules/actions');
      await openAtZero();
      // No date range: there is nothing for a range to narrow.
      expect(screen.queryByRole('radio', { name: 'Date range' })).toBeNull();
      expect(screen.queryByRole('radio', { name: 'All time' })).toBeNull();

      const button = screen.getByRole('button', { name: 'Delete rule' });
      expect(screen.queryByRole('button', { name: /delete and clear/i })).toBeNull();
      expect(button.className).not.toMatch(/danger/);

      // And it submits the ORDINARY delete, so the result message does not report clearing nothing.
      fireEvent.click(button);
      expect(deleteRuleAndClearAction).not.toHaveBeenCalled();
      expect(deleteRuleAction).toHaveBeenCalled();
    });

    it('a transfer rule at zero uses its own wording, not the category one', async () => {
      await openAtZero({ ruleKind: 'transfer', categoryId: null }, 'transfer');
      const text = screen.getByRole('dialog').textContent ?? '';
      expect(text).toMatch(/No transactions are flagged as a transfer by this rule, so there is nothing to clear/);
      expect(text).not.toMatch(/were categorized by this rule/);
      expect(text).not.toMatch(/Clearing removes the transfer flag/);
      expect(screen.queryByRole('button', { name: /delete and clear/i })).toBeNull();
    });

    it('a rename rule at zero promises nothing about descriptions it never changed', async () => {
      await openAtZero({ ruleKind: 'rename', categoryId: null, renameTo: "McDonald's" }, 'rename');
      const text = screen.getByRole('dialog').textContent ?? '';
      expect(text).toMatch(/This rule has not renamed any transactions, so there are no descriptions to restore/);
      expect(text).not.toMatch(/go back to the text from your bank/);
      expect(screen.queryByRole('button', { name: /delete and restore/i })).toBeNull();
      expect(screen.getByRole('button', { name: 'Delete rule' })).toBeTruthy();
    });

    it('the title stops promising to clear transactions when there are none', async () => {
      await openAtZero();
      expect(screen.queryByRole('dialog', { name: /clear it from transactions/i })).toBeNull();
      expect(screen.getByRole('dialog', { name: /delete this rule\?/i })).toBeTruthy();
    });
  });

  it('re-previews the count against a chosen date range', async () => {
    const { previewRuleClearAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    vi.mocked(previewRuleClearAction).mockResolvedValue({ affected: 7, kind: 'category' as const });
    render(<MerchantRulesClient {...baseProps()} />);
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: /clear from transactions/i }));
    fireEvent.click(screen.getByRole('radio', { name: 'Date range' }));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-02-01' } });
    await screen.findByText(/7 transactions were categorized by this rule/);
    expect(previewRuleClearAction).toHaveBeenCalledWith(1, '2026-02-01', null);
  });

  it('a transfer rule says the flag is being cleared, never a category', async () => {
    const { previewRuleClearAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    vi.mocked(previewRuleClearAction).mockResolvedValue({ affected: 3, kind: 'transfer' as const });
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ ruleKind: 'transfer', categoryId: null })],
          kindCounts: { category: 0, transfer: 1, rename: 0, not_transfer: 0, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: /clear from transactions/i }));
    await screen.findByText(/3 transactions are flagged as a transfer by this rule/);
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).toMatch(/Clearing removes the transfer flag/);
    expect(text).not.toMatch(/removes their category/);
  });

  it('cancelling mutates nothing', async () => {
    const { deleteRuleAndClearAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(<MerchantRulesClient {...baseProps()} />);
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: /clear from transactions/i }));
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(deleteRuleAndClearAction).not.toHaveBeenCalled();
  });
});

describe('MerchantRulesClient — Delete rule and restore original descriptions (dialog 3, v1.24.0)', () => {
  it('promises the bank text back, states the count, and offers NO date range', async () => {
    const { previewRuleClearAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    vi.mocked(previewRuleClearAction).mockResolvedValue({ affected: 128, kind: 'rename' as const });
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ ruleKind: 'rename', categoryId: null, renameTo: "McDonald's" })],
          kindCounts: { category: 0, transfer: 0, rename: 1, not_transfer: 0, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete rule' }));
    expect(screen.getByRole('dialog', { name: /delete rule and restore original descriptions\?/i })).toBeTruthy();
    await screen.findByText(/128 of them/);
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).toMatch(/go back to the text from your bank/);
    expect(text).toMatch(/No date range/);
    // A rename revert is genuinely reversible in fact, so it must NOT borrow the other kinds'
    // "this cannot be undone" warning about the transactions -- only deleting the rule is final.
    expect(text).toMatch(/Deleting the rule cannot be undone/);
    expect(screen.queryByRole('radio', { name: 'Date range' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete and restore' })).toBeTruthy();
  });

  it('a rename rule offers ONE delete item, since deleting it already reverts its rows', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ ruleKind: 'rename', categoryId: null, renameTo: "McDonald's" })],
          kindCounts: { category: 0, transfer: 0, rename: 1, not_transfer: 0, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    openRowMenu('Actions for TIM HORTONS');
    expect(screen.queryByRole('menuitem', { name: /clear from transactions/i })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Delete rule' })).toBeTruthy();
  });

  it('cancelling mutates nothing', async () => {
    const { deleteRuleAndClearAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ ruleKind: 'rename', categoryId: null, renameTo: "McDonald's" })],
          kindCounts: { category: 0, transfer: 0, rename: 1, not_transfer: 0, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    openRowMenu('Actions for TIM HORTONS');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete rule' }));
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(deleteRuleAndClearAction).not.toHaveBeenCalled();
  });
});

describe('MerchantRulesClient — sharing a rules pack still lives on this page (moved off Managers)', () => {
  it('renders the pack panel', () => {
    render(<MerchantRulesClient {...baseProps()} />);
    expect(screen.getByText(/share rules with another install/i)).toBeTruthy();
  });
});

/**
 * Asked 2026-08-31: the Canadian pack panel's three confirmations (install, remove-all,
 * review-update) moved from inline disclosures to RowDialog -- see canadian-pack-panel.tsx's own
 * docblock, and RowDialog's, for why. The shell RowDialog owes every caller (role, aria-modal,
 * Escape, backdrop, focus trap, focus-restore) is asserted once, in full, against the split editor
 * in transactions-client.test.tsx (its first caller) -- these three blocks only pin each dialog's
 * own CONTENT: the disclaimer wording, the remove-consequence count and the update diff are every
 * one carried over unchanged from the v1.23.0 inline version, so these assertions are the same
 * substance that version's own text was, just read out of a dialog now instead of a bordered div.
 */
describe('MerchantRulesClient — Canadian pack panel: persistent status line stays outside any dialog', () => {
  it('renders "not installed" as plain page content, with no dialog open', () => {
    render(<MerchantRulesClient {...baseProps()} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/not installed/)).toBeTruthy();
  });

  it('renders the installed/version/count line as plain page content too', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          canadianPack: { installed: true, installedVersion: 1, bundledVersion: 1, updateAvailable: false, presentCount: 182, totalCount: 190, noticeDismissed: false },
        })}
      />,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/installed, v1 · 182 of 190 present/)).toBeTruthy();
  });
});

describe('MerchantRulesClient — Canadian pack panel: install confirmation (RowDialog)', () => {
  it('Install opens a labelled dialog carrying the write count, the FORTIS/ATCO caveat and the removable-afterward note', () => {
    render(<MerchantRulesClient {...baseProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    const dialog = screen.getByRole('dialog', { name: /install the canadian merchant pack/i });
    expect(dialog.textContent).toMatch(/writes\s*190\s*rules out of 190 in the pack/);
    expect(dialog.textContent).toMatch(/174 categorizations, 16 merchant-name/);
    expect(dialog.textContent).toContain('FORTIS');
    expect(dialog.textContent).toContain('ATCO');
    expect(dialog.textContent).toMatch(/removable afterward with the Remove all button/);
  });

  it('reports how many already-present patterns are left untouched, only when there are any', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          canadianInstallPreview: { totalRules: 190, categoryRules: 174, renameRules: 16, wouldWrite: 185, alreadyPresent: 5 },
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    expect(screen.getByText(/5 patterns you already have will be left exactly as they are/)).toBeTruthy();
  });

  it('Cancel closes the install dialog and calls nothing', async () => {
    const { installCanadianPackAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(<MerchantRulesClient {...baseProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(installCanadianPackAction).not.toHaveBeenCalled();
  });

  it('Install now submits the install action', async () => {
    const { installCanadianPackAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(<MerchantRulesClient {...baseProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    fireEvent.click(screen.getByRole('button', { name: 'Install now' }));
    expect(installCanadianPackAction).toHaveBeenCalled();
  });
});

describe('MerchantRulesClient — Canadian pack panel: remove confirmation (RowDialog)', () => {
  const installedState: CanadianPackState = {
    installed: true,
    installedVersion: 1,
    bundledVersion: 1,
    updateAvailable: false,
    presentCount: 190,
    totalCount: 190, noticeDismissed: false,
  };

  it('Remove all opens a labelled dialog stating the rule count and the transaction-revert consequence', () => {
    render(
      <MerchantRulesClient
        {...baseProps({ canadianPack: installedState, canadianRemovalPreview: { ruleCount: 190, transactionsRevert: 12 } })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove all' }));
    const dialog = screen.getByRole('dialog', { name: /remove the canadian merchant pack/i });
    expect(dialog.textContent).toMatch(/Remove 190 preset rules\?/);
    expect(dialog.textContent).toMatch(/12 transactions using a preset rename will revert to the bank's wording/);
    expect(dialog.textContent).toMatch(/A rule you edited since installing is not touched/);
  });

  it('says the removal cannot be undone when no rename rule would revert anything', () => {
    render(
      <MerchantRulesClient
        {...baseProps({ canadianPack: installedState, canadianRemovalPreview: { ruleCount: 190, transactionsRevert: 0 } })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove all' }));
    expect(screen.getByText(/this cannot be undone/i)).toBeTruthy();
  });

  it('Cancel closes it without calling the remove action', async () => {
    const { removeCanadianPackAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(
      <MerchantRulesClient
        {...baseProps({ canadianPack: installedState, canadianRemovalPreview: { ruleCount: 190, transactionsRevert: 0 } })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove all' }));
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(removeCanadianPackAction).not.toHaveBeenCalled();
  });

  it('Remove permanently submits the remove action', async () => {
    const { removeCanadianPackAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(
      <MerchantRulesClient
        {...baseProps({ canadianPack: installedState, canadianRemovalPreview: { ruleCount: 190, transactionsRevert: 0 } })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove all' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove permanently' }));
    expect(removeCanadianPackAction).toHaveBeenCalled();
  });
});

describe('MerchantRulesClient — Canadian pack panel: update review (RowDialog)', () => {
  const updateAvailableState: CanadianPackState = {
    installed: true,
    installedVersion: 1,
    bundledVersion: 2,
    updateAvailable: true,
    presentCount: 190,
    totalCount: 190, noticeDismissed: false,
  };

  it('Update opens a labelled dialog naming the target version, keeping the "What vX changes" heading and every section of the diff', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          canadianPack: updateAvailableState,
          canadianUpdateDiff: updateDiffFixture({
            added: [{ pattern: 'PETRO CANADA', matchType: 'contains', ruleKind: 'category', categoryLabel: 'Gas', renameTo: null }],
            changed: [{ pattern: 'ESSO', matchType: 'contains', ruleKind: 'rename', before: 'Esso', after: 'ESSO Gas Station' }],
            removed: [{ pattern: 'OLDCO', matchType: 'exact', ruleKind: 'category', categoryLabel: 'Misc', renameTo: null }],
            skippedEdited: [{ pattern: 'TIM HORTONS', matchType: 'exact', ruleKind: 'category', categoryLabel: 'Coffee', renameTo: null }],
            unchangedCount: 175,
          }),
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    const dialog = screen.getByRole('dialog', { name: /update the canadian merchant pack to v2/i });
    expect(dialog.textContent).toMatch(/What v2 changes \(currently v1\)/);
    expect(dialog.textContent).toMatch(/1 added:/);
    expect(dialog.textContent).toContain('PETRO CANADA');
    expect(dialog.textContent).toMatch(/1 changed:/);
    expect(dialog.textContent).toContain('ESSO: Esso → ESSO Gas Station');
    expect(dialog.textContent).toMatch(/1 no longer in the pack:/);
    expect(dialog.textContent).toContain('OLDCO');
    expect(dialog.textContent).toMatch(/1 rule left alone/);
    expect(dialog.textContent).toContain('TIM HORTONS');
    expect(dialog.textContent).toMatch(/175 rules unchanged/);
  });

  /**
   * v1.25.0 (item 18). The section that has to be true of walkCanadianPackUpdate: these entries are
   * exactly the ones it moved OUT of `added`, and applyCanadianPackUpdate has no loop that writes
   * them -- so "not added back" and "left exactly as it is" are both statements about code, not
   * reassurance. The match type is named only when it is the thing that changed, which is what
   * keeps a re-key of the match type alone from rendering as "IGA — you have IGA".
   */
  it('the "not added back" section names the pack rule and what the household has instead', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          canadianPack: updateAvailableState,
          canadianUpdateDiff: updateDiffFixture({
            editedAway: [
              {
                pattern: 'TIM HORTONS',
                matchType: 'exact',
                ruleKind: 'category',
                categoryLabel: 'Coffee',
                renameTo: null,
                savedAs: [{ pattern: 'TIM HORTON', matchType: 'exact' }],
              },
            ],
          }),
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    const dialog = screen.getByRole('dialog', { name: /update the canadian merchant pack to v2/i });
    expect(dialog.textContent).toMatch(/1 not added back:/);
    expect(dialog.textContent).toMatch(/you have saved this pack rule as a rule of your own/i);
    expect(dialog.textContent).toMatch(/your version is left exactly as it is/i);
    expect(dialog.textContent).toContain('TIM HORTONS');
    expect(dialog.textContent).toContain('TIM HORTON');
  });

  it('names the match type when that is what the household changed, so the line still explains itself', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          canadianPack: updateAvailableState,
          canadianUpdateDiff: updateDiffFixture({
            editedAway: [
              {
                pattern: 'IGA',
                matchType: 'exact',
                ruleKind: 'category',
                categoryLabel: 'Groceries',
                renameTo: null,
                savedAs: [{ pattern: 'IGA', matchType: 'word' }],
              },
            ],
          }),
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    const dialog = screen.getByRole('dialog', { name: /update the canadian merchant pack to v2/i });
    expect(dialog.textContent).toContain('IGA (word)');
  });

  it('the "not added back" section is absent when nothing was re-keyed', () => {
    render(<MerchantRulesClient {...baseProps({ canadianPack: updateAvailableState, canadianUpdateDiff: updateDiffFixture() })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    expect(screen.getByRole('dialog').textContent).not.toMatch(/not added back/i);
  });

  it('the "also delete" checkbox appears only when something was removed, and toggles', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          canadianPack: updateAvailableState,
          canadianUpdateDiff: updateDiffFixture({
            removed: [{ pattern: 'OLDCO', matchType: 'exact', ruleKind: 'category', categoryLabel: 'Misc', renameTo: null }],
          }),
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    const checkbox = screen.getByRole('checkbox', { name: /also delete the 1 rule no longer in the pack/i }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
  });

  it('the checkbox is absent when nothing was removed', () => {
    render(<MerchantRulesClient {...baseProps({ canadianPack: updateAvailableState, canadianUpdateDiff: updateDiffFixture() })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    expect(screen.queryByRole('checkbox', { name: /also delete/i })).toBeNull();
  });

  it('Cancel closes it without applying the update', async () => {
    const { applyCanadianPackUpdateAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(<MerchantRulesClient {...baseProps({ canadianPack: updateAvailableState, canadianUpdateDiff: updateDiffFixture() })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(applyCanadianPackUpdateAction).not.toHaveBeenCalled();
  });

  it('Apply update submits the update action, its label naming the target version', async () => {
    const { applyCanadianPackUpdateAction } = await import('@/app/(app)/settings/merchant-rules/actions');
    render(<MerchantRulesClient {...baseProps({ canadianPack: updateAvailableState, canadianUpdateDiff: updateDiffFixture() })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply update to v2' }));
    expect(applyCanadianPackUpdateAction).toHaveBeenCalled();
  });
});

/**
 * 2026-09-13 (migration 0024, rulings P19 and P8). Two things a rule can now say that this page
 * could not show or edit: an AMOUNT WINDOW and a PERSON.
 *
 * P19 is the reason the form had to change rather than merely the table. saveRuleAction upserts on
 * the rule's identity with no row id, and the window is now PART of that identity -- so a form that
 * did not post the window would resolve a bounded row's edit to the UNBOUNDED row, write that one
 * instead, and say "Rule saved." The bounded rule would sit there unchanged, still winning on the
 * next import with the answer the household had just tried to change.
 */
describe('MerchantRulesClient — an amount window and a person', () => {
  it('prints the window in the Match column, so a rule that stopped matching explains itself', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ amountMinCents: 12500, amountMaxCents: 15500 })],
          kindCounts: { category: 1, transfer: 0, rename: 0, not_transfer: 0, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    expect(screen.getByText(/\$125\.00\s*[–-]\s*\$155\.00/)).toBeTruthy();
  });

  it('prints an open side as open rather than as a missing number', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ amountMinCents: 12500, amountMaxCents: null })],
          kindCounts: { category: 1, transfer: 0, rename: 0, not_transfer: 0, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    expect(screen.getByText(/\$125\.00 or more/)).toBeTruthy();
  });

  it('names the person a rule sets, and calls a blank one Household', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [
            rule({ id: 1, pattern: 'SAMS GYM', ruleKind: 'attribution', categoryId: null, attributedUserId: 9 }),
            rule({ id: 2, pattern: 'JOINT GYM', ruleKind: 'attribution', categoryId: null, attributedUserId: null }),
          ],
          people: [{ id: 9, name: 'Sam' }],
          kindCounts: { category: 0, transfer: 0, rename: 0, not_transfer: 0, attribution: 2, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    expect(screen.getAllByText('Person').length).toBeGreaterThan(0);
    expect(screen.getByText('Sam')).toBeTruthy();
    expect(screen.getByText('Household')).toBeTruthy();
  });

  it('carries a bounded rule window through the edit form, rather than writing the merchant-wide row', async () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ amountMinCents: 12500, amountMaxCents: 15500 })],
          kindCounts: { category: 1, transfer: 0, rename: 0, not_transfer: 0, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Actions for TIM HORTONS/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    fireEvent.submit(screen.getByTestId('rule-form'));

    await waitFor(() => expect(saveRuleAction).toHaveBeenCalled());
    const formData = vi.mocked(saveRuleAction).mock.calls[0]?.[1] as FormData;
    expect(formData.get('amountMin')).toBe('125.00');
    expect(formData.get('amountMax')).toBe('155.00');
  });

  it('posts the person a person rule names', async () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ pattern: 'SAMS GYM', ruleKind: 'attribution', categoryId: null, attributedUserId: 9 })],
          people: [{ id: 9, name: 'Sam' }],
          kindCounts: { category: 0, transfer: 0, rename: 0, not_transfer: 0, attribution: 1, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Actions for SAMS GYM/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    fireEvent.submit(screen.getByTestId('rule-form'));

    await waitFor(() => expect(saveRuleAction).toHaveBeenCalled());
    const formData = vi.mocked(saveRuleAction).mock.calls[0]?.[1] as FormData;
    expect(formData.get('ruleKind')).toBe('attribution');
    expect(formData.get('attributedUserId')).toBe('9');
  });

  /**
   * Ruling P12. Clearing a person rule would write NULL, which is Household rather than
   * "undecided" -- so it asserts something instead of reverting anything, and nothing records who
   * the row was on before. The same treatment not_transfer already gets on this page.
   */
  it('offers delete but never delete-and-clear on a person rule', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ pattern: 'SAMS GYM', ruleKind: 'attribution', categoryId: null, attributedUserId: 9 })],
          people: [{ id: 9, name: 'Sam' }],
          kindCounts: { category: 0, transfer: 0, rename: 0, not_transfer: 0, attribution: 1, recurring: 0, not_recurring: 0, always_ask: 0 },
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Actions for SAMS GYM/ }));
    expect(screen.getByRole('menuitem', { name: /^Delete rule$/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /clear from transactions/i })).toBeNull();
  });
});

/** Spec 2026-10-05 §2.2. Marks are listed with the other rules, by kind, and can be deleted. */
describe('MerchantRulesClient — recurring marks', () => {
  it('gives each mark kind its own chip with a count', () => {
    render(
      <MerchantRulesClient
        {...baseProps({ kindCounts: { category: 1, transfer: 0, rename: 0, not_transfer: 0, attribution: 0, recurring: 2, not_recurring: 1, always_ask: 0 } })}
      />,
    );
    expect(screen.getByText('Recurring (2)').closest('a')!.getAttribute('href')).toContain('kind=recurring');
    expect(screen.getByText('Not recurring (1)').closest('a')!.getAttribute('href')).toContain('kind=not_recurring');
  });

  it('labels a mark row and offers neither Apply now nor Edit -- a mark changes no transaction', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ pattern: 'RIVERSIDE GYM', ruleKind: 'recurring', categoryId: null })], impactCounts: { 1: 4 } })} />);
    expect(screen.getByText('Recurring')).toBeTruthy();
    openRowMenu('Actions for RIVERSIDE GYM');
    expect(screen.queryByRole('menuitem', { name: /apply now/i })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Delete rule' })).toBeTruthy();
  });

  it('says what deleting a mark does', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ pattern: 'RIVERSIDE GYM', ruleKind: 'not_recurring', categoryId: null })] })} />);
    openRowMenu('Actions for RIVERSIDE GYM');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete rule' }));
    expect(screen.getByRole('dialog').textContent).toContain('A recurring mark changes no transaction.');
  });
});

/** Spec 2026-10-21 §2.1. Listed, filtered, disabled and deleted here; set from a Transactions row. */
describe('MerchantRulesClient — Always ask', () => {
  it('has its own chip with a count, and a label on the row', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ pattern: 'E-TRANSFER', matchType: 'contains', ruleKind: 'always_ask', categoryId: null })],
          kindCounts: { category: 0, transfer: 0, rename: 0, not_transfer: 0, attribution: 0, recurring: 0, not_recurring: 0, always_ask: 1 },
        })}
      />,
    );
    expect(screen.getByText('Always ask (1)').closest('a')!.getAttribute('href')).toContain('kind=always_ask');
    // The chip reads "Always ask (1)", so an exact match finds the row's kind badge alone.
    expect(screen.getByText('Always ask')).toBeTruthy();
  });

  it('offers Disable and Delete rule, and neither Edit nor Apply now nor a clear', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ pattern: 'E-TRANSFER', matchType: 'contains', ruleKind: 'always_ask', categoryId: null })], impactCounts: { 1: 3 } })} />);
    openRowMenu('Actions for E-TRANSFER');
    expect(screen.getByRole('menuitem', { name: 'Disable' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Delete rule' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /apply now/i })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Delete rule and clear from transactions' })).toBeNull();
  });

  // v1.56.1 (review M-3): rows a rule or a guess filed before the mark can still go back later.
  it('offers Send matching rows back to review with its count, posting the rule id to the dialog action', async () => {
    const { sendBackToReviewAction } = await import('@/app/(app)/transactions/actions');
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(
      <MerchantRulesClient
        {...baseProps({ rows: [rule({ id: 4, pattern: 'E-TRANSFER', matchType: 'contains', ruleKind: 'always_ask', categoryId: null })], sendBackCounts: { 4: 3 } })}
      />,
    );
    openRowMenu('Actions for E-TRANSFER');
    const item = screen.getByRole('menuitem', { name: 'Send matching rows back to review (3)' });
    expect(item.closest('form')!.querySelector('input[name="ruleId"]')!.getAttribute('value')).toBe('4');
    fireEvent.click(item);
    expect(confirmSpy).toHaveBeenCalled();
    await waitFor(() => expect(sendBackToReviewAction).toHaveBeenCalled());
    confirmSpy.mockRestore();
  });

  it('does not offer Send back when nothing would go back, or while the rule is off', () => {
    const askRule = rule({ id: 4, pattern: 'E-TRANSFER', matchType: 'contains', ruleKind: 'always_ask', categoryId: null });
    const { unmount } = render(<MerchantRulesClient {...baseProps({ rows: [askRule], sendBackCounts: {} })} />);
    openRowMenu('Actions for E-TRANSFER');
    expect(screen.queryByRole('menuitem', { name: /back to review/ })).toBeNull();
    unmount();
    render(<MerchantRulesClient {...baseProps({ rows: [{ ...askRule, disabledAt: '2026-09-01T00:00:00.000Z' }], sendBackCounts: { 4: 3 } })} />);
    openRowMenu('Actions for E-TRANSFER');
    expect(screen.queryByRole('menuitem', { name: /back to review/ })).toBeNull();
  });

  // v1.56.1 (review M-4): the Always ask dialog says "Matches N transactions"; the row says it the same way.
  it('labels its Affects figure the way the dialog does', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ id: 4, pattern: 'E-TRANSFER', matchType: 'contains', ruleKind: 'always_ask', categoryId: null }), rule({ id: 5 })],
          impactCounts: { 4: 3, 5: 2 },
        })}
      />,
    );
    const cells = Array.from(document.querySelectorAll('td[data-label="Affects"]')).map((cell) => cell.textContent);
    expect(cells).toEqual(['Matches 3 transactions', '2 transactions']);
  });

  it('a disabled Always ask rule reads 0 transactions, not "Matches 0"', () => {
    render(
      <MerchantRulesClient
        {...baseProps({
          rows: [rule({ id: 4, pattern: 'E-TRANSFER', matchType: 'contains', ruleKind: 'always_ask', categoryId: null, disabledAt: '2026-09-01T00:00:00.000Z' })],
        })}
      />,
    );
    expect(document.querySelector('td[data-label="Affects"]')?.textContent).toBe('0 transactions');
  });

  it('says what deleting it does', () => {
    render(<MerchantRulesClient {...baseProps({ rows: [rule({ pattern: 'E-TRANSFER', matchType: 'contains', ruleKind: 'always_ask', categoryId: null })] })} />);
    openRowMenu('Actions for E-TRANSFER');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete rule' }));
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).toContain('Rules and guesses can file these rows again from the next import or re-run.');
    expect(text).not.toContain('A recurring mark changes no transaction.');
  });
});
