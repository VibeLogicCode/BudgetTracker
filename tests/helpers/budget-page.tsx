import { render } from '@testing-library/react';
import type { SessionUser } from '@/lib/auth/session';
import { saveBudgetRow, type BudgetScope } from '@/lib/budgets';
import { addMonths } from '@/lib/dates';
import { SaidHere } from '@/app/(app)/bills/said';
import BudgetPage from '@/app/(app)/budgets/page';
import { household } from './ledger';

export const MONTH = '2026-03';
/** Noon on March 18 in the household's time zone. */
export const NOW = new Date('2026-03-18T16:00:00.000Z');

type Person = 'alex' | 'sam' | 'riley';

/** The ledger fixture with short ways to spend, to budget, and to open the Budget page. */
export function budgetHousehold(signIn: (user: SessionUser) => void) {
  const h = household();
  const as = (name: Person) => signIn({ ...h[name], name: name[0]!.toUpperCase() + name.slice(1), username: name });
  as('alex');
  const spend = (category: string | null, cents: number, over: { date?: string; person?: Person; merchant?: string } = {}) =>
    h.add(over.merchant ?? 'MAPLE GROCER', -cents, {
      categoryId: category === null ? null : h.category(category),
      source: category === null ? 'none' : 'manual',
      date: over.date ?? `${MONTH}-09`,
      person: h[over.person ?? 'sam'].id,
    });
  /** The same spending in each of the six months before this one: enough for a suggestion. */
  const steady = (category: string, cents: number, person?: Person) => {
    for (const back of [6, 5, 4, 3, 2, 1]) spend(category, cents, { date: `${addMonths(MONTH, -back)}-10`, person });
  };
  const budget = (category: string, amountCents: number | null, over: { month?: string; person?: Person } = {}) => {
    const scope: BudgetScope = over.person === undefined ? 'household' : 'personal';
    saveBudgetRow({
      scope,
      userId: over.person === undefined ? null : h[over.person].id,
      categoryId: h.category(category),
      month: over.month ?? MONTH,
      amountCents,
    });
  };
  const page = async (params: Record<string, string> = {}) => <SaidHere>{await BudgetPage({ searchParams: Promise.resolve(params) })}</SaidHere>;
  const open = async (params: Record<string, string> = {}) => {
    const view = render(await page(params));
    /** What a refresh after a save brings. */
    return { ...view, again: async () => view.rerender(await page(params)) };
  };
  return { ...h, as, spend, steady, budget, open };
}

export const textOf = (element: Element | null | undefined) => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
