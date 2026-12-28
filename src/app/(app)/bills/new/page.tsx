import Link from 'next/link';
import { redirect } from 'next/navigation';
import { requireUser } from '@/lib/auth/session';
import { listAttributablePeople } from '@/lib/auth/users';
import { isSelfScoped, type Viewer } from '@/lib/auth/viewer';
import { listCategories } from '@/lib/categories';
import { todayIso } from '@/lib/dates';
import { PLACES } from '@/lib/places';
import { displayNameOf, getTransaction } from '@/lib/transactions';
import { BillForm } from './bill-form';
import type { Prefill } from './form-parts';
import { LoanForm } from './loan-form';
import { WarrantyForm } from './warranty-form';

export const dynamic = 'force-dynamic';

const KINDS = { bill: 'a bill', loan: 'a loan', warranty: 'a warranty' } as const;
type Kind = keyof typeof KINDS;

const isKind = (value: string | undefined): value is Kind => value !== undefined && Object.hasOwn(KINDS, value);

/**
 * Only the id comes from the address; what it fills in is read here. A row this person may not see
 * reads as none, and the form opens empty.
 */
function prefillFrom(raw: string | undefined, viewer: Viewer): Prefill | null {
  const txn = raw !== undefined && /^\d+$/.test(raw) ? getTransaction(Number(raw), viewer) : null;
  if (txn === null) return null;
  return {
    transactionId: txn.id,
    date: txn.date,
    amountCents: Math.abs(txn.amountCents),
    store: displayNameOf(txn).replace(/\s+/g, ' ').trim().slice(0, 60),
  };
}

export default async function AddPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const viewer = await requireUser();
  if (isSelfScoped(viewer)) redirect(PLACES.home.href);
  const params = await searchParams;
  const one = (key: string) => (Array.isArray(params[key]) ? params[key][0] : params[key]);
  const asked = one('kind');
  const kind: Kind = isKind(asked) ? asked : 'bill';
  const prefill = prefillFrom(one('transactionId'), viewer);
  const shared = {
    people: listAttributablePeople().map((person) => ({ id: person.id, name: person.name })),
    currentUserId: viewer.id,
    today: todayIso(),
    prefill,
  };

  return (
    <div className="flex min-w-0 flex-col gap-7">
      {kind === 'loan' ? (
        <LoanForm {...shared} />
      ) : kind === 'warranty' ? (
        <WarrantyForm {...shared} />
      ) : (
        <BillForm {...shared} categories={listCategories().filter((category) => !category.isIncome)} />
      )}
      {/* An old link from a transaction always asks for a warranty, whatever was bought. */}
      {prefill === null ? null : (
        <p className="text-md text-muted">
          Something else? Add it as{' '}
          {(Object.keys(KINDS) as Kind[])
            .filter((other) => other !== kind)
            .map((other, index) => (
              <span key={other}>
                {index === 0 ? '' : ' or '}
                <Link href={`/bills/new?kind=${other}&transactionId=${prefill.transactionId}`} className="font-medium text-accent-text hover:underline">
                  {KINDS[other]}
                </Link>
              </span>
            ))}
          .
        </p>
      )}
    </div>
  );
}
