import type { SinkingFund } from '@/lib/bills';
import { everythingElseName, type BudgetRow, type BudgetScope } from '@/lib/budgets';
import { dayLabel } from '@/lib/dates';

/** Whose budget is on the page, and for which month: what every form here sends along. */
export interface BudgetOf {
  scope: BudgetScope;
  userId: number | null;
  month: string;
}

/** One row a person can put a figure in. Client files import these types only. */
export interface Line {
  /** What saveBudgetRow takes: a parent's id stands for its "Everything else" row. */
  categoryId: number;
  name: string;
  /** The categories whose transactions this row adds up. */
  listIds: number[];
  spentCents: number;
  /** The budget with what rolled over; null for none. */
  limitCents: number | null;
  /** The budget as typed. */
  baseCents: number | null;
  carryCents: number;
  suggestedCents: number | null;
  rollsOver: boolean;
  /** The next bill this row's unspent money is put by for. */
  savingFor: { name: string; by: string; targetCents: number } | null;
  /** Archived: its past still counts, and nothing about it can be set. */
  archived: boolean;
  /** No budget and nothing spent, so it is there only to be given a budget. */
  idle: boolean;
}

export interface Group {
  categoryId: number;
  name: string;
  spentCents: number;
  limitCents: number | null;
  /** The rows under it; empty when the group is a single category. */
  lines: Line[];
  /** The group itself, when it has no categories under it. */
  own: Line | null;
  idle: boolean;
}

/** The household's figures for one budget, in the shape the page draws. */
export function groupsFrom(
  rows: BudgetRow[],
  facts: {
    today: string;
    suggested: ReadonlyMap<number, number>;
    rollsOver: (categoryId: number) => boolean;
    savingFor: ReadonlyMap<number, SinkingFund>;
  },
): Group[] {
  const line = (row: BudgetRow, over: Partial<Line> = {}): Line => {
    const fund = facts.savingFor.get(row.categoryId);
    return {
      categoryId: row.categoryId,
      name: row.categoryName,
      listIds: [row.categoryId],
      spentCents: row.spentCents,
      limitCents: row.limitCents,
      baseCents: row.baseLimitCents,
      carryCents: row.carryCents,
      suggestedCents: row.isArchived ? null : (facts.suggested.get(row.categoryId) ?? null),
      rollsOver: facts.rollsOver(row.categoryId),
      savingFor: fund ? { name: fund.itemName, by: dayLabel(fund.dueDate, facts.today), targetCents: fund.targetCents } : null,
      archived: row.isArchived,
      idle: row.limitCents === null && row.spentCents === 0,
      ...over,
    };
  };

  return rows.map((row): Group => {
    const { categoryId, categoryName: name, spentCents, limitCents } = row;
    if (row.children.length === 0) {
      const own = line(row);
      return { categoryId, name, spentCents, limitCents, lines: [], own, idle: own.idle };
    }

    const rest = row.everythingElse;
    // With a budget it covers every category that has none of its own; without one it is only what
    // was filed under the group itself, because those categories show their own spending.
    const everythingElse =
      rest === null
        ? line(row, {
            name: everythingElseName(name),
            spentCents: row.directSpentCents,
            limitCents: null,
            baseCents: null,
            carryCents: 0,
            idle: row.directSpentCents === 0,
          })
        : line(rest, { listIds: [categoryId, ...row.children.filter((child) => child.limitCents === null).map((child) => child.categoryId)] });
    const lines = [...row.children.map((child) => line(child)), everythingElse];
    return { categoryId, name, spentCents, limitCents, lines, own: null, idle: lines.every((one) => one.idle) };
  });
}

/** Spending in categories nobody has given a budget. The head line leaves it out, so it is named apart. */
export function unbudgetedCents(totals: { totalSpentCents: number; budgetedSpentCents: number }): number {
  return Math.max(0, totals.totalSpentCents - totals.budgetedSpentCents);
}
