import { ActionMenu } from '@/components/ui/ActionMenu';
import { Tabs } from '@/components/ui/Tabs';
import { PLACES } from '@/lib/places';

export type BillsTab = 'bills' | 'loans' | 'warranties';

const TABS = [
  { href: PLACES.bills.href, label: 'Bills' },
  { href: PLACES.loans.href, label: PLACES.loans.label },
  { href: PLACES.warranties.href, label: PLACES.warranties.label },
];

export function BillsHead({ tab }: { tab: BillsTab }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="mr-auto text-2xl font-semibold tracking-tight text-ink sm:text-display">{PLACES.bills.label}</h1>
        <ActionMenu
          label="Add"
          primary
          items={[
            { label: 'Bill or subscription', href: '/bills/new?kind=bill' },
            { label: 'Loan', href: '/bills/new?kind=loan' },
            { label: 'Warranty', href: '/bills/new?kind=warranty' },
          ]}
        />
      </div>
      <Tabs label={PLACES.bills.label} items={TABS} current={PLACES[tab].href} />
    </div>
  );
}
