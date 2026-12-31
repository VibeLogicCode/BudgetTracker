import { notFound, redirect } from 'next/navigation';
import { listAccounts } from '@/lib/accounts';
import { requireUser } from '@/lib/auth/session';
import { listAttributablePeople } from '@/lib/auth/users';
import { isSelfScoped } from '@/lib/auth/viewer';
import { billsOverview } from '@/lib/bills-list';
import { listCategories } from '@/lib/categories';
import { categorySelectOptions } from '@/lib/category-order';
import { todayIso } from '@/lib/dates';
import { itemPlace } from '@/lib/item-links';
import { itemLedger, listLoanAnchors, listLoanRules, listRateHistory, loanDetail, uncountedPayments } from '@/lib/loans';
import { PLACES } from '@/lib/places';
import { displayNameOf, getTransaction } from '@/lib/transactions';
import { warrantyStatus } from '@/lib/warranty/expiry';
import { INSTALLMENT_DUE_SOON_DAYS, listInstallments } from '@/lib/warranty/installments';
import { getWarrantyItem, listWarrantyReceipts } from '@/lib/warranty/items';
import { payFrom } from '../pay-from';
import { BillPage } from './bill-page';
import { LoanPage } from './loan-page';
import type { SourceTxn } from './source-transaction';
import { WarrantyPage } from './warranty-page';

export const dynamic = 'force-dynamic';

export default async function ItemPage({ params }: { params: Promise<{ id: string }> }) {
  const viewer = await requireUser();
  if (isSelfScoped(viewer)) redirect(PLACES.home.href);
  const { id } = await params;
  // An item this person may not see reads as one that is not there.
  const item = /^\d+$/.test(id) ? getWarrantyItem(Number(id), viewer) : null;
  if (item === null) notFound();

  const today = todayIso();
  const txn = item.transactionId === null ? null : getTransaction(item.transactionId, viewer);
  const source: SourceTxn = item.transactionId === null ? null : txn === null ? 'gone' : { date: txn.date, store: displayNameOf(txn) };
  const shared = {
    item,
    documents: listWarrantyReceipts(item.id),
    people: listAttributablePeople().map((person) => ({ id: person.id, name: person.name })),
    from: payFrom(viewer, item.ownerUserId),
    source,
    today,
  };
  const linked = itemLedger(item.id, viewer).rows;
  const accounts = listAccounts({}, viewer).map((account) => ({ id: account.id, name: account.name }));

  if (item.kind === 'loan') {
    return (
      <LoanPage
        {...shared}
        detail={loanDetail(item.id, today, viewer)}
        payments={linked}
        balances={listLoanAnchors(item.id).filter((balance) => balance.retractedAt === null)}
        rates={listRateHistory(item.id)}
        rules={listLoanRules(item.id)}
        uncounted={uncountedPayments(item.id, today)}
        accounts={accounts}
      />
    );
  }

  const installments = listInstallments(item.id, today, INSTALLMENT_DUE_SOON_DAYS);
  if (itemPlace(item.kind) === 'warranties') {
    return <WarrantyPage {...shared} status={warrantyStatus(item, today)} installments={installments} payments={linked} />;
  }

  const bills = billsOverview({ today, viewer });
  const row = [...bills.upcoming.flatMap((month) => month.rows), ...bills.everyMonth].find((bill) => bill.itemId === item.id);
  // A bill is an expense. An archived category is listed only for the bill that still holds it.
  const categories = listCategories({ includeArchived: true }).filter((category) => !category.isIncome);
  return (
    <BillPage
      {...shared}
      installments={installments}
      payments={linked}
      rules={listLoanRules(item.id)}
      categories={[
        { value: '', label: 'None' },
        ...categorySelectOptions(categories, { kind: 'assign', current: item.budgetCategoryId }),
      ]}
      accounts={accounts}
      next={row === undefined || row.nextDate === null ? null : { date: row.nextDate, priceFromCents: row.priceFromCents }}
    />
  );
}
