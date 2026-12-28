'use client';

import Link from 'next/link';
import { createContext, useActionState, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { FormError } from '@/components/FormError';
import { AutoSaveCheckbox, AutoSaveTextInput, useAutoSave } from '@/components/ui/AutoSave';
import { Card, CardBody, CardHeader } from '@/components/ui/Card';
import { ListRow } from '@/components/ui/ListRow';
import { MetricCard } from '@/components/ui/MetricCard';
import { Money } from '@/components/ui/Money';
import { MonthNav } from '@/components/ui/MonthNav';
import { Notice } from '@/components/ui/Notice';
import { PageGuide } from '@/components/ui/PageGuide';
import { PageHeader } from '@/components/ui/PageHeader';
import { Pill, type PillTone } from '@/components/ui/Pill';
import { PillNav } from '@/components/ui/PillNav';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { categoryIcon, ExpandIcon } from '@/components/ui/icons';
import { monthEnd, monthLabel, monthStart } from '@/lib/dates';
import { formatCents } from '@/lib/money';
import type { SinkingFund } from '@/lib/bills';
import type { BudgetRow, BudgetScope, UncategorizedSpend } from '@/lib/budgets';
import type { CategoryLike } from '@/lib/category-order';
import { transactionsHref } from '@/lib/transaction-links';
import { budgetCardId } from '@/lib/budgets-links';
import { UncategorizedSpendCard } from '@/components/UncategorizedSpendCard';
import { MIN_HISTORY_MONTHS } from '@/lib/predict/constants';
import type { BudgetPredictions, CategorySuggestion, SectionPredictions } from '@/lib/predict/suggest';
// Type-only: a 'use client' file may never VALUE-import from a module that reaches @/db (Lane
// 1's src/lib/savings-target.ts does, for getSavingsTarget/saveSavingsTarget) --
// tests/ops/client-bundle.test.ts guards exactly this. Every name below is erased at compile
// time, so this edge never exists in the bundled graph at all.
import type { SavingsProgress, SavingsTarget, SavingsTargetMode } from '@/lib/savings-target';
import {
  applyAllSuggestionsAction,
  applySuggestionAction,
  copyPreviousMonthAction,
  setLimitAction,
  setRolloverAction,
  setSavingsTargetAction,
  type BudgetActionState,
} from './actions';
// A NEW file, not ./actions.ts (2026-08-30 plan, Lane 1's file list leaves that module
// untouched) -- imported the SAME way ./actions already is, by a relative specifier, so
// tests/ops/client-bundle.test.ts's walk of this file's @/-qualified value imports never has a
// reason to follow either one into src/lib/budgets.ts's own @/db/client import. See that file's
// own doc comment for the rest of the reasoning.
import { categoryTransactionsAction } from './category-transactions-action';
// F-06 (2026-09-02 review): a NEW file, same reasoning as category-transactions-action.ts's own
// doc comment -- imported by a relative specifier so tests/ops/client-bundle.test.ts's walk of
// this file's @/-qualified value imports never has a reason to follow it into src/lib/budgets.ts.
import { categoryHistoryAction, type CategoryHistoryMonth } from './category-history-action';
import { buttonClass } from '@/components/ui/Button';
import { CardActionRow } from '@/components/ui/CardActionRow';
import { DisclosureButton } from '@/components/ui/Disclosure';
import { HeaderActions, type HeaderAction } from '@/components/ui/HeaderActions';
import { RowMenu, RowMenuButton, RowMenuLink } from '@/components/ui/RowMenu';
// Type-only: budget-income.ts reads the database and must never enter the client bundle.
import type { BudgetIncomeLine } from '@/lib/budget-income';
import { Sheet } from '@/components/ui/Sheet';
import { RecategorizeDialog, type RecategorizeRow } from '@/components/transactions/RecategorizeDialog';
import { AlwaysAskDialog } from '@/components/transactions/AlwaysAskDialog';
import { SplitDialog, type SplitTarget } from '@/components/transactions/SplitDialog';
import { categoryOptions } from '@/lib/category-order';
// Relative, not '@/...', for the same reason ./actions is: tests/ops/client-bundle.test.ts only
// follows '@/' value-import edges, and the Transactions actions module is 'use server'.
import { saveSplitsAction, setCategoryAction, type ActionState } from '../transactions/actions';
import type { CategoryPanelResult, CategoryPanelRow } from './category-transactions-action';
import type { SplitRow } from '@/lib/splits';

const initial: BudgetActionState = {};
const initialFix: ActionState = {};

/** Bound once: both actions are `(prevState, formData)` for useActionState, and the auto-save
 *  controls want `(formData)`. No server-side change of any kind. */
const saveLimit = (formData: FormData) => setLimitAction({}, formData);
const saveRollover = (formData: FormData) => setRolloverAction({}, formData);
// Named `saveTarget`, not `saveSavingsTarget` -- that name belongs to the Lane 1 library
// function of the same job (src/lib/savings-target.ts), and this file must never import that
// module as a VALUE (tests/ops/client-bundle.test.ts). Same bind-the-first-argument reasoning
// as saveLimit/saveRollover above.
const saveTarget = (formData: FormData) => setSavingsTargetAction({}, formData);

/** '' for no target, else `mode:value` -- cheap enough to compare across renders without a
 *  deep-equal, and it is exactly the two fields that decide whether the SERVER'S row changed. */
function targetKey(target: SavingsTarget | null): string {
  return target === null ? '' : `${target.mode}:${target.value}`;
}

function targetValueText(target: SavingsTarget | null): string {
  if (target === null) return '';
  return target.mode === 'percent' ? String(target.value) : (target.value / 100).toFixed(2);
}

/**
 * Ruling T6: the savings target lives on Budgets, beside the month it applies to, not in
 * Settings. Ruling T2: a target is a percent of income OR a fixed amount, never both -- so
 * there is exactly one value field, and its UNIT is whatever `mode` currently is.
 *
 * Auto-save, no Save button (v1.11.0 ruling R1 / tests/ops/row-controls.test.ts) -- but this is
 * not an AutoSaveSelect/AutoSaveTextInput pair the way the rows above it are, because those two
 * each write ONE field and savings_targets has no partial-row upsert: mode and value must reach
 * the server TOGETHER every time either one is saved. So both are lifted into this component's
 * own state, and only the value field's commit ever calls the server -- switching mode is local
 * only (see the comment on its onChange) until a value for the new unit is actually typed.
 */
function SavingsTargetControl({ month, progress }: { month: string; progress: SavingsProgress | null }) {
  const target = progress?.target ?? null;
  const [mode, setMode] = useState<SavingsTargetMode>(target?.mode ?? 'percent');
  const [valueText, setValueText] = useState(targetValueText(target));
  const { save, pending, status, error } = useAutoSave(saveTarget, { month, mode });
  const valueInput = useRef<HTMLInputElement | null>(null);
  /** The server row this control has already reacted to -- same resync discipline as
   *  AutoSaveTextInput/AutoSaveSelect (v1.12.1 ruling R3): revalidatePath after a save, or
   *  another admin changing the target, re-renders this component with new props without
   *  remounting it, and nothing else here would ever pick that up. */
  const serverKey = useRef(targetKey(target));

  useEffect(() => {
    if (pending) return;
    const key = targetKey(target);
    if (key === serverKey.current) return;
    // A focused value field is mid-edit; the blur that eventually follows commits whatever was
    // typed, same reasoning as AutoSaveTextInput's own resync guard.
    if (valueInput.current !== null && document.activeElement === valueInput.current) return;
    serverKey.current = key;
    setMode(target?.mode ?? 'percent');
    setValueText(targetValueText(target));
  }, [target, pending]);

  const commitValue = () => {
    const raw = valueText.trim();
    if (raw === '') return; // Nothing typed yet -- there is no value to save.
    // No onSuccess resync here: revalidatePath (setSavingsTargetAction) re-renders this
    // component with a fresh `progress` prop reflecting exactly what the server just accepted,
    // and the effect above picks that up the same way it picks up any other change in origin
    // (another admin, or "Copy previous month"). Guessing the server's own formatting here --
    // an amount mode's `value` is CENTS, not the dollar string just typed -- would only recreate
    // the mismatch this effect exists to avoid.
    save('value', raw);
  };

  const resolved = (() => {
    if (target === null) return null;
    if (target.mode === 'amount') return `Fixed at ${formatCents(target.value)} every month.`;
    // Ruling T5: a percent target is provisional until the month closes, because income is
    // still landing -- this sentence names both the percent it came from and the figure it
    // resolves to today, rather than one bare dollar amount with no context for why it will
    // keep moving.
    if (progress?.targetCents == null) return `${target.value}% of income -- no income recorded yet this month.`;
    return `${target.value}% of income so far — ${formatCents(progress.targetCents)}. Provisional until the month closes.`;
  })();

  return (
    <Card as="section">
      <CardHeader
        title="Savings target"
        description="What this household means by “keep enough” each month -- a percent of income or a fixed amount, applied to the month shown above."
      />
      <CardBody className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs text-muted">
          Mode
          <select
            value={mode}
            onChange={(event) => {
              const nextMode = event.target.value as SavingsTargetMode;
              setMode(nextMode);
              // A percent and a dollar amount are not the same number -- carrying the old
              // digits into the new unit would silently save, say, "20" (a 20% target) as
              // $20.00 the instant amount mode is picked. Nothing saves until a real value is
              // typed for whichever unit is now selected.
              setValueText('');
            }}
            className="field-control w-auto min-h-11 px-2 py-1 text-sm sm:min-h-0"
            aria-label="Savings target mode"
          >
            <option value="percent">% of income</option>
            <option value="amount">Fixed amount</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted">
          {mode === 'percent' ? 'Percent' : 'Amount ($)'}
          <input
            ref={valueInput}
            value={valueText}
            onChange={(event) => setValueText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              commitValue();
            }}
            onBlur={commitValue}
            inputMode={mode === 'percent' ? 'numeric' : 'decimal'}
            placeholder={mode === 'percent' ? '20' : '250.00'}
            aria-label={mode === 'percent' ? 'Savings target percent' : 'Savings target amount'}
            className="field-control w-24 min-h-11 px-2 py-1 text-right text-sm sm:min-h-0"
          />
        </label>
        <span role="status" aria-live="polite" className="text-xs text-muted">
          {pending ? 'Saving…' : status === 'saved' ? 'Saved' : ''}
        </span>
        {error ? (
          <span role="alert" className="text-xs font-medium text-negative-soft-fg">
            {error}
          </span>
        ) : null}
        <p className="w-full text-xs text-muted">
          {resolved ?? 'No savings target set for this month yet.'}
        </p>
      </CardBody>
    </Card>
  );
}

/**
 * v1.62.0. The one visible sentence that says what each card's "Heading for" counts, and the quiet
 * line under it (plan item E4). The window is the check-in's own (1 to 3 complete months), named
 * as it is, so a household two months in is not told it is three. Nothing at all when months were
 * read but no check-in came of them (`shown` false): no sentence explaining figures not on screen.
 */
function CheckInSentence({ months, shown, line }: { months: number; shown: boolean; line: BudgetPredictions['recurringLine'] }) {
  if (months === 0) {
    return <p className="text-sm text-muted">Where each budget is heading appears once there is a full month of history.</p>;
  }
  if (!shown) return null;
  const window = months === 1 ? 'the last full month' : `the last ${months} full months`;
  return (
    <div className="flex flex-col gap-1">
      <p className="text-sm text-muted">
        Where each budget is heading is what you have spent so far, plus bills and recurring charges still due this month,
        plus what you usually spend in the rest of the month over {window}.
      </p>
      {line !== null ? <RecurringCountText line={line} /> : null}
    </div>
  );
}

/** "Counting N recurring charges · M more look recurring". The second half links to Insights only when M > 0. */
function RecurringCountText({ line }: { line: { counted: number; looks: number; href: string } }) {
  const counted =
    line.counted === 0
      ? 'Counting no recurring charges'
      : `Counting ${line.counted} recurring charge${line.counted === 1 ? '' : 's'}`;
  return (
    <p className="text-xs text-subtle" data-recurring-count>
      {counted}
      {line.looks > 0 ? (
        <>
          {' · '}
          <Link href={line.href} className="underline hover:text-ink">
            {line.looks} more {line.looks === 1 ? 'looks' : 'look'} recurring
          </Link>
        </>
      ) : null}
    </p>
  );
}

/** Everything a row needs from the predictions, resolved once per section. */
interface RowPredictions {
  suggestionOf: Map<number, CategorySuggestion>;
  /** v1.62.0: the month check-in per category, read as "Heading for". */
  projectionOf: Map<number, number>;
}

/**
 * Unique per (scope, user, category). Used as a plain element id -- an Edit-limits disclosure's
 * `aria-controls` names exactly the rows it hides, and two sections that happen to share a
 * category id (a household row and someone's personal row both named "Hobbies") never collide on
 * one DOM id. Pre-dates the 2026-08-30 card redesign (it named a `<tr>` then); the shape survives
 * unchanged because nothing about it was ever about being a table row specifically.
 */
function rowId(scope: BudgetScope, userId: number | null, categoryId: number): string {
  return `budget-row-${scope}-${userId ?? 'h'}-${categoryId}`;
}

/** What each section's collapse-state hook hands back to the header that renders it. */
interface GroupOpenState {
  isOpen: (categoryId: number) => boolean;
  toggle: (categoryId: number) => void;
  /** Spec 2026-10-21 (fix from Budgets) §2.6. Opens one group for this visit without saving it as a preference. */
  open: (categoryId: number) => void;
  expandAll: () => void;
  collapseAll: () => void;
  /** Drives the one Expand-all/Collapse-all button's own label -- "collapse" only once every
   *  group in the section is already open. */
  anyCollapsed: boolean;
}

/**
 * Ruling U5: which category groups are open is a viewing preference, not household data -- it
 * lives in THIS browser's localStorage, never in the database, and it is a convenience the page
 * must render correctly without (a private window, cleared site data, or storage that simply
 * throws). Every read and write below is wrapped in try/catch, and a failure is treated as
 * "nothing was ever saved" rather than surfaced anywhere.
 *
 * Ruling U3: the very first render -- server and client alike, before the effect below has ever
 * run -- is always "every group closed" (`new Set()`), so the page has the same shape on every
 * visit regardless of what an earlier visit left behind. The effect only ever layers a
 * previously-saved OPEN set on top of that deterministic default once localStorage has actually
 * been read, which is also why it runs after mount rather than during the initial render.
 *
 * Lane 1 (2026-08-30 plan): this same state now drives TWO surfaces that used to be one -- a
 * View-mode card's "View breakdown" footer action, and an Edit-limits row's disclosure chevron --
 * because both ask the identical question ("are this category's children showing right now?")
 * and a household that opens "Housing" in one mode should not find it closed again in the other.
 */
function useGroupOpenState(storageKey: string, groupIds: number[]): GroupOpenState {
  const [openIds, setOpenIds] = useState<ReadonlySet<number>>(() => new Set());

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw === null) return;
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const restored = new Set(parsed.filter((id): id is number => typeof id === 'number' && groupIds.includes(id)));
      // Merged, not replaced: a card opened by the URL hash on mount must survive this restore.
      if (restored.size > 0) setOpenIds((prev) => new Set([...prev, ...restored]));
    } catch {
      // Corrupted value, storage disabled, or a private window that throws on access -- the
      // deterministic all-closed default above is already a correct render, so there is
      // nothing here to repair.
    }
    // Intentionally keyed on storageKey alone: the category list behind groupIds does not
    // change while this page is open, and re-reading localStorage every time a render happens
    // to produce a new array identity would fight the writes `persist` below makes on click.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);

  const persist = (next: Set<number>) => {
    setOpenIds(next);
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(Array.from(next)));
    } catch {
      // A convenience, never a correctness dependency (ruling U5) -- the in-memory state above
      // already reflects the click; this browser simply will not remember it next visit.
    }
  };

  return {
    isOpen: (categoryId) => openIds.has(categoryId),
    toggle: (categoryId) => {
      const next = new Set(openIds);
      if (next.has(categoryId)) next.delete(categoryId);
      else next.add(categoryId);
      persist(next);
    },
    open: (categoryId) => setOpenIds((prev) => new Set(prev).add(categoryId)),
    expandAll: () => persist(new Set(groupIds)),
    collapseAll: () => persist(new Set()),
    anyCollapsed: groupIds.some((id) => !openIds.has(id)),
  };
}

/** Ruling D5, mapped onto Pill's own tone vocabulary (Pill has no 'calm'/'over' of its own --
 *  ProgressBar's BarTone and Pill's PillTone are two different enums naming the same three
 *  states, see Pill.tsx's own doc comment on why). */
function pillTone(pct: number): PillTone {
  if (pct > 100) return 'negative';
  if (pct >= 80) return 'warning';
  return 'positive';
}

/** The household total bar's own percentage -- the one thing budgetTotals() reports as a pair of
 *  cents rather than a ready-made pct the way a BudgetRow already carries one. Same $0-limit rule
 *  budgets.ts's own (unexported) computePct uses: a $0 limit with real spend against it is maximally
 *  over, not "no data". */
function totalPct(limitCents: number, spentCents: number): number {
  if (limitCents === 0) return spentCents > 0 ? 100 : 0;
  return Math.round((spentCents / limitCents) * 100);
}

const SHORT_MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * '2026-08' -> 'Aug', the F-06 six-month strip's own column head -- deliberately shorter than
 * dates.ts's monthLabel() ('August 2026'). Six of those side by side on a phone-width card would
 * either wrap every column or force the strip into horizontal scroll, and the card's own eyebrow
 * (monthLabel(month), already on screen above it) already names the year, so repeating it six
 * times below would be pure noise. Same pure-string lookup monthLabel() itself uses, deliberately
 * not Intl.DateTimeFormat: a month key carries no day or zone, and handing a synthesised Date to a
 * formatter is exactly how dates.ts's own doc comment says a heading ends up a month off somewhere
 * east of UTC.
 */
function shortMonthLabel(month: string): string {
  const index = Number(month.slice(5, 7));
  return SHORT_MONTH_NAMES[index - 1] ?? month;
}

/**
 * F-06 (2026-09-02 review): "is Groceries always over, or was August a one-off" -- six months,
 * spent against limit, an over/under mark, no chart. Fetched on demand the moment the card's own
 * breakdown/transactions region opens, the identical "smallest query that works" reasoning
 * CategoryTransactionsSheet documents -- a household that opens one card out of a dozen never
 * fetches the other eleven months' worth of history.
 *
 * Deliberately its own small list, not folded into ChildBreakdownRow or the MetricCard's `bar`
 * slot: this is the PARENT card's own six-month view of `row.categoryId` alone (rollup-aware via
 * categorySpendWithRollupSeries, so a parent's strip already folds its children's spend in the
 * same way its headline does) -- children get no strip of their own, matching the controller's
 * "one component in a card that already expands", not a row every child renders too.
 */
function CategoryHistoryStrip({
  scope,
  userId,
  month,
  categoryId,
  categoryName,
  narrow = false,
}: {
  scope: BudgetScope;
  userId: number | null;
  month: string;
  categoryId: number;
  categoryName: string;
  /** v1.58.0 (design §2): three columns at every width, for a drawer narrower than `sm:` assumes. */
  narrow?: boolean;
}) {
  type StripState =
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'loaded'; months: CategoryHistoryMonth[] };
  const [state, setState] = useState<StripState>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    categoryHistoryAction({ scope, userId, month, categoryId })
      .then((result) => {
        if (cancelled) return;
        setState('error' in result ? { status: 'error', message: result.error } : { status: 'loaded', months: result.months });
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'error', message: 'Could not load history. Try again.' });
      });
    return () => {
      cancelled = true;
    };
  }, [scope, userId, month, categoryId]);

  if (state.status === 'loading') {
    return <p className="px-4 pb-3 text-xs text-muted sm:px-5">Loading six-month history…</p>;
  }
  if (state.status === 'error') {
    return (
      <p role="alert" className="px-4 pb-3 text-xs font-medium text-negative-soft-fg sm:px-5">
        {state.message}
      </p>
    );
  }
  // category-history-action.ts's own doc comment: a self-scoped viewer's request that does not
  // already name their own personal scope -- never reachable through this card's own props, only
  // a crafted one -- reads back as an empty array here. Rendering nothing is the right answer for
  // that case, same as a brand new category with no six months of data behind it yet.
  if (state.months.length === 0) return null;

  return (
    <ul
      aria-label={`${categoryName} spent versus limit, the last six months`}
      className={`grid grid-cols-3 gap-2 px-4 pb-3 sm:px-5${narrow ? '' : ' sm:grid-cols-6'}`}
    >
      {state.months.map((entry) => {
        const hasLimit = entry.limitCents !== null;
        const over = hasLimit && entry.spentCents > (entry.limitCents as number);
        return (
          <li key={entry.month} className="rounded-md border border-line px-2 py-1.5 text-center">
            <p className="text-xs text-subtle">{shortMonthLabel(entry.month)}</p>
            <p className="text-xs font-semibold text-ink">{formatCents(entry.spentCents)}</p>
            <p className="text-xs text-muted">{hasLimit ? `of ${formatCents(entry.limitCents as number)}` : 'no limit'}</p>
            {hasLimit ? (
              <Pill tone={over ? 'negative' : 'positive'} className="mt-1">
                {over ? 'Over' : 'Under'}
              </Pill>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** v1.58.0 (design §2). What a card's Sheet lists, and the figure it heads with. */
interface CardSheetTarget {
  scope: BudgetScope;
  userId: number | null;
  month: string;
  /** Whose rows: the category's own id; the parent's for Not in a sub-category. */
  categoryId: number;
  /** 'Groceries', 'Housing › Rent', 'Housing › Not in a sub-category'. */
  title: string;
  /** The empty line's name: 'No transactions in Rent this month.' */
  categoryName: string;
  /** 'direct' heads with the parent row's directSpentCents and no limit. */
  figure: 'category' | 'direct';
  /** A leaf card's own six months at the top. */
  history: boolean;
}

/** Opens the card Sheet in CardSheetHost. */
const CardSheetContext = createContext<(target: CardSheetTarget) => void>(() => {});

/** Pure. A row that has left the page reads as nothing spent and no limit (a card leaves the page only once nothing is left on it). */
function sheetFigure(target: CardSheetTarget, row: BudgetRow | null): { spentCents: number; limitCents: number | null } {
  if (row === null) return { spentCents: 0, limitCents: null };
  return target.figure === 'direct'
    ? { spentCents: row.directSpentCents, limitCents: null }
    : { spentCents: row.spentCents, limitCents: row.limitCents };
}

/** v1.58.0 (design §4). The tag on a row a rule or a guess filed; null for a hand-set row. */
function filedTag(row: CategoryPanelRow): string | null {
  return row.source === 'rule'
    ? row.filedBy
      ? `Set by rule: ${row.filedBy.pattern} (${row.filedBy.matchType})`
      : 'Set by a rule'
    : row.source === 'bayes'
      ? 'Set by guess'
      : null;
}

/** v1.58.0 (design §3). One row of a card's Sheet: the whole row opens Change category, Split and More in Transactions. */
function FixRow({
  row,
  categoryId,
  splits,
  owner,
}: {
  row: CategoryPanelRow;
  categoryId: number;
  splits: CategoryPanelResult['splits'];
  owner: RowFixOwner;
}) {
  const fixes = useContext(RowFixContext);
  const tagId = useId();
  const tag = filedTag(row);
  // v1.63.0: a part of a split charge says what it is a part of; a self viewer never sees the whole.
  const partOf =
    row.splitId === null ? null : row.yours !== false && row.parentAmountCents !== row.amountCents ? `Part of ${formatCents(row.parentAmountCents)}` : 'Your part of a split charge';
  if (row.yours === false) {
    return (
      <li className="flex items-center gap-3 border-b border-line px-3 py-2 last:border-b-0">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-sm font-semibold text-ink">{row.merchant}</span>
          <span className="truncate text-xs text-subtle">{row.date}</span>
          {partOf ? <span className="text-xs text-muted">{partOf}</span> : null}
        </span>
        <span className="money shrink-0 text-sm font-semibold text-ink">
          <Money cents={row.amountCents} />
        </span>
      </li>
    );
  }
  return (
    <li className="border-b border-line last:border-b-0">
      <RowMenu
        label={`Fix ${row.merchant}, ${row.date}, ${formatCents(row.amountCents)}`}
        row={{
          content: (
            <>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-sm font-semibold text-ink">{row.merchant}</span>
                <span className="truncate text-xs text-subtle">{row.date}</span>
                {partOf ? <span className="truncate text-xs text-muted">{partOf}</span> : null}
                {tag ? (
                  <Pill tone="neutral" className="mt-0.5 max-w-full self-start">
                    <span id={tagId} className="min-w-0 truncate">
                      {tag}
                    </span>
                  </Pill>
                ) : null}
              </span>
              <span className="money shrink-0 text-sm font-semibold text-ink">
                <Money cents={row.amountCents} />
              </span>
              <ExpandIcon aria-hidden="true" className="h-5 w-5 shrink-0 text-muted" />
            </>
          ),
          describedBy: tag ? tagId : undefined,
        }}
      >
        {row.splitId === null ? (
          <RowMenuButton
            onSelect={() =>
              fixes.recategorize(
                {
                  id: row.id,
                  merchant: row.merchant,
                  normalizedMerchant: row.normalizedMerchant,
                  date: row.date,
                  amountCents: row.amountCents,
                  categoryId,
                  source: row.source,
                  filedBy: row.filedBy,
                  alwaysAsked: row.alwaysAsked,
                },
                owner,
              )
            }
          >
            Change category…
          </RowMenuButton>
        ) : null}
        <RowMenuButton
          onSelect={() =>
            fixes.split(
              { id: row.id, merchant: row.merchant, date: row.date, amountCents: row.parentAmountCents, personName: row.personName ?? null },
              splits[row.id] ?? [],
              owner,
            )
          }
        >
          {row.splitId === null ? 'Split…' : 'Edit split…'}
        </RowMenuButton>
        <RowMenuLink href={transactionsHref({ range: null, person: null }, { kind: 'transaction', transactionId: row.id, via: 'budgets' })}>
          More in Transactions
        </RowMenuLink>
      </RowMenu>
    </li>
  );
}

/**
 * A category's own transactions for one month (Lane 1 / ruling: "a child expands to its own
 * transactions"). Fetched on demand, the moment a breakdown row is opened -- not pre-loaded for
 * every category on the page, which is what "the smallest query that works" (the plan's own
 * words for categoryTransactions, src/lib/budgets.ts) is really asking for on the CLIENT side
 * too: a household might open one child out of thirty without ever wanting the other twenty-nine
 * fetched.
 *
 * Spec 2026-10-21 (fix from Budgets) §2.1, §2.2, §2.5: each row has a menu to change its category
 * or split it, through the Transactions actions. The list is fetched again after a change and the
 * outcome is reported above it. The dialogs themselves live in RowFixHost, above the card list.
 *
 * v1.58.0 (design §2): the rows open in a Sheet, not under the card. The Sheet's header reads the
 * card's live figure through BudgetsPageContext, so it follows each fix.
 */
function CategoryTransactionsSheet({ target, onClose }: { target: CardSheetTarget; onClose: () => void }) {
  const { scope, userId, month, categoryId, categoryName } = target;
  const { rowOf } = useContext(BudgetsPageContext);
  const { spentCents, limitCents } = sheetFigure(target, rowOf(scope, userId, categoryId));
  type PanelState =
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'loaded'; rows: CategoryPanelRow[]; splits: CategoryPanelResult['splits'] };
  const [state, setState] = useState<PanelState>({ status: 'loading' });
  /** Bumped after a change posts, so the list is fetched again without flashing back to Loading. */
  const [version, setVersion] = useState(0);
  /** The newest outcome of either dialog, so an old error never outlives a later success. */
  const [notice, setNotice] = useState<ActionState | null>(null);
  const fetchedFor = useRef('');
  // A refused change reports and does not refetch; only a saved one does.
  const owner = useMemo<RowFixOwner>(
    () => ({
      report: (outcome) => {
        if (outcome.error || outcome.message) setNotice(outcome);
        if (outcome.message && !outcome.error) setVersion((v) => v + 1);
      },
      refresh: () => setVersion((v) => v + 1),
    }),
    [],
  );

  useEffect(() => {
    let cancelled = false;
    const key = `${scope}:${userId}:${month}:${categoryId}`;
    // Only a different category or month goes back to Loading; a refetch after a change keeps the list.
    if (fetchedFor.current !== key) setState({ status: 'loading' });
    fetchedFor.current = key;
    categoryTransactionsAction({ scope, userId, month, categoryId })
      .then((result) => {
        if (cancelled) return;
        setState(
          'error' in result
            ? { status: 'error', message: result.error }
            : { status: 'loaded', rows: result.rows, splits: result.splits },
        );
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'error', message: 'Could not load transactions. Try again.' });
      });
    return () => {
      cancelled = true;
    };
  }, [scope, userId, month, categoryId, version]);

  const list =
    state.status === 'loading' ? (
      <p className="px-4 py-3 text-xs text-muted sm:px-5">Loading transactions…</p>
    ) : state.status === 'error' ? (
      <p role="alert" className="px-4 py-3 text-xs font-medium text-negative-soft-fg sm:px-5">
        {state.message}
      </p>
    ) : (
    <>
      {notice?.error ? (
        <p role="alert" className="px-4 py-3 text-xs font-medium text-negative-soft-fg sm:px-5">
          {notice.error}
        </p>
      ) : notice?.message ? (
        <p role="status" className="px-4 py-3 text-xs font-medium text-muted sm:px-5">
          {notice.message}
        </p>
      ) : null}
      {state.rows.length === 0 ? (
        <p className="px-4 py-3 text-xs text-subtle sm:px-5">No transactions in {categoryName} this month.</p>
      ) : (
        <ul className="flex flex-col">
          {state.rows.map((row) => (
            <FixRow key={`${row.id}:${row.splitId ?? 0}`} row={row} categoryId={categoryId} splits={state.splits} owner={owner} />
          ))}
        </ul>
      )}
    </>
    );

  return (
    <Sheet
      sheetId="card-transactions"
      title={target.title}
      description={
        <>
          <span>{monthLabel(month)}</span> ·{' '}
          <span className="font-semibold text-ink">
            spent {formatCents(spentCents)}
            {limitCents !== null ? ` of ${formatCents(limitCents)}` : ''}
          </span>
        </>
      }
      footer={
        // Spec 2026-10-21 (fix from Budgets) §2.6, moved here in v1.58.0. Exactly the rows this list
        // sums: this category alone (exact), spend only, this month, this person. Absent when empty.
        state.status === 'loaded' && state.rows.length > 0 ? (
          <Link
            href={transactionsHref(
              { range: { from: monthStart(month), to: monthEnd(month) }, person: scope === 'personal' ? userId : null },
              { kind: 'budget-category', categoryId },
            )}
            className={buttonClass('secondary', 'sm', 'min-h-11 sm:min-h-0')}
          >
            Open in Transactions
          </Link>
        ) : undefined
      }
      onClose={onClose}
    >
      {target.history ? (
        <div className="pt-3">
          <CategoryHistoryStrip key={spentCents} scope={scope} userId={userId} month={month} categoryId={categoryId} categoryName={categoryName} narrow />
        </div>
      ) : null}
      {list}
    </Sheet>
  );
}

/**
 * v1.58.0 (design §2). Holds the one open Sheet above the card list, a sibling after the page and
 * before RowFixHost's dialogs, so a dialog opened from a row paints above the Sheet and is never
 * inside it. Keyed by what it lists, so a different card starts from Loading.
 */
function CardSheetHost({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<CardSheetTarget | null>(null);
  return (
    <CardSheetContext.Provider value={setTarget}>
      {children}
      {target ? (
        <CategoryTransactionsSheet
          key={`${target.scope}:${target.userId}:${target.categoryId}:${target.figure}`}
          target={target}
          onClose={() => setTarget(null)}
        />
      ) : null}
    </CardSheetContext.Provider>
  );
}

/** Who a card-row dialog reports to: the panel it was opened from. */
interface RowFixOwner {
  /** A change was posted: show its outcome, and fetch the rows again when it was saved. */
  report: (outcome: ActionState) => void;
  /** Fetch the rows again, keeping the outcome on screen. */
  refresh: () => void;
}

/** Opens a card-row dialog in RowFixHost. */
interface RowFixes {
  recategorize: (row: RecategorizeRow, owner: RowFixOwner) => void;
  split: (target: SplitTarget, existing: SplitRow[], owner: RowFixOwner) => void;
}

const RowFixContext = createContext<RowFixes>({ recategorize: () => {}, split: () => {} });

/**
 * Spec 2026-10-21 (fix from Budgets) §2.1, §2.2. The card-row dialogs (Change category, Always ask,
 * Split) and the action states behind them, held above the card list rather than inside the panel
 * that opens them. A fix can take its card off the page: an archived category's card goes once its
 * last row moves out, and a parent's "Not in a sub-category" row goes once its direct spend is zero.
 * The dialog a person is still using stays until they close it. Each outcome goes to the panel that
 * posted it; once that panel is gone the outcome is dropped, and the dialog is unaffected.
 * v1.58.0 (design §2): the panel is the card's Sheet, which CardSheetHost holds just inside this host.
 */
function RowFixHost({ children }: { children: ReactNode }) {
  const { categories, canAuthorRules, isAdmin, people } = useContext(BudgetsPageContext);
  const [recat, setRecat] = useState<{ row: RecategorizeRow; owner: RowFixOwner } | null>(null);
  const [splitting, setSplitting] = useState<{ target: SplitTarget; existing: SplitRow[]; owner: RowFixOwner } | null>(null);
  /** Opened once Always ask was chosen and the category posted. */
  const [asking, setAsking] = useState<{ merchant: string; owner: RowFixOwner } | null>(null);
  const [fixState, fixAction] = useActionState(setCategoryAction, initialFix);
  const [splitState, splitAction] = useActionState(saveSplitsAction, initialFix);
  // Set when a dialog posts, so the result goes to the panel that posted it.
  const fixOwner = useRef<RowFixOwner | null>(null);
  const splitOwner = useRef<RowFixOwner | null>(null);

  useEffect(() => {
    fixOwner.current?.report(fixState);
  }, [fixState]);
  useEffect(() => {
    splitOwner.current?.report(splitState);
  }, [splitState]);

  const fixes = useMemo<RowFixes>(
    () => ({
      recategorize: (row, owner) => setRecat({ row, owner }),
      split: (target, existing, owner) => setSplitting({ target, existing, owner }),
    }),
    [],
  );

  return (
    <RowFixContext.Provider value={fixes}>
      {children}
      {recat ? (
        <RecategorizeDialog
          key={recat.row.id}
          row={recat.row}
          // v1.57.2: live categories plus the row's own category when that one is archived (an
          // archived category's card is exactly where these rows are), disabled.
          options={categoryOptions(categories, { kind: 'assign', current: recat.row.categoryId })}
          action={(formData) => {
            fixOwner.current = recat.owner;
            fixAction(formData);
          }}
          canAuthorRules={canAuthorRules}
          isAdmin={isAdmin}
          onClose={() => setRecat(null)}
          onAlwaysAsk={() => setAsking({ merchant: recat.row.normalizedMerchant, owner: recat.owner })}
        />
      ) : null}
      {asking !== null ? (
        <AlwaysAskDialog
          key={asking.merchant}
          merchant={asking.merchant}
          onClose={() => setAsking(null)}
          onSaved={() => asking.owner.refresh()}
          onSent={(message) => asking.owner.report({ message })}
        />
      ) : null}
      {splitting ? (
        <SplitDialog
          key={splitting.target.id}
          target={splitting.target}
          existing={splitting.existing}
          categories={categories}
          people={people}
          parentPersonName={splitting.target.personName ?? null}
          action={(formData) => {
            splitOwner.current = splitting.owner;
            splitAction(formData);
          }}
          onClose={() => setSplitting(null)}
        />
      ) : null}
    </RowFixContext.Provider>
  );
}

/**
 * One child category, inside an open parent's "View breakdown" -- a ListRow (ruling D1) plus its
 * own small bar underneath, since ListRow itself has no bar slot to give it (that gap is reported
 * here rather than forked into a second ListRow variant: the bar is a SIBLING <li> using the
 * shared ProgressBar, not a change to ListRow). A trailing button expands this one child's own
 * transactions below it -- "a child expands to its own transactions". v1.58.0 (design §2): they
 * open in the card Sheet, titled with the parent's name.
 */
function ChildBreakdownRow({
  child,
  parentName,
  scope,
  userId,
  month,
  sinkingFund,
}: {
  child: BudgetRow;
  parentName: string;
  scope: BudgetScope;
  userId: number | null;
  month: string;
  /** v1.13.0 ruling R11 / micro-ruling M9: this child's own sinkingFundsFor() entry, if a bill
   *  is linked to it. Shown here (not just behind Edit limits) because budgets-page.test.tsx's
   *  household-viewer test reads this sentence straight off the loaded page with nothing
   *  expanded -- ruling U2/U3's "a collapsed group's children stay in the DOM, hidden rather
   *  than unmounted" applies to the View-mode breakdown exactly as it always did to the table. */
  sinkingFund: SinkingFund | null;
}) {
  const openSheet = useContext(CardSheetContext);
  const hasLimit = child.limitCents !== null;
  const pct = child.pct ?? 0;
  const Icon = categoryIcon(child.categoryName);
  const metaText = hasLimit ? `${Math.round(pct)}% of ${formatCents(child.limitCents as number)}` : 'No limit set';

  return (
    <>
      <ListRow
        icon={<Icon className="h-4 w-4" />}
        title={
          <>
            {child.categoryName}
            {child.isArchived ? <span className="ml-1.5 text-xs font-normal text-subtle">(archived)</span> : null}
          </>
        }
        meta={metaText}
        amount={<Money cents={child.spentCents} plain />}
        trailing={
          <button
            type="button"
            className={buttonClass('ghost', 'sm', 'px-2 text-xs')}
            aria-haspopup="dialog"
            onClick={() =>
              openSheet({
                scope,
                userId,
                month,
                categoryId: child.categoryId,
                title: `${parentName} › ${child.categoryName}`,
                categoryName: child.categoryName,
                figure: 'category',
                history: false,
              })
            }
          >
            View transactions
          </button>
        }
      />
      {hasLimit ? (
        <li className="px-4 pb-2 sm:px-5">
          <ProgressBar pct={pct} label={`${child.categoryName} budget used`} />
        </li>
      ) : null}
      {sinkingFund ? (
        <li className="px-4 pb-2 text-xs text-muted sm:px-5">
          {/* Ruling R11: rollover IS the envelope; this sentence is what makes it legible. It
              reports what the carry already is -- it neither sets a target nor changes the limit. */}
          Accumulating for {sinkingFund.itemName} — {formatCents(sinkingFund.carriedCents)} of{' '}
          {formatCents(sinkingFund.targetCents)} by {sinkingFund.dueDate}
        </li>
      ) : null}
    </>
  );
}

/**
 * v1.21.0 item 2 (reported: a parent reading $412.30 over children totalling $97.40).
 * The label is **"Not in a sub-category"** -- reused verbatim wherever this same bucket shows up
 * elsewhere (the un-rolled Reports breakdown names it identically, per the 2026-08-30 plan).
 *
 * Deliberately its own small component rather than a `BudgetRow`-shaped stand-in fed into
 * ChildBreakdownRow: this bucket has no limit (so no bar, no sinking fund, no "N% of $X" meta --
 * it is not a category, just money with no sub-category of its own), and its own
 * "View transactions" needs no query change -- `categoryId={row.categoryId}` is the PARENT's own
 * id, and categoryTransactions (src/lib/budgets.ts) already filters EFFECTIVE_CATEGORY =
 * categoryId exactly (no rollup), so it returns precisely this bucket's rows for free.
 * v1.58.0 (design §2): they open in the card Sheet, headed with the parent's direct spend.
 */
function DirectSpendRow({
  row,
  scope,
  userId,
  month,
}: {
  row: BudgetRow;
  scope: BudgetScope;
  userId: number | null;
  month: string;
}) {
  const openSheet = useContext(CardSheetContext);
  const Icon = categoryIcon(row.categoryName);

  return (
    <ListRow
      icon={<Icon className="h-4 w-4" />}
      title="Not in a sub-category"
      meta="No limit set"
      amount={<Money cents={row.directSpentCents} plain />}
      trailing={
        <button
          type="button"
          className={buttonClass('ghost', 'sm', 'px-2 text-xs')}
          aria-haspopup="dialog"
          onClick={() =>
            openSheet({
              scope,
              userId,
              month,
              categoryId: row.categoryId,
              title: `${row.categoryName} › Not in a sub-category`,
              categoryName: 'Not in a sub-category',
              figure: 'direct',
              history: false,
            })
          }
        >
          View transactions
        </button>
      }
    />
  );
}

/**
 * View mode's one card per top-level category (the "budgets stops being a table" ruling). Uses
 * MetricCard verbatim (ruling D1): icon from categoryIcon, a subtitle that says something real, a
 * percentage Pill, spent as the hero with "of $X" beside it, a ProgressBar, and the remaining/over
 * sentence as status. The footer action is "View breakdown" for a category with children (which
 * expands them as ChildBreakdownRows, the card spanning the full grid row while open) or "View
 * transactions" for a leaf category. v1.58.0 (design §2): a leaf's transactions open in the card
 * Sheet, so a leaf card never changes shape.
 */
function BudgetCategoryCard({
  row,
  scope,
  userId,
  month,
  groupState,
  predict,
  sinkingFunds,
}: {
  row: BudgetRow;
  scope: BudgetScope;
  userId: number | null;
  month: string;
  /** Only consulted when row.children.length > 0. */
  groupState: GroupOpenState;
  predict: RowPredictions | null;
  /** v1.13.0 ruling R11 / micro-ruling M9, keyed by category id -- looked up for this row's OWN
   *  category and passed through so every ChildBreakdownRow can look up its own entry too. */
  sinkingFunds: Record<number, SinkingFund>;
}) {
  const openSheet = useContext(CardSheetContext);
  const hasChildren = row.children.length > 0;
  const isOpen = hasChildren && groupState.isOpen(row.categoryId);
  const hasLimit = row.limitCents !== null;
  const pct = row.pct ?? 0;
  const Icon = categoryIcon(row.categoryName);
  const overChildren = row.children.filter((child) => child.overBudget).length;
  const projection = predict !== null ? (predict.projectionOf.get(row.categoryId) ?? null) : null;
  const sinkingFund = sinkingFunds[row.categoryId] ?? null;
  const cardId = budgetCardId(scope, userId, row.categoryId);
  const breakdownId = `${cardId}-breakdown`;

  // Spec 2026-10-21 (fix from Budgets) §2.6. Back to Budgets lands here with this card's id in the
  // URL hash: open a parent's breakdown once after mount. v1.58.0 (design §6): a leaf has nothing
  // inline left to open, so the hash only lands the page on it and is cleared; the Sheet never opens.
  useEffect(() => {
    if (window.location.hash !== `#${cardId}`) return;
    if (row.children.length > 0) groupState.open(row.categoryId);
    // One-shot: the hash names where the person came from, not a state to keep in sync. Cleared once
    // acted on, or a card they closed would reopen on its next mount (leaving Edit limits, say). A
    // null state lets the Next router keep its own history entry and take the new URL.
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // v1.21.0 item 2: "N categories" used to name the direct-spend bucket as if it were one of
  // them -- it is not (it carries no limit, so it can never be "over") -- so this reads
  // "N sub-categories" now, and overChildren above is already computed from `row.children`
  // alone, which never includes that bucket (see BudgetRow.directSpentCents's own doc comment).
  const subtitle = hasChildren
    ? `${row.children.length} sub-categor${row.children.length === 1 ? 'y' : 'ies'} · ${overChildren} over`
    : undefined;

  const statusText = !hasLimit
    ? 'No limit set for this month'
    : row.overBudget
      ? `${formatCents(Math.abs(row.remainingCents ?? 0))} over budget`
      : `${formatCents(row.remainingCents ?? 0)} remaining`;

  return (
    <MetricCard
      id={cardId}
      className={isOpen ? 'lg:col-span-3' : ''}
      icon={<Icon className="h-5 w-5" />}
      title={
        <>
          {row.categoryName}
          {row.isArchived ? <span className="ml-1.5 text-xs font-normal text-subtle">(archived)</span> : null}
        </>
      }
      subtitle={subtitle}
      pill={hasLimit ? <Pill tone={pillTone(pct)}>{Math.round(pct)}%</Pill> : <Pill tone="neutral">No limit</Pill>}
      value={formatCents(row.spentCents)}
      compare={hasLimit ? `of ${formatCents(row.limitCents as number)}` : undefined}
      bar={hasLimit ? <ProgressBar pct={pct} label={`${row.categoryName} budget used`} /> : undefined}
      status={
        <>
          {statusText}
          {/* v1.62.0: the month check-in. What it counts is said once, in plain words, at the top of
              the page -- never only in a title. Heading past the limit keeps the warning colour. */}
          {projection !== null ? (
            <>
              {' '}
              ·{' '}
              <span className={hasLimit && projection > (row.limitCents as number) ? 'text-warning' : undefined}>
                Heading for {formatCents(projection, { currency: true })}
              </span>
            </>
          ) : null}
          {sinkingFund ? (
            <>
              <br />
              Accumulating for {sinkingFund.itemName} — {formatCents(sinkingFund.carriedCents)} of{' '}
              {formatCents(sinkingFund.targetCents)} by {sinkingFund.dueDate}
            </>
          ) : null}
        </>
      }
      action={
        // v1.59.0: the shared card footer row. A parent's is a disclosure over its breakdown list; a
        // leaf's opens the transactions Sheet, so it says so and is no disclosure.
        hasChildren ? (
          <CardActionRow expanded={isOpen} controls={breakdownId} onClick={() => groupState.toggle(row.categoryId)}>
            {isOpen ? 'Hide breakdown' : 'View breakdown'}
          </CardActionRow>
        ) : (
          <CardActionRow
            opensDialog
            onClick={() =>
              openSheet({
                scope,
                userId,
                month,
                categoryId: row.categoryId,
                title: row.categoryName,
                categoryName: row.categoryName,
                figure: 'category',
                history: true,
              })
            }
          >
            View transactions
          </CardActionRow>
        )
      }
    >
      {/* F-06: a parent's six-month strip lives INSIDE the breakdown "View breakdown" opens, never a
          row every collapsed card renders -- gated on isOpen, so a closed card fetches nothing. A
          leaf's strip is at the top of its Sheet (v1.58.0, design §2). */}
      {isOpen ? (
        <CategoryHistoryStrip scope={scope} userId={userId} month={month} categoryId={row.categoryId} categoryName={row.categoryName} />
      ) : null}
      {hasChildren ? (
        // Ruling U2/U3, carried over from the table this replaces: a closed breakdown's children
        // stay in the DOM -- hidden via the real HTML attribute, not conditionally unmounted --
        // so a sinking-fund sentence or an over-budget marker on one of them is still readable by
        // a page-text scan (tests/app/budgets-page.test.tsx does exactly this) and by
        // find-in-page/assistive tech, even before anyone clicks "View breakdown". Unlike a
        // fetch-backed transactions panel, this list costs nothing extra to keep mounted -- it is
        // plain data budgetProgress() already returned.
        <ul id={breakdownId} hidden={!isOpen} className="-mx-4 mt-1 flex flex-col divide-y divide-line sm:-mx-5">
          {row.children.map((child) => (
            <ChildBreakdownRow
              key={child.categoryId}
              child={child}
              parentName={row.categoryName}
              scope={scope}
              userId={userId}
              month={month}
              sinkingFund={sinkingFunds[child.categoryId] ?? null}
            />
          ))}
          {/* v1.21.0 item 2: rendered last, and only when this parent actually carries direct
              spend -- a parent whose money always lands on a child renders exactly as it always
              has, with nothing appended. */}
          {row.directSpentCents !== 0 ? (
            <DirectSpendRow row={row} scope={scope} userId={userId} month={month} />
          ) : null}
        </ul>
      ) : null}
    </MetricCard>
  );
}

/**
 * Edit-limits mode's one row -- "the one thing the table did better", kept as its own compact
 * mode rather than folded into the card (a card busy enough to show spend, a bar and a pill has
 * no room left for an input, a rollover checkbox, a suggestion button and a carry sentence too).
 * Recursive, same as the table's old Row: a parent renders itself then its own children, indented
 * one level further. A disclosure row's children stay in the DOM (hidden, not unmounted) whether
 * this row is a top-level category or the parent that owns them -- see the `hidden` prop's own
 * doc comment below for why.
 */
function EditRow({
  row,
  depth,
  scope,
  userId,
  month,
  applyAction,
  editable,
  canToggleRollover,
  rolloverOn,
  predict,
  sinkingFunds,
  hidden = false,
  disclosure,
  onGroupLimitSaved,
}: {
  row: BudgetRow;
  depth: number;
  scope: BudgetScope;
  userId: number | null;
  month: string;
  applyAction: (formData: FormData) => void;
  editable: boolean;
  /**
   * v1.7.0 Task 11: admin, or for a personal-scope row its own owner -- a STRICTER gate than
   * `editable`, which lets every member edit a household row's amount. Rollover is a policy
   * choice about how a shared household budget behaves across months, so toggling it there is
   * admin-only; setRolloverAction carries the server-side twin of this check.
   */
  canToggleRollover: boolean;
  /** Category ids with rollover currently on, for this section (scope + user). */
  rolloverOn: Set<number>;
  predict: RowPredictions | null;
  /** v1.13.0 ruling R11 / micro-ruling M9: one linked bill's sinking-fund progress, keyed by
   *  category id (sinkingFundsFor, src/lib/bills.ts). */
  sinkingFunds: Record<number, SinkingFund>;
  /**
   * Ruling U2/U3: a collapsed group's children stay in the DOM -- hidden, not unmounted -- so an
   * edit in progress in one of them is never discarded by opening or closing the group, and
   * anything reading the page's raw markup (a browser's own find-in-page, an assistive-tech
   * tree walk) still sees the real figures even while the group is visually closed. Only ever
   * true for a depth-1 row: categories are limited to two levels (src/lib/categories.ts), so a
   * depth-1 row never has children of its own to pass this down to.
   */
  hidden?: boolean;
  /** Present only on the one EditRow per top-level category that actually has children (ruling
   *  U2: a parent with no children stays an ordinary row, so this is never passed for one).
   *  Carries everything a disclosure toggle needs to announce and control itself. */
  disclosure?: { open: boolean; onToggle: () => void };
  /** Ruling U6: bubbles a successful limit save -- this row's own, or (via the recursive call
   *  below) any child's -- up to whichever EditRow owns the "children add up to more than the
   *  parent" warning. Undefined on that owning row itself, which is how it knows to keep the
   *  report rather than forward it again. */
  onGroupLimitSaved?: (categoryId: number, previousBaseCents: number | null) => void;
}) {
  const suggestion = predict?.suggestionOf.get(row.categoryId) ?? null;
  const sinkingFund = sinkingFunds[row.categoryId] ?? null;
  // A parent's figure is the sum of its rows and is never typed: its field is "Everything else".
  const own = row.children.length > 0 ? row.everythingElse : row;
  const ownBaseCents = own?.baseLimitCents ?? null;

  // v1.12.1 (item X / UX-4, fix round 2). Clearing used to fire-and-forget the result of
  // setLimitAction (`void setLimitAction(...)`): a failure -- cross-origin rejection, someone
  // else's personal budget -- vanished with no message and the row looked cleared when it was
  // not. This reads the result and renders it inline beside the button, the same way
  // AutoSaveTextInput's own ErrorLine renders a failed save next to its control. Success needs
  // no message: the row re-rendering with `baseLimitCents: null` (and the clear button gone)
  // already says so.
  const [clearError, setClearError] = useState<string | null>(null);
  const clearLimit = async (formData: FormData) => {
    const result = await setLimitAction({}, formData);
    setClearError(result.error ?? null);
  };

  // Ruling U6's bookkeeping. Declared unconditionally (hooks cannot be conditional) even though
  // it is only ever READ on the one EditRow that also received `disclosure` -- an ordinary row,
  // or a child row that only ever forwards its own edits upward via `onGroupLimitSaved`, never
  // looks at its own copy of this state.
  const [ownGroupEdit, setOwnGroupEdit] = useState<{ categoryId: number; previousBaseCents: number | null } | null>(null);
  const [warningPending, setWarningPending] = useState(false);
  const [warningError, setWarningError] = useState<string | null>(null);

  // A child forwards through the callback its own parent handed it; the group header (which
  // receives no such callback, since nothing sits above it) is where a report actually lands.
  const reportLimitEdit =
    onGroupLimitSaved ??
    ((categoryId: number, previousBaseCents: number | null) => setOwnGroupEdit({ categoryId, previousBaseCents }));

  // The auto-save control below already calls setLimitAction (via `saveLimit`); this only adds
  // the bookkeeping ruling U6's Undo button needs. A real failure still surfaces exactly the way
  // it always has -- AutoSaveTextInput's own ErrorLine, reading the same `result.error`.
  const trackedSaveLimit = async (formData: FormData) => {
    const previousBaseCents = ownBaseCents;
    const result = await saveLimit(formData);
    if (!result.error) reportLimitEdit(row.categoryId, previousBaseCents);
    return result;
  };

  // Ruling U6: summed on the BASE limit, not the effective one -- rollover's carried-forward
  // cents (carryCents) answer a different question (what survived from past underspend), and
  // folding it in here would make "Raise Housing to $X" write a number nobody actually typed
  // into any field. Only meaningful on the one EditRow that owns a disclosure; every other row
  // leaves these at 0/false and renders nothing that reads them.
  const childrenBaseSumCents = disclosure
    ? row.children.reduce((sum, child) => sum + (child.baseLimitCents ?? 0), 0)
    : 0;
  const overParentLimit = disclosure !== undefined && row.baseLimitCents !== null && childrenBaseSumCents > row.baseLimitCents;

  const submitLimitFor = (categoryId: number, cents: number | null) => {
    const formData = new FormData();
    formData.set('scope', scope);
    formData.set('userId', userId === null ? '' : String(userId));
    formData.set('month', month);
    formData.set('categoryId', String(categoryId));
    formData.set('amount', cents === null ? '' : (cents / 100).toFixed(2));
    return saveLimit(formData);
  };

  const raiseParentToChildrenSum = async () => {
    setWarningPending(true);
    setWarningError(null);
    const previousBaseCents = row.baseLimitCents;
    const result = await submitLimitFor(row.categoryId, childrenBaseSumCents);
    setWarningPending(false);
    if (result.error) {
      setWarningError(result.error);
      return;
    }
    setOwnGroupEdit({ categoryId: row.categoryId, previousBaseCents });
  };

  const undoLastGroupEdit = async () => {
    if (ownGroupEdit === null) return;
    setWarningPending(true);
    setWarningError(null);
    const result = await submitLimitFor(ownGroupEdit.categoryId, ownGroupEdit.previousBaseCents);
    setWarningPending(false);
    if (result.error) {
      setWarningError(result.error);
      return;
    }
    setOwnGroupEdit(null);
  };

  return (
    <>
      <div
        id={rowId(scope, userId, row.categoryId)}
        hidden={hidden}
        className={`border-b border-line px-4 py-2 last:border-b-0 sm:px-5 ${depth === 0 ? 'bg-surface-2' : ''}`}
      >
        {/* 2026-09-01 fix (reported: rollover text appearing in a row threw the row's
            alignment off). Tier 1 -- every CONTROL in the row (name/disclosure, the amount input
            or its read-only span, clear, the suggestion button, the rollover checkbox) lives in
            this one flex-wrap container, and nothing else does. The carried-amount and
            sinking-fund sentences used to be flex ITEMS in here too, each carrying `w-full` --
            and `w-full` inside `flex-wrap` forces a line break, so on the one row that had
            something to report, every control declared after that note got shoved onto a second
            line while its neighbours (nothing to report) stayed on one. Moving both notes below
            this div entirely (Tier 2, at the bottom of this component) removes them from this
            flex layout altogether: a control's position here now depends only on the OTHER
            controls, never on whether a note happens to exist this month. */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {/* 2026-08-30 fix (a reported screen): "Food" and "Transport" clipped their own "Over
              b…" pill on a narrow phone. This div had no `flex-wrap` of its own, and Pill.tsx
              carries `shrink-0` -- so once the name (which had no `min-w-0`, and therefore
              refused to shrink below its own text width either) and the pill together outgrew
              the row, neither could give ground and the excess just overflowed past Card's own
              `overflow-hidden` edge instead of reflowing. `flex-wrap` here lets the pill drop to
              its own line under the name instead of fighting it for the same one. */}
          <div style={{ paddingLeft: `${depth * 20}px` }} className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {disclosure ? (
              // v1.59.0: the shared disclosure look (ruling U3's chevron, right at rest and down
              // when open). `min-w-0` lets the button shrink below its text width, which is what
              // gives the flex-wrap above room to drop the pill to its own line on a phone.
              <DisclosureButton
                open={disclosure.open}
                onToggle={disclosure.onToggle}
                controls={row.children.map((child) => rowId(scope, userId, child.categoryId)).join(' ')}
                className="min-w-0"
              >
                {row.categoryName}
              </DisclosureButton>
            ) : (
              <span className={`min-w-0 ${depth === 0 ? 'font-medium text-ink' : 'text-muted'}`}>{row.categoryName}</span>
            )}
            {row.isArchived ? <span className="text-xs text-subtle">(archived)</span> : null}
            {/* Ruling U3: the marker that lets an over-budget group still announce itself while its
                disclosure is closed -- a different signal from the U6 warning below, which is
                about the children's LIMITS outgrowing the parent's, not about actual spend. */}
            {disclosure && row.overBudget ? <Pill tone="negative">Over budget</Pill> : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {row.isArchived || !editable ? (
              // Two reasons a limit is not editable here. Archived categories can no longer
              // be actively budgeted (spec section 3) — the row is a read-only record of the
              // spend it still rolled up this month. And a non-admin looking at someone
              // else's personal budget may only read it: setLimitAction rejects the write,
              // so rendering an input that always fails is a promise the server won't keep.
              <span className="text-xs text-subtle">
                {row.limitCents === null
                  ? 'read-only'
                  : row.baseLimitCents !== null && row.carryCents > 0
                    ? `${formatCents(row.baseLimitCents)} plus ${formatCents(row.carryCents)} carried · read-only`
                    : `${formatCents(row.limitCents)} · read-only`}
              </span>
            ) : (
              <>
                {/* This must default to the BASE limit, never the effective `limitCents`: a save
                    writes the base (setLimitAction -> upsertBudget), so defaulting to the
                    effective number would bake the carry into the base on the next edit. */}
                <AutoSaveTextInput
                  name="amount"
                  defaultValue={ownBaseCents === null ? '' : (ownBaseCents / 100).toFixed(2)}
                  fields={{
                    scope,
                    userId: userId === null ? '' : String(userId),
                    month,
                    categoryId: String(row.categoryId),
                  }}
                  action={trackedSaveLimit}
                  ariaLabel={`Monthly limit for ${row.children.length > 0 ? `everything else in ${row.categoryName}` : row.categoryName}`}
                  inputMode="decimal"
                  placeholder="none"
                  // 2026-08-30 fix: this className used to REPLACE AutoSaveTextInput's own default
                  // (AUTO_SAVE_CONTROL), which is the only place `min-h-11 sm:min-h-0` lived --
                  // so this one input, alone among the row's auto-save controls, had no 44px
                  // floor on a phone. Carried over explicitly rather than reverting to the
                  // default class, since `w-24 ... text-right text-xs` is still what this
                  // particular cell needs at every width.
                  className="field-control w-24 px-2 py-1 text-right text-xs min-h-11 sm:min-h-0"
                />
                {ownBaseCents !== null ? (
                  <form action={clearLimit}>
                    <input type="hidden" name="scope" value={scope} />
                    <input type="hidden" name="userId" value={userId ?? ''} />
                    <input type="hidden" name="month" value={month} />
                    <input type="hidden" name="categoryId" value={row.categoryId} />
                    <input type="hidden" name="amount" value="" />
                    <button
                      type="submit"
                      aria-label={`Clear the budget for ${row.categoryName} from this month forward`}
                      title="Clears this budget from this month forward"
                      className={buttonClass('ghost', 'sm', 'px-2 text-xs')}
                    >
                      clear
                    </button>
                    {clearError ? (
                      <span role="alert" className="ml-1.5 text-xs font-medium text-negative-soft-fg">
                        {clearError}
                      </span>
                    ) : null}
                  </form>
                ) : null}
                {suggestion ? (
                  <form action={applyAction}>
                    <input type="hidden" name="scope" value={scope} />
                    <input type="hidden" name="userId" value={userId ?? ''} />
                    <input type="hidden" name="month" value={month} />
                    <input type="hidden" name="categoryId" value={row.categoryId} />
                    <button
                      type="submit"
                      className={buttonClass('ghost', 'sm', 'px-2 text-xs')}
                      title={`Median of the last ${suggestion.monthsUsed} full months${
                        suggestion.trend.direction === 'rising'
                          ? ', adjusted for a rising trend'
                          : suggestion.trend.direction === 'falling'
                            ? ', adjusted for a falling trend'
                            : ''
                      }${suggestion.seasonalApplied ? ', adjusted for the same month last year' : ''}. Confidence: ${suggestion.confidence}.`}
                    >
                      Use {formatCents(suggestion.suggestedCents, { currency: true })}
                    </button>
                  </form>
                ) : null}
              </>
            )}
            {!row.isArchived && canToggleRollover ? (
              <AutoSaveCheckbox
                name="enabled"
                defaultChecked={rolloverOn.has(row.categoryId)}
                fields={{
                  scope,
                  userId: userId === null ? '' : String(userId),
                  month,
                  categoryId: String(row.categoryId),
                }}
                action={saveRollover}
                label="Roll over unspent"
              />
            ) : null}
          </div>
        </div>

        {/* Tier 2 -- notes about this row, rendered BELOW the controls div above rather than
            inside it. Plain block-level <p>s, not flex items of anything, so neither one can
            ever be what forces a control in Tier 1 onto a second line -- see this component's
            own doc comment above Tier 1 for the mechanism that used to let them. Only ever
            reached on the editable branch: the read-only span above already folds the same
            carried figure into its own single line of text (see "read-only" branch above), so
            it never doubles this sentence. */}
        {!row.isArchived && editable && row.baseLimitCents !== null && row.carryCents > 0 ? (
          <p style={{ paddingLeft: `${depth * 20}px` }} className="pt-1 text-xs text-muted">
            {formatCents(row.baseLimitCents)} plus {formatCents(row.carryCents)} carried
          </p>
        ) : null}
        {!row.isArchived && editable && sinkingFund ? (
          <p style={{ paddingLeft: `${depth * 20}px` }} className="pt-1 text-xs text-muted">
            {/* Ruling R11: rollover IS the envelope; this sentence is what makes it legible.
                It reports what the carry already is -- it does not set a target and it does not
                change the limit above it. */}
            Accumulating for {sinkingFund.itemName} — {formatCents(sinkingFund.carriedCents)} of{' '}
            {formatCents(sinkingFund.targetCents)} by {sinkingFund.dueDate}
          </p>
        ) : null}
      </div>
      {overParentLimit ? (
        <div className="border-b border-line px-4 py-3 sm:px-5">
          <Notice tone="warning">
            <p>
              Children add up to {formatCents(childrenBaseSumCents)} —{' '}
              {formatCents(childrenBaseSumCents - (row.baseLimitCents ?? 0))} over {row.categoryName}&apos;s limit.
            </p>
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                className={buttonClass('secondary', 'sm', 'min-h-11 sm:min-h-0')}
                disabled={warningPending}
                onClick={() => void raiseParentToChildrenSum()}
              >
                Raise {row.categoryName} to {formatCents(childrenBaseSumCents)}
              </button>
              {/* Ruling U6: omitted entirely, not disabled, when there is no previous value to
                  restore -- a fresh page load has seen no edit yet this session, and a button
                  that would do nothing is worse than no button at all. */}
              {ownGroupEdit !== null ? (
                <button
                  type="button"
                  className={buttonClass('ghost', 'sm', 'min-h-11 sm:min-h-0')}
                  disabled={warningPending}
                  onClick={() => void undoLastGroupEdit()}
                >
                  Undo
                </button>
              ) : null}
            </div>
            {warningError ? (
              <p role="alert" className="text-xs font-medium text-negative-soft-fg">
                {warningError}
              </p>
            ) : null}
          </Notice>
        </div>
      ) : null}
      {row.children.map((child) => (
        <EditRow
          key={child.categoryId}
          row={child}
          depth={depth + 1}
          scope={scope}
          userId={userId}
          month={month}
          applyAction={applyAction}
          editable={editable}
          canToggleRollover={canToggleRollover}
          rolloverOn={rolloverOn}
          predict={predict}
          sinkingFunds={sinkingFunds}
          hidden={disclosure ? !disclosure.open : hidden}
          onGroupLimitSaved={disclosure ? reportLimitEdit : onGroupLimitSaved}
        />
      ))}
    </>
  );
}

/**
 * v1.59.0 item 11: a section's header actions, built once for the household and for every person
 * so the two never drift (ruling D1, which the old EditLimitsToggle carried). HeaderActions gives
 * them one style and folds them into an "Actions" menu on a phone. The gates are the ones the
 * buttons always had.
 */
function sectionActions({
  fields,
  editable,
  copyTitle,
  copyAction,
  applyAllAction,
  canApplyAll,
  hasGroups,
  groupState,
  editMode,
  onToggleEdit,
}: {
  /** What Copy previous month and Apply all suggestions post: the scope, the person, the month. */
  fields: Record<string, string>;
  /** The ownership rule of the limit inputs: no copy where copyPreviousMonthAction would refuse it. */
  editable: boolean;
  copyTitle?: string;
  copyAction: (formData: FormData) => void;
  applyAllAction: (formData: FormData) => void;
  /** MUST-15.1: a control that cannot act is not offered, so no apply-all without suggestions. */
  canApplyAll: boolean;
  /** Ruling U2/U3: only when something in the section can collapse, and regardless of editing rights. */
  hasGroups: boolean;
  groupState: GroupOpenState;
  editMode: boolean;
  onToggleEdit: () => void;
}): HeaderAction[] {
  const actions: HeaderAction[] = [];
  if (editable) {
    actions.push({ key: 'copy', label: 'Copy previous month', title: copyTitle, action: copyAction, fields });
    if (canApplyAll) {
      actions.push({
        key: 'apply-all',
        label: 'Apply all suggestions',
        title: 'Only fills in categories with no limit set. Nothing you have typed is changed.',
        action: applyAllAction,
        fields,
      });
    }
  }
  if (hasGroups) {
    actions.push({
      key: 'groups',
      label: groupState.anyCollapsed ? 'Expand all' : 'Collapse all',
      onSelect: groupState.anyCollapsed ? groupState.expandAll : groupState.collapseAll,
    });
  }
  // Switches the section between the card grid and the compact edit list.
  actions.push({ key: 'edit', label: editMode ? 'Done editing' : 'Edit limits', onSelect: onToggleEdit });
  return actions;
}

/**
 * The shared body of a section -- household or personal -- so the two never grow their own,
 * slightly different card-or-list logic (ruling D1). `editMode` off renders the MetricCard grid
 * (goals-client.tsx:99's own `grid gap-4 md:grid-cols-2 lg:grid-cols-3`); on, the compact
 * Edit-limits list, wrapped in a bordered Card the way the table it replaces always was.
 */
function BudgetSectionBody({
  rows,
  scope,
  userId,
  month,
  editMode,
  editable,
  canToggleRollover,
  rolloverOn,
  predict,
  sinkingFunds,
  applyAction,
  groupState,
  uncategorized,
}: {
  rows: BudgetRow[];
  scope: BudgetScope;
  userId: number | null;
  month: string;
  editMode: boolean;
  editable: boolean;
  canToggleRollover: boolean;
  rolloverOn: Set<number>;
  predict: RowPredictions | null;
  sinkingFunds: Record<number, SinkingFund>;
  applyAction: (formData: FormData) => void;
  groupState: GroupOpenState;
  /** Spec 2026-10-21 §2.2: this section's uncategorized spending; the grid's first card when non-zero. */
  uncategorized: UncategorizedSpend | null;
}) {
  if (editMode) {
    return (
      <Card as="div">
        {rows.map((row) => (
          <EditRow
            key={row.categoryId}
            row={row}
            depth={0}
            scope={scope}
            userId={userId}
            month={month}
            applyAction={applyAction}
            editable={editable}
            canToggleRollover={canToggleRollover}
            rolloverOn={rolloverOn}
            predict={predict}
            sinkingFunds={sinkingFunds}
            disclosure={
              row.children.length > 0
                ? { open: groupState.isOpen(row.categoryId), onToggle: () => groupState.toggle(row.categoryId) }
                : undefined
            }
          />
        ))}
      </Card>
    );
  }
  return (
    // grid-cols-1, not the implicit auto column: an open breakdown's truncated rows still count at
    // full width when an auto column sizes itself, which pushed a phone's page sideways.
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
      <UncategorizedSpendCard
        spend={uncategorized}
        href={transactionsHref(
          { range: { from: monthStart(month), to: monthEnd(month) }, person: scope === 'personal' ? userId : null },
          uncategorized?.queueShowsSameRows ? { kind: 'uncategorized-queue' } : { kind: 'uncategorized-spending' },
        )}
      />
      {rows.map((row) => (
        <BudgetCategoryCard
          key={row.categoryId}
          row={row}
          scope={scope}
          userId={userId}
          month={month}
          groupState={groupState}
          predict={predict}
          sinkingFunds={sinkingFunds}
        />
      ))}
    </div>
  );
}

/**
 * Extracted from BudgetsClient's own `personal.map(...)` (v1.18.0 Lane 2) because a per-section
 * collapse state (`useGroupOpenState`) is a React hook, and hooks cannot be called from inside a
 * `.map` callback that lives directly in another component's body -- the number of times it
 * would run depends on `personal.length`, which breaks the fixed call order React requires. A
 * real component, one instance per person with its own stable `key`, is the only place this
 * hook (and, since Lane 1, its own Edit-limits toggle) can live.
 */
function PersonalCard({
  person,
  month,
  currentUserId,
  editable,
  copyAction,
  applyAction,
  applyAllAction,
  personPredict,
  showHistorySentence,
  personNoAttribution,
  gridVisible,
}: {
  person: {
    userId: number;
    name: string;
    rows: BudgetRow[];
    rolloverIds?: number[];
    sinkingFunds?: Record<number, SinkingFund>;
    uncategorized?: UncategorizedSpend;
  };
  month: string;
  currentUserId: number;
  editable: boolean;
  copyAction: (formData: FormData) => void;
  applyAction: (formData: FormData) => void;
  applyAllAction: (formData: FormData) => void;
  personPredict: RowPredictions | null;
  showHistorySentence: boolean;
  personNoAttribution: boolean;
  /** v1.21.0 item 1: whether THIS person is the scope the pill currently selects (computed by
   *  the caller's `personalGridVisible`, which also covers the self-viewer exception -- see its
   *  own doc comment). Gates only the category grid below; this card's own header, totals and
   *  actions render unconditionally regardless. */
  gridVisible: boolean;
}) {
  const personRolloverOn = new Set(person.rolloverIds ?? []);
  // Ruling U2: only a category that actually HAS children becomes a disclosure -- an ordinary
  // row is never counted here, so Expand all/Collapse all never appears for a section with none.
  const groupIds = person.rows.filter((row) => row.children.length > 0).map((row) => row.categoryId);
  // Ruling U5: keyed by this person's own id, distinct from the household key below and from
  // every other person's, so opening Bob's "Food" group never opens Alice's.
  const groupState = useGroupOpenState(`budgets:groups:personal:${person.userId}`, groupIds);
  const [editMode, setEditMode] = useState(false);

  return (
    <section className="flex flex-col gap-4">
      <Card as="div">
        <CardHeader
          title={
            <>
              {person.name}
              {person.userId === currentUserId ? ' (you)' : ''}
              {editable ? null : <span className="ml-2 text-xs font-normal text-subtle">read-only</span>}
            </>
          }
          description="Personal limits, on top of the household ones."
          action={
            // Ruling U3: Expand all is offered regardless of edit permission -- expanding a group
            // to read its children is not an edit, so a read-only section keeps it.
            <HeaderActions
              menuLabel={`Actions for ${person.name}`}
              actions={sectionActions({
                fields: { scope: 'personal', userId: String(person.userId), month },
                editable,
                copyAction,
                applyAllAction,
                canApplyAll: personPredict !== null && personPredict.suggestionOf.size > 0,
                hasGroups: groupIds.length > 0,
                groupState,
                editMode,
                onToggleEdit: () => setEditMode((open) => !open),
              })}
            />
          }
        />
        {showHistorySentence || personNoAttribution ? (
          <CardBody className="pt-0">
            {showHistorySentence ? (
              <p className="text-sm text-muted">Suggestions appear once there are three full calendar months of history.</p>
            ) : null}
            {personNoAttribution ? (
              <p className="text-sm text-muted">
                {/* L-6: "to you" is only true in the viewer's own section. Everyone else's
                    section names the person it is actually about. */}
                No transactions are attributed {person.userId === currentUserId ? 'to you' : `to ${person.name}`} yet, so
                there is nothing to base a personal suggestion on.
              </p>
            ) : null}
          </CardBody>
        ) : null}
      </Card>
      {/* v1.21.0 item 1: the ONE thing the scope pill decides for this section too -- the Card
          above (name, description, Copy previous month, Apply all suggestions, Expand/collapse,
          Edit limits toggle) renders unconditionally either way. */}
      {gridVisible ? (
        <BudgetSectionBody
          rows={person.rows}
          scope="personal"
          userId={person.userId}
          month={month}
          editMode={editMode}
          // Same admin-or-owner rule as editable, for personal scope (unlike
          // household, where rollover is admin-only but the amount is not).
          editable={editable}
          canToggleRollover={editable}
          rolloverOn={personRolloverOn}
          predict={personPredict}
          sinkingFunds={person.sinkingFunds ?? {}}
          applyAction={applyAction}
          groupState={groupState}
          uncategorized={person.uncategorized ?? null}
        />
      ) : null}
    </section>
  );
}

/** v1.59.0 item 15: the page's income figures for the scope the pill shows, and what to call it. */
export type BudgetsIncome = BudgetIncomeLine & { scopeLabel: string };

/**
 * v1.59.0 item 15. The month's money in, spending and net for the scope the pill shows (the
 * Dashboard's own figures, uncategorized money in named the way its Money in tile names it), then
 * typical income and whether this month's budgets run past it.
 * Owner decision 4: a person's line is that person's own attributed money and never falls back to
 * the household's, so a person with no income attributed to them gets a pointer to person rules
 * instead of a comparison against nothing.
 */
function IncomeLine({ income, currentUserId, isAdmin }: { income: BudgetsIncome; currentUserId: number; isAdmin: boolean }) {
  const months = income.typicalMonths.map(shortMonthLabel);
  const listed = months.length > 1 ? `${months.slice(0, -1).join(', ')} and ${months[months.length - 1]}` : (months[0] ?? '');
  const span = months.length > 1 ? `${months[0]}-${months[months.length - 1]}` : (months[0] ?? '');
  const isYou = income.attributedUserId === currentUserId;
  const figures =
    `${income.scopeLabel}, ${monthLabel(income.month)}: Money in ${formatCents(income.incomeCents)} · ` +
    `Spent ${formatCents(income.spendCents)} · Net ${formatCents(income.netCents, { showSign: true })}`;

  let typical: ReactNode;
  if (income.noAttributedIncome) {
    typical = (
      <p className="text-sm text-muted">
        {`No income is assigned to ${isYou ? 'you' : income.scopeLabel} yet in ${span}. `}
        {`To count a paycheque as ${isYou ? 'yours' : 'theirs'}, `}
        {/* Merchant rules is an admin page; a member is told who can do it rather than sent to a refusal. */}
        {isAdmin ? (
          <>
            add a person rule on its description in{' '}
            <Link href="/settings/merchant-rules" className="font-medium text-accent-text underline underline-offset-2">
              Settings → Merchant rules
            </Link>
            , then use Apply now.
          </>
        ) : (
          'an admin can add a person rule on its description in Settings → Merchant rules and use Apply now.'
        )}
      </p>
    );
  } else if (income.typicalIncomeCents === null) {
    typical = <p className="text-sm text-muted">Typical income appears once there are three full calendar months of history.</p>;
  } else if (income.typicalIncomeCents === 0) {
    typical = <p className="text-sm text-muted">{`No income was recorded in ${span}.`}</p>;
  } else {
    typical = (
      <p className="text-sm text-muted">{`Typical income ${formatCents(income.typicalIncomeCents)} — the average of ${listed}.`}</p>
    );
  }

  return (
    <Card as="div">
      <CardBody className="flex flex-col gap-1 pt-4">
        <p className="text-sm font-medium text-ink">{figures}</p>
        {/* v1.60.0 item 2: Net counts money in that has no category yet, Money in and Spent do
            not, so it is named in a quiet line and the three figures above still add up. */}
        {income.uncategorizedInCents > 0 ? (
          <p className="text-xs text-muted">{`Money in: plus ${formatCents(income.uncategorizedInCents)} not categorized yet`}</p>
        ) : null}
        {typical}
        {!income.noAttributedIncome && income.overTypicalByCents !== null ? (
          <p className="text-sm text-warning">
            {`This month's budgets add up to ${formatCents(income.budgetedLimitCents)}, ${formatCents(income.overTypicalByCents)} more than typical income.`}
          </p>
        ) : null}
      </CardBody>
    </Card>
  );
}

/**
 * Spec 2026-10-21 (fix from Budgets) §2.3. What a card's row panel needs to offer a fix: the
 * category list for the picker, and who may author rules or administer. Provided by BudgetsClient
 * around the whole page; the panel reads it. `rowOf` (v1.58.0, design §2) is this render's row for a
 * card, so the Sheet's header figure follows a revalidation.
 */
const BudgetsPageContext = createContext<{
  categories: CategoryLike[];
  canAuthorRules: boolean;
  isAdmin: boolean;
  /** v1.63.0. Who a split part can be set to; null for a self viewer (no household scope). */
  people: { id: number; name: string }[] | null;
  rowOf: (scope: BudgetScope, userId: number | null, categoryId: number) => BudgetRow | null;
}>({
  categories: [],
  canAuthorRules: false,
  isAdmin: false,
  people: null,
  rowOf: () => null,
});

export function BudgetsClient({
  month,
  currentUserId,
  currentUserIsAdmin = false,
  selectedPersonId = null,
  household,
  householdRolloverIds = [],
  householdTotals,
  householdUncategorized = null,
  personal,
  predictions = null,
  householdSinkingFunds = {},
  savingsProgress = null,
  categories = [],
  income = null,
}: {
  month: string;
  currentUserId: number;
  currentUserIsAdmin?: boolean;
  /**
   * v1.21.0 item 1: which scope's category GRID is showing -- null for Household (the
   * default), a person's id for theirs. Read and validated server-side (budgets/page.tsx),
   * never client state -- a pill is a plain link to `?person=<id>`, a full navigation, the
   * same as the dashboard's own person-scope nav.
   *
   * Deliberately NOT a filter over `household`/`personal` themselves -- see this file's own
   * doc comment above BudgetSectionBody's household and PersonalCard call sites. Household and
   * personal budgets are separate records with their own limits, not one dataset viewed
   * through a filter, so every section's SUMMARY (its CardHeader, its totals, its "Copy
   * previous month"/"Apply all suggestions" actions) renders unconditionally at every setting
   * of this prop; only which section's GRID (BudgetSectionBody) is mounted follows it.
   *
   * Ruling R2: a self viewer's `household` is null, and for them this filter never applies at
   * all (see `personalGridVisible` below) -- their own, only, personal section always shows its
   * grid, which is also why they get no pills to change this with in the first place.
   */
  selectedPersonId?: number | null;
  /** v1.13.0 ruling R2: null for a self viewer -- there is no household scope for them at all,
   *  and the Household card below does not render. */
  household: BudgetRow[] | null;
  /** v1.7.0 Task 11: category ids (household scope) with "Roll over unspent" currently on. */
  householdRolloverIds?: number[];
  /** Ruling R2: null exactly when `household` is -- always both together. */
  householdTotals: { budgetedLimitCents: number; budgetedSpentCents: number; totalSpentCents: number } | null;
  /** Spec 2026-10-21 §2.2: household uncategorized spending; null for a self viewer, like `household`. */
  householdUncategorized?: UncategorizedSpend | null;
  personal: {
    userId: number;
    name: string;
    rows: BudgetRow[];
    rolloverIds?: number[];
    /** v1.13.0 ruling R11 / micro-ruling M9: this person's OWN sinkingFundsFor() result,
     *  serialized to a plain object keyed by category id. Computed per section on the server
     *  (see budgets/page.tsx) -- never shared with the household section's own map, since
     *  sinkingFundsFor's Map is keyed by categoryId alone with no scope of its own. */
    sinkingFunds?: Record<number, SinkingFund>;
    uncategorized?: UncategorizedSpend;
  }[];
  /** MUST-14.1: null for a past or future month, and on any caller that has none. */
  predictions?: BudgetPredictions | null;
  /** v1.13.0 ruling R11 / micro-ruling M9: the Household section's own sinkingFundsFor()
   *  result, serialized to a plain object keyed by category id. */
  householdSinkingFunds?: Record<number, SinkingFund>;
  /** Ruling T3: household scope only, so this is null exactly when `household` is (a self
   *  viewer has no household scope to set a target for at all -- same pairing as
   *  householdTotals above). */
  savingsProgress?: SavingsProgress | null;
  /**
   * Spec 2026-10-21 (fix from Budgets) §2.3: the categories for a row's category picker, archived
   * ones included (v1.57.2) so a row on an archived category's card can show its own.
   */
  categories?: CategoryLike[];
  /**
   * v1.59.0 item 15: the income line for the scope the pill shows -- the household's, or the
   * selected person's own (a self viewer's is always their own; budgets/page.tsx decides). Null
   * renders no line.
   */
  income?: BudgetsIncome | null;
}) {
  const [copyState, dispatchCopy] = useActionState(copyPreviousMonthAction, initial);
  const [applyState, dispatchApply] = useActionState(applySuggestionAction, initial);
  const [applyAllState, dispatchApplyAll] = useActionState(applyAllSuggestionsAction, initial);
  const [householdEditMode, setHouseholdEditMode] = useState(false);

  // ONE banner, showing only the most recent submission. Independent action states
  // rendered side by side meant a success message from a save sat next to a fresh error
  // from a copy (and the other way round), so the page reported two contradictory
  // outcomes at once. Remembering which action fired last is enough to keep the banner
  // honest without merging the server actions. The limit and rollover controls report
  // themselves, inline, beside the control that failed -- a per-row failure now names its
  // own row by position instead of appearing at the top of the page.
  const [latest, setLatest] = useState<'copy' | 'apply' | 'applyAll' | null>(null);
  const copyAction = (formData: FormData) => {
    setLatest('copy');
    dispatchCopy(formData);
  };
  const applyAction = (formData: FormData) => {
    setLatest('apply');
    dispatchApply(formData);
  };
  const applyAllAction = (formData: FormData) => {
    setLatest('applyAll');
    dispatchApplyAll(formData);
  };
  const banner: BudgetActionState =
    latest === 'copy' ? copyState : latest === 'apply' ? applyState : latest === 'applyAll' ? applyAllState : initial;

  // Members may edit household budgets and their OWN personal budgets; admins may edit
  // anyone's (mirrors setLimitAction / copyPreviousMonthAction, spec section 6).
  const canEditPersonal = (userId: number) => currentUserIsAdmin || userId === currentUserId;

  // MUST-14.2: two Map.get calls are the whole of the client's involvement, built once per
  // section rather than per row.
  const rowPredict = (section: SectionPredictions | undefined): RowPredictions | null =>
    predictions == null || section === undefined
      ? null
      : {
          suggestionOf: new Map(section.suggestions.map((entry) => [entry.categoryId, entry])),
          projectionOf: new Map(section.projections.map((entry) => [entry.categoryId, entry.projectedCents])),
        };

  const householdPredict = rowPredict(predictions?.household);
  const personalPredict = new Map(
    (predictions?.personal ?? []).map((entry) => [entry.userId, rowPredict(entry.predictions)]),
  );

  // v1.7.0 Task 11: "Roll over unspent" is admin, and for a personal-scope budget its own
  // owner -- STRICTER than canEditPersonal for household scope (any member may edit a
  // household amount, but rollover is a policy choice about the shared budget, so changing it
  // there is admin-only). For personal scope the two checks are the same admin-or-owner rule.
  const householdRolloverOn = new Set(householdRolloverIds);

  // Ruling U2: only a category that actually has children becomes a disclosure. Called
  // unconditionally (household ?? [] rather than skipping the hook when household is null) --
  // hooks cannot be called only on some renders, and a self viewer's empty groupIds list simply
  // never renders the Expand all/Collapse all button below.
  const householdGroupIds = (household ?? []).filter((row) => row.children.length > 0).map((row) => row.categoryId);
  const householdGroupState = useGroupOpenState('budgets:groups:household', householdGroupIds);

  // Ruling U2/item 3: "spent $0.00 of $0.00 budgeted" is not information, it is three zeros
  // saying "you have not set any budgets" -- the same all-zero test the household total bar
  // below already uses to fall back to "No budget" instead of a real $0 bar.
  const noHouseholdBudgets =
    householdTotals !== null && householdTotals.budgetedLimitCents === 0 && householdTotals.budgetedSpentCents === 0;

  // v1.21.0 item 1: Household's own grid follows the pill -- mounted only while Household is
  // the selected scope, which is also the default (selectedPersonId's own doc comment). This
  // is read only inside the `household !== null` block below, so a self viewer (whose
  // `selectedPersonId` is forced null right alongside `household` being null, ruling R2) never
  // has this decide anything -- there is no Household section for it to gate in the first place.
  const householdGridVisible = selectedPersonId === null;
  // A person's own grid follows the SAME pill, with one deliberate exception: `household ===
  // null` means there is no household scope to distinguish a selection FROM (a self viewer,
  // ruling R2) -- there are no pills, and the one personal section they have is the only thing
  // on the page, so it always shows rather than waiting on a selection nothing ever sets it to.
  const personalGridVisible = (userId: number): boolean => household === null || selectedPersonId === userId;

  // v1.58.0 (design §2): every row on this render, children included, so a card's Sheet reads its
  // live figure; a card that has left the page finds nothing.
  const rowIndex = new Map<string, BudgetRow>();
  const indexRows = (scope: BudgetScope, rowUserId: number | null, rows: BudgetRow[]) => {
    for (const entry of rows) {
      rowIndex.set(`${scope}:${rowUserId ?? 'h'}:${entry.categoryId}`, entry);
      indexRows(scope, rowUserId, entry.children);
    }
  };
  indexRows('household', null, household ?? []);
  for (const person of personal) indexRows('personal', person.userId, person.rows);
  const rowOf = (scope: BudgetScope, rowUserId: number | null, categoryId: number): BudgetRow | null =>
    rowIndex.get(`${scope}:${rowUserId ?? 'h'}:${categoryId}`) ?? null;

  return (
    <BudgetsPageContext.Provider value={{
      categories,
      canAuthorRules: household !== null,
      isAdmin: currentUserIsAdmin,
      people: household === null ? null : personal.map((person) => ({ id: person.userId, name: person.name })),
      rowOf,
    }}>
    <RowFixHost>
    <CardSheetHost>
    <div className="flex flex-col gap-4 sm:gap-5">
      {/* Ruling U1 (v1.18.0): no eyebrow. MonthNav in `actions` already names the month, in the
          control that changes it -- an eyebrow beside it made the header state one fact twice,
          and the reader had to work out which of the two was authoritative. */}
      <PageHeader
        title="Budgets"
        description="A limit set here applies to this month and every month after it, until you change it again."
        actions={
          // v1.21.0 item 1 (2026-08-30 plan, item 1): PageHeader's own actions slot is a plain
          // row now (item 5 the same plan already shipped) -- a caller stacking several rows
          // composes its own column, exactly the way dashboard/page.tsx does for its own
          // month-nav-plus-pills pair. See PageHeader.tsx's own doc comment.
          <div className="flex w-full flex-col items-start gap-2 sm:items-end">
            <MonthNav
              month={month}
              basePath="/budgets"
              // Ruling (dashboard's own T7 precedent): the scope pill must survive a month
              // change, or picking a different month would silently reset which grid is
              // showing. Household (null) carries nothing extra, same as the dashboard's own
              // `person=` omission for its own default scope.
              extraParams={selectedPersonId !== null ? { person: String(selectedPersonId) } : {}}
            />
            {/* Ruling R2: no pills at all for a self viewer -- `household` is null for them
                (same gate the section below uses), and rendering even a disabled/inactive pill
                here would be the thing that leaks a household scope exists at all. */}
            {household !== null ? (
              <PillNav
                groupLabel="Which budgets to show"
                // Both options carry `month=` too, same reasoning as the dashboard's own nav --
                // switching which budgets are shown must not silently reset which month they are
                // shown for. No "All" option (2026-08-30 plan): that would rebuild the exact long
                // page this item exists to shorten.
                options={[
                  { key: 'household', href: `/budgets?month=${month}`, label: 'Household', active: selectedPersonId === null },
                  ...personal.map((person) => ({
                    key: String(person.userId),
                    href: `/budgets?person=${person.userId}&month=${month}`,
                    label: person.name,
                    active: selectedPersonId === person.userId,
                  })),
                ]}
              />
            ) : null}
          </div>
        }
      />

      {income !== null ? <IncomeLine income={income} currentUserId={currentUserId} isAdmin={currentUserIsAdmin} /> : null}

      {/* Ruling T3/T6: household scope only, so this sits beside the month navigation at the
          top of the page rather than inside the Household card below -- the same reasoning R2
          already applies to that card is why this is gated on the same `household !== null`. */}
      {household !== null ? <SavingsTargetControl month={month} progress={savingsProgress} /> : null}

      <PageGuide>
        <p>
          A budget here is a limit on one category for one month, and the figure beside it is
          what has actually been spent against it out of your imported transactions. Nothing is
          typed in twice — you set the limit, the spending comes from the statements.
        </p>
        <p>
          A limit you set applies to the month shown at the top and to every month after it,
          until you set a different one. So a normal month needs no visits at all; you come back
          when something has changed. Use the arrows beside the month, or the month field itself,
          to look at another one, or <strong className="font-semibold text-ink">Copy previous month</strong> to
          start from what was in force last month.
        </p>
        <p>
          There are two scopes. The Household section is the shared budget everyone in the house
          is measured against together. Below it, each person gets their own section for limits
          that apply only to the transactions attributed to them — a personal limit sits on top
          of the household one rather than replacing it.
        </p>
        <p>
          The line under the heading shows the month&apos;s money in, spending and net for the scope you
          picked, the same figures as the dashboard, beside typical income: the average of the last
          three full calendar months, which for a person counts only income attributed to them.
        </p>
        <p>
          Once there are three full calendar months of history, a suggested figure appears
          beside each category behind <strong className="font-semibold text-ink">Edit limits</strong>. Once there is
          one full month, each card in the current month also shows where it is heading: what you have
          spent so far, plus bills and recurring charges still due this month, plus what you usually
          spend in the rest of the month. Both are read off your own past spending in that category;
          neither is an opinion about what the amount ought to be.
        </p>
        {household !== null ? (
          <p>
            The savings target above is a household decision, not a per-person one — a percent of
            income or a fixed amount, whichever this household finds easier to reason about. It
            measures income minus spending for the month; moving money into a savings account is
            not itself part of that number; see the dashboard&apos;s Saved this month tile for why.
          </p>
        ) : null}
      </PageGuide>

      {predictions !== null ? (
        <CheckInSentence months={predictions.checkInMonths} shown={predictions.checkInShown} line={predictions.recurringLine} />
      ) : null}

      <FormError message={banner.error} />
      {banner.message ? <Notice tone="success">{banner.message}</Notice> : null}

      {/* Ruling R2: a self viewer's `household`/`householdTotals` are null, together, from the
          server -- there is no household scope for them at all, so this section does not render
          rather than rendering an empty or zeroed one. */}
      {household !== null && householdTotals !== null ? (
        <section className="flex flex-col gap-4">
          <Card as="div">
            <CardHeader
              title={
                noHouseholdBudgets ? (
                  `No budgets set for ${monthLabel(month)}.`
                ) : (
                  <>
                    Household — spent {formatCents(householdTotals.budgetedSpentCents)} of {formatCents(householdTotals.budgetedLimitCents)} budgeted
                    {/* Decision 10: the figure is categorized spending only and is unchanged, so
                        when money is not categorized yet the words change instead of the number. */}
                    {householdUncategorized !== null && householdUncategorized.count > 0 ? (
                      <>
                        <span className="font-normal text-muted"> · {formatCents(householdTotals.totalSpentCents)} spent in categories</span>
                        <span className="font-normal text-warning"> · {formatCents(householdUncategorized.totalCents)} not categorized yet</span>
                      </>
                    ) : (
                      <span className="font-normal text-muted"> · {formatCents(householdTotals.totalSpentCents)} total spent</span>
                    )}
                  </>
                )
              }
              // Item 3: the three-zero header said nothing a person could act on. This sentence
              // names the one thing to actually do, and points at exactly where to do it.
              description={noHouseholdBudgets ? 'Set a limit on any category below to start tracking it.' : undefined}
              action={
                <HeaderActions
                  menuLabel="Actions for Household"
                  actions={sectionActions({
                    fields: { scope: 'household', month },
                    // Household budgets are editable by every member (spec section 6).
                    editable: true,
                    // Lane 3 item 1: Copy previous month also carries the savings target forward
                    // (copySavingsTargetForward, in copyPreviousMonthAction) -- household scope
                    // only, since ruling T3 gives the target no per-person copy of its own.
                    copyTitle: "Also brings forward last month's savings target, if one was set.",
                    copyAction,
                    applyAllAction,
                    // MUST-15.1: nothing to apply when there are no suggestions, whether history is
                    // short or every category with history failed the suggestion floor.
                    canApplyAll: householdPredict !== null && householdPredict.suggestionOf.size > 0,
                    hasGroups: householdGroupIds.length > 0,
                    groupState: householdGroupState,
                    editMode: householdEditMode,
                    onToggleEdit: () => setHouseholdEditMode((open) => !open),
                  })}
                />
              }
            />
            <CardBody className="pb-4 pt-0">
              <div className="max-w-xs">
                {/* No budgeted rows at all this month reads as "no budget", not a $0 budget —
                    only an explicit resolved limit on at least one row should drive this bar. */}
                {noHouseholdBudgets ? (
                  <span className="text-xs text-subtle">No budget</span>
                ) : (
                  <ProgressBar
                    pct={totalPct(householdTotals.budgetedLimitCents, householdTotals.budgetedSpentCents)}
                    label="Household budgeted total"
                  />
                )}
              </div>
              {predictions !== null && predictions.monthsUsed < MIN_HISTORY_MONTHS ? (
                <p className="text-sm text-muted">Suggestions appear once there are three full calendar months of history.</p>
              ) : null}
            </CardBody>
          </Card>
          {/* v1.21.0 item 1: the ONE thing the scope pill decides -- everything above (the
              summary Card, its totals, its own actions) rendered unconditionally either way. */}
          {householdGridVisible ? (
            <BudgetSectionBody
              rows={household}
              scope="household"
              userId={null}
              month={month}
              editMode={householdEditMode}
              editable // Household budgets are editable by every member (spec section 6).
              canToggleRollover={currentUserIsAdmin}
              rolloverOn={householdRolloverOn}
              predict={householdPredict}
              sinkingFunds={householdSinkingFunds}
              applyAction={applyAction}
              groupState={householdGroupState}
              uncategorized={householdUncategorized}
            />
          ) : null}
        </section>
      ) : null}

      {personal.map((person) => {
        const personPredict = personalPredict.get(person.userId) ?? null;
        const personNoAttribution =
          predictions?.personal.find((entry) => entry.userId === person.userId)?.predictions.noAttribution ?? false;
        const showHistorySentence = predictions !== null && predictions.monthsUsed < MIN_HISTORY_MONTHS;
        return (
          <PersonalCard
            key={person.userId}
            person={person}
            month={month}
            currentUserId={currentUserId}
            editable={canEditPersonal(person.userId)}
            copyAction={copyAction}
            applyAction={applyAction}
            applyAllAction={applyAllAction}
            personPredict={personPredict}
            showHistorySentence={showHistorySentence}
            personNoAttribution={personNoAttribution}
            gridVisible={personalGridVisible(person.userId)}
          />
        );
      })}

      <p className="text-xs text-subtle">
        Leaving a limit blank and saving clears the budget from {month} forward. Amounts you set apply to {month} and every later month until you
        change them again.
      </p>
    </div>
    </CardSheetHost>
    </RowFixHost>
    </BudgetsPageContext.Provider>
  );
}
