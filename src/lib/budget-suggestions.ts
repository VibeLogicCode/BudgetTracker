import { getDb } from '@/db/client';
import { budgetProgress, saveBudgetRow, type BudgetRow, type BudgetScope } from '@/lib/budgets';
import { suggestionsFor, type ScopeSuggestions } from '@/lib/predict/history';
import type { SuggestionResult } from '@/lib/predict/suggest';

/**
 * Suggested figures for the rows a person can type in, keyed by the category id saveBudgetRow
 * takes. A parent's id stands for its "Everything else" row, whose suggestion covers what that row
 * measures: children with a budget of their own are left out, so accepting it never budgets the
 * same spending twice.
 *
 * SERVER-ONLY, and apart from budgets.ts because predict/history.ts must not depend on budgets.
 */
export function rowSuggestions(scoped: ScopeSuggestions, rows: BudgetRow[]): Map<number, SuggestionResult> {
  const out = new Map<number, SuggestionResult>();
  const put = (categoryId: number, result: SuggestionResult | undefined) => {
    if (result !== undefined) out.set(categoryId, result);
  };
  for (const row of rows) {
    if (row.children.length === 0) {
      put(row.categoryId, scoped.byCategory.get(row.categoryId));
      continue;
    }
    put(row.categoryId, scoped.everythingElse(row.categoryId, budgetedChildIds(row)));
    for (const child of row.children) put(child.categoryId, scoped.byCategory.get(child.categoryId));
  }
  return out;
}

function budgetedChildIds(row: BudgetRow): Set<number> {
  return new Set(row.children.filter((child) => child.limitCents !== null).map((child) => child.categoryId));
}

/**
 * Fills in every row that has no figure yet, and never overwrites one somebody typed. A family
 * already budgeted through its "Everything else" row is left as it is: that figure covers its
 * unbudgeted children, so suggestions for them would add the same spending again.
 */
export function applyAllSuggestions(input: { scope: BudgetScope; userId: number | null; month: string }): {
  set: number;
  skipped: number;
} {
  const { scope, userId, month } = input;
  const scoped = suggestionsFor({ targetMonth: month, scope, userId });
  const rows = budgetProgress(month, scope, userId);
  let set = 0;
  let skipped = 0;
  const apply = (categoryId: number, result: SuggestionResult | undefined, taken: boolean): boolean => {
    if (result === undefined || !('suggestion' in result)) return false;
    if (taken) {
      skipped += 1;
      return false;
    }
    saveBudgetRow({ scope, userId, categoryId, month, amountCents: result.suggestion.suggestedCents });
    set += 1;
    return true;
  };
  getDb().transaction(() => {
    for (const row of rows) {
      if (row.children.length === 0) {
        apply(row.categoryId, scoped.byCategory.get(row.categoryId), row.limitCents !== null);
        continue;
      }
      const covered = row.everythingElse !== null;
      const ownRows = budgetedChildIds(row);
      for (const child of row.children) {
        const taken = covered || child.limitCents !== null;
        if (apply(child.categoryId, scoped.byCategory.get(child.categoryId), taken)) ownRows.add(child.categoryId);
      }
      apply(row.categoryId, scoped.everythingElse(row.categoryId, ownRows), covered);
    }
  });
  return { set, skipped };
}
