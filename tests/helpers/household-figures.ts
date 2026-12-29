import type { Viewer } from '@/lib/auth/viewer';
import { billsFor } from '@/lib/bills-list';
import { budgetIncomeLine } from '@/lib/budget-income';
import { budgetProgress, budgetTotals, categorySpend, categorySpendWithRollupSeries, categoryTransactions, uncategorizedSpend } from '@/lib/budgets';
import { REVIEW_WHERE } from '@/lib/categorize/engine';
import { getDb } from '@/db/client';
import { transactions } from '@/db/schema';
import { householdInsights } from '@/lib/insights';
import { leftToSpend } from '@/lib/left-to-spend';
import { debtOverTime, itemLedger, listLoanRows, listLoanSummaries, loanDetail } from '@/lib/loans';
import { monthCheckIn } from '@/lib/month-checkin';
import { netWorthOverTime } from '@/lib/networth';
import { restOfMonthSpend, suggestionsFor } from '@/lib/predict/history';
import { recurringCharges, recurringLoad } from '@/lib/recurring';
import {
  cashflowForRange,
  cashflowTrend,
  categoryBreakdown,
  categoryMonthOverMonth,
  categoryYearOverYear,
  largestPurchases,
  personSpendSplit,
  topMerchants,
  transactionsCsv,
} from '@/lib/reports';
import { savingsProgress } from '@/lib/savings-target';
import { taxDetailRows, taxYearReport } from '@/lib/tax';
import { listTransactions, type TransactionFilter } from '@/lib/transactions';
import { yearEndDetailCsv } from '@/lib/year-end';

/**
 * Every figure a household can read, in one object, for a test that says a change moved none of
 * them: loans, budget, reports, tax, Home, the lists. `month` is the running one and `today` is in it.
 */
export function householdFigures(input: { today: string; viewer: Viewer; person: number | null }): Record<string, unknown> {
  const { today, viewer, person } = input;
  const month = today.slice(0, 7);
  const year = Number(today.slice(0, 4));
  const range = { from: `${year - 1}-01-01`, to: today };
  const scope = person === null ? ('household' as const) : ('personal' as const);
  const bills = billsFor({ today, ownerUserId: person, viewer });
  const budget = budgetProgress(month, scope, person);
  const spent = budgetTotals(budget);
  const rest = restOfMonthSpend({ targetMonth: month, dayOfMonth: Number(today.slice(8, 10)), scope, userId: person });
  const suggested = suggestionsFor({ targetMonth: month, scope, userId: person });
  const list = (filter: TransactionFilter) => {
    const { rows, total, spentCents, receivedCents } = listTransactions({ ...filter, attributedUserId: person ?? undefined, pageSize: 200 }, viewer);
    return { total, spentCents, receivedCents, rows: rows.map((row) => [row.id, row.amountCents, row.partial, row.categoryId]) };
  };
  const categoryIds = [...categorySpend(month, { scope, attributedUserId: person }).keys()].sort((a, b) => a - b);
  const loans = listLoanRows(today, viewer);
  const checkIn = monthCheckIn({ month, today, scope, userId: person, rows: budget, viewer, spentTotalCents: spent.totalSpentCents });

  return plain({
    loans: listLoanSummaries(today, viewer),
    loanDetails: loans.map((loan) => loanDetail(loan.itemId, today, viewer)),
    loanPayments: loans.map((loan) => itemLedger(loan.itemId, viewer)),
    debt: person === null ? debtOverTime(18, { endMonth: month, today }) : null,
    netWorth: netWorthOverTime(18, { endMonth: month, today, viewer }),
    budget,
    budgetTotals: spent,
    categorySpend: categorySpend(month, { scope, attributedUserId: person }),
    categorySeries: categoryIds.map((id) => [id, categorySpendWithRollupSeries(scope, person, id, [month])]),
    categoryRows: categoryIds.map((id) => [id, categoryTransactions(month, id, { scope, attributedUserId: person }, viewer).map((row) => [row.id, row.amountCents])]),
    uncategorized: uncategorizedSpend(month, { scope, attributedUserId: person }, viewer),
    incomeLine: budgetIncomeLine({ month, currentMonth: month, attributedUserId: person, budgetedLimitCents: spent.budgetedLimitCents }, viewer),
    savings: savingsProgress(month, viewer),
    leftToSpend: leftToSpend({ month, today, ownerUserId: person, viewer }),
    checkIn,
    restOfMonth: rest,
    suggestions: suggested.byCategory,
    trend: cashflowTrend(15, { endMonth: month, attributedUserId: person }, viewer),
    range: cashflowForRange(range, { attributedUserId: person }, viewer),
    breakdown: categoryBreakdown({ ...range, attributedUserId: person }, viewer),
    breakdownWithIncome: categoryBreakdown({ ...range, attributedUserId: person, includeIncome: true, rollup: false }, viewer),
    monthOverMonth: categoryMonthOverMonth({ fromMonth: `${year}-01`, toMonth: month, attributedUserId: person }, viewer),
    yearOverYear: categoryYearOverYear({ month, attributedUserId: person }, viewer),
    people: personSpendSplit(range, viewer),
    stores: topMerchants({ ...range, limit: 50, attributedUserId: person }, viewer),
    largest: largestPurchases({ ...range, limit: 50 }, viewer).map((row) => [row.id, row.spentCents]),
    tax: [year - 1, year].map((one) => [taxYearReport(one, viewer), taxDetailRows(one, viewer).map((row) => [row.txnId, row.amountCents])]),
    yearEnd: yearEndDetailCsv(year - 1, viewer),
    export: transactionsCsv({ from: range.from, to: range.to, attributedUserId: person ?? undefined }, viewer),
    insights: householdInsights({ today, viewer, limit: null }),
    recurring: recurringCharges({ today, ownerUserId: person, viewer, accountId: null }),
    recurringLoad: recurringLoad({ today, ownerUserId: person, viewer }),
    bills: { ...bills, paysBill: null, paysTypedBill: null, paidByTransfer: [...bills.paidByTransfer] },
    review: getDb().select({ id: transactions.id }).from(transactions).where(REVIEW_WHERE).all(),
    all: list({}),
    counted: list({ spendRowsOnly: true }),
    spending: list({ spendingOnly: true }),
    noCategory: list({ uncategorizedOnly: true, spendingOnly: true }),
  });
}

/** Maps as lists of pairs, so a figure inside one is compared too. */
function plain(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value, (_key, one: unknown) => (one instanceof Map ? [...one] : one instanceof Set ? [...one] : one))) as Record<string, unknown>;
}
