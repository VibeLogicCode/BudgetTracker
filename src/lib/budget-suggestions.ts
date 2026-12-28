import { getDb } from '@/db/client';
import { budgetLines, budgetProgress, flattenBudgetRows, saveBudgetRow, type BudgetRow, type BudgetScope } from '@/lib/budgets';
import { suggestionsFor, type ScopeSuggestions } from '@/lib/predict/history';
import type { SuggestionResult } from '@/lib/predict/suggest';

/**
 * The figure to offer beside each row a person can type in, keyed by the category id saveBudgetRow
 * takes: a parent's id stands for its "Everything else" row. Taking all of them, or any of them one
 * at a time, never budgets the same spending twice (see `blanks`).
 *
 * SERVER-ONLY, and apart from budgets.ts because predict/history.ts must not depend on budgets.
 */
export function rowSuggestions(scoped: ScopeSuggestions, rows: BudgetRow[]): Map<number, number> {
  const out = blanks(scoped, rows);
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

/**
 * What to offer the rows that have no figure yet. A family already budgeted through its "Everything
 * else" row gets none here: that figure covers its unbudgeted children, so suggestions for them
 * would add the same spending again. An "Everything else" row with nothing in it is not on the page,
 * so it is offered nothing either.
 */
function blanks(scoped: ScopeSuggestions, rows: BudgetRow[]): Map<number, number> {
  const out = new Map<number, number>();
  const offer = (categoryId: number, result: SuggestionResult | undefined): boolean => {
    if (result === undefined || !('suggestion' in result)) return false;
    out.set(categoryId, result.suggestion.suggestedCents);
    return true;
  };
  for (const row of rows) {
    if (row.children.length === 0) {
      if (row.limitCents === null) offer(row.categoryId, scoped.byCategory.get(row.categoryId));
      continue;
    }
    if (row.everythingElse !== null) continue;
    const ownRows = budgetedChildIds(row);
    for (const child of row.children) {
      if (child.limitCents === null && offer(child.categoryId, scoped.byCategory.get(child.categoryId))) ownRows.add(child.categoryId);
    }
    if (row.directSpentCents !== 0) offer(row.categoryId, scoped.everythingElse(row.categoryId, ownRows));
  }
  return out;
}

/** A row "Use all suggested" changed: its new figure, and the one it held before (null for none). */
export interface UsedRow {
  /** What saveBudgetRow takes: a parent's id stands for its "Everything else" row. */
  categoryId: number;
  amountCents: number;
  wasCents: number | null;
}

/** The budget of each row as typed, by the id saveBudgetRow takes. A row with none is not in it. */
function typedFigures(rows: BudgetRow[]): Map<number, number | null> {
  return new Map(budgetLines(rows).map((line) => [line.categoryId, line.baseLimitCents]));
}

/** Uses every suggestion on the page, in place of a typed figure too. Returns what it changed. */
export function applyAllSuggestions(input: { scope: BudgetScope; userId: number | null; month: string }): UsedRow[] {
  const { scope, userId, month } = input;
  const rows = budgetProgress(month, scope, userId);
  const typed = typedFigures(rows);
  // An archived category takes no figure, so the page offers it none.
  const archived = new Set(flattenBudgetRows(rows).filter((row) => row.isArchived).map((row) => row.categoryId));
  const used = [...rowSuggestions(suggestionsFor({ targetMonth: month, scope, userId }), rows)]
    .map(([categoryId, amountCents]): UsedRow => ({ categoryId, amountCents, wasCents: typed.get(categoryId) ?? null }))
    .filter((row) => !archived.has(row.categoryId) && row.amountCents !== row.wasCents);
  getDb().transaction(() => {
    for (const { categoryId, amountCents } of used) saveBudgetRow({ scope, userId, month, categoryId, amountCents });
  });
  return used;
}

/** Puts back what those rows held before. One that somebody changed since keeps its figure. Returns how many. */
export function undoSuggestions(input: { scope: BudgetScope; userId: number | null; month: string; rows: UsedRow[] }): number {
  const { scope, userId, month } = input;
  const typed = typedFigures(budgetProgress(month, scope, userId));
  const untouched = input.rows.filter((row) => typed.get(row.categoryId) === row.amountCents);
  getDb().transaction(() => {
    for (const { categoryId, wasCents } of untouched) saveBudgetRow({ scope, userId, month, categoryId, amountCents: wasCents });
  });
  return untouched.length;
}
