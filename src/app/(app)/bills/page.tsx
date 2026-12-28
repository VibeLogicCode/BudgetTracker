import { redirect } from 'next/navigation';
import { requireUser } from '@/lib/auth/session';
import { isSelfScoped } from '@/lib/auth/viewer';
import { todayIso } from '@/lib/dates';
import { PLACES } from '@/lib/places';
import { BillsHead, type BillsTab as TabName } from './bills-head';
import { BillsTab } from './bills-tab';
import { LoansTab } from './loans-tab';
import { WarrantiesTab } from './warranties-tab';

export const dynamic = 'force-dynamic';

type Params = Record<string, string | string[] | undefined>;

function one(params: Params, key: string): string {
  const value = params[key];
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? '';
}

/** An old link to /warranties arrives with its own `kind`. */
function tabOf(params: Params): TabName {
  const asked = one(params, 'tab') || { loan: 'loans', warranty: 'warranties' }[one(params, 'kind')];
  return asked === 'loans' || asked === 'warranties' ? asked : 'bills';
}

export default async function BillsPage({ searchParams }: { searchParams: Promise<Params> }) {
  const viewer = await requireUser();
  if (isSelfScoped(viewer)) redirect(PLACES.home.href);
  const params = await searchParams;
  const tab = tabOf(params);
  const today = todayIso();
  return (
    <div className="flex min-w-0 flex-col gap-7">
      <BillsHead tab={tab} />
      {tab === 'loans' ? (
        <LoansTab viewer={viewer} today={today} />
      ) : tab === 'warranties' ? (
        <WarrantiesTab viewer={viewer} today={today} q={one(params, 'q').slice(0, 100)} />
      ) : (
        <BillsTab viewer={viewer} today={today} />
      )}
    </div>
  );
}
