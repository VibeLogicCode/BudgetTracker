import type { ReactNode } from 'react';
import { Tabs } from '@/components/ui/Tabs';
import { PLACES } from '@/lib/places';

const TABS = [
  { href: PLACES.budget.href, label: 'Spending' },
  { href: PLACES.goals.href, label: PLACES.goals.label },
];

export function BudgetHead({ tab, actions, aside }: { tab: 'spending' | 'goals'; actions?: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="mr-auto text-2xl font-semibold tracking-tight text-ink sm:text-display">{PLACES.budget.label}</h1>
        {actions}
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <div className="mr-auto">
          <Tabs label={PLACES.budget.label} items={TABS} current={tab === 'goals' ? PLACES.goals.href : PLACES.budget.href} />
        </div>
        {aside}
      </div>
    </div>
  );
}
