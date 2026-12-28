import { getDb } from '@/db/client';
import { budgetLines, budgetProgress, saveBudgetRow, type BudgetRow, type BudgetScope } from '@/lib/budgets';
import { suggestionsFor, type ScopeSuggestions } from '@/lib/predict/history';
import type { SuggestionResult } from '@/lib/predict/suggest';

/**
 * The figure to offer beside each row a person can type in, keyed by the category id saveBudgetRow
 * takes: a parent's id stands for its "Everything else" row. A row without a figure is offered only
 * what "Use all suggested" would fill in, so taking them one at a time never budgets the same
 * spending twice either.
 *
 * SERVER-ONLY, and apart from budgets.ts because predict/history.ts must not depend on budgets.
 */
export function rowSuggestions(scoped: ScopeSuggestions, rows: BudgetRow[]): Map<number, number> {
  const out = new Map(suggestionsToFill(scoped, rows).fill.map((row) => [row.categoryId, row.amountCents]));
  const compare = (categoryId: number, result: SuggestionResult | undefined) => {
    if (result !== undefined && 'suggestion' in result) out.set(categoryId, result.suggestion.suggestedCents);
  };
  for (const row of rows) {
    const { categoryId, children } = row;
    for (const child of children) if (child.limitCents !== null) compare(child.categoryId, scoped.byCategory.get(child.categoryId));
    if (children.length > 0 && row.everythingElse !== null) compare(categoryId, scoped.everythingElse(categoryId, budgetedChildIds(row)));
    if (children.length === 0 && row.limitCents !== null) compare(categoryId, scoped.byCategory.get(categoryId));
  }
  return out;
}

function budgetedChildIds(row: BudgetRow): Set<number> {
  return new Set(row.children.filter((child) => child.limitCents !== null).map((child) => child.categoryId));
}

export interface SuggestedRow {
  /** What saveBudgetRow takes: a parent's id stands for its "Everything else" row. */
  categoryId: number;
  amountCents: number;
}

/**
 * What "Use all suggested" would do: every row with a suggestion and no figure yet, and how many
 * have both. A family already budgeted through its "Everything else" row is left as it is: that
 * figure covers its unbudgeted children, so suggestions for them would add the same spending again.
 */
export function suggestionsToFill(scoped: ScopeSuggestions, rows: BudgetRow[]): { fill: SuggestedRow[]; skipped: number } {
  const fill: SuggestedRow[] = [];
  let skipped = 0;
  const offer = (categoryId: number, result: SuggestionResult | undefined, taken: boolean): boolean => {
    if (result === undefined || !('suggestion' in result)) return false;
    if (taken) {
      skipped += 1;
      return false;
    }
    fill.push({ categoryId, amountCents: result.suggestion.suggestedCents });
    return true;
  };
  for (const row of rows) {
    if (row.children.length === 0) {
      offer(row.categoryId, scoped.byCategory.get(row.categoryId), row.limitCents !== null);
      continue;
    }
    const covered = row.everythingElse !== null;
    const ownRows = budgetedChildIds(row);
    for (const child of row.children) {
      const taken = covered || child.limitCents !== null;
      if (offer(child.categoryId, scoped.byCategory.get(child.categoryId), taken)) ownRows.add(child.categoryId);
    }
    offer(row.categoryId, scoped.everythingElse(row.categoryId, ownRows), covered);
  }
  return { fill, skipped };
}

/** Fills in every row that has no figure yet, and never overwrites one somebody typed. */
export function applyAllSuggestions(input: { scope: BudgetScope; userId: number | null; month: string }): {
  filled: SuggestedRow[];
  skipped: number;
} {
  const { scope, userId, month } = input;
  const { fill, skipped } = suggestionsToFill(suggestionsFor({ targetMonth: month, scope, userId }), budgetProgress(month, scope, userId));
  getDb().transaction(() => {
    for (const row of fill) saveBudgetRow({ scope, userId, month, ...row });
  });
  return { filled: fill, skipped };
}

/** Clears the rows applyAllSuggestions filled in that still hold its figure. Returns how many. */
export function undoSuggestions(input: { scope: BudgetScope; userId: number | null; month: string; rows: SuggestedRow[] }): number {
  const { scope, userId, month } = input;
  const now = new Map(budgetLines(budgetProgress(month, scope, userId)).map((line) => [line.categoryId, line.baseLimitCents]));
  const untouched = input.rows.filter((row) => now.get(row.categoryId) === row.amountCents);
  getDb().transaction(() => {
    for (const { categoryId } of untouched) saveBudgetRow({ scope, userId, month, categoryId, amountCents: null });
  });
  return untouched.length;
}
