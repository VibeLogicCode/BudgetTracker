'use client';

import { AutoSaveSelect, type AutoSaveSelectOption } from '@/components/ui/AutoSave';
import { dayLabel } from '@/lib/dates';
import { ownTypeName } from '@/lib/item-links';
import type { ItemLedgerRow, LoanRule } from '@/lib/loans';
import { formatCents } from '@/lib/money';
import { installmentsAllowedForKind, matchingAllowedForKind } from '@/lib/warranty/constants';
import type { InstallmentRow } from '@/lib/warranty/installments';
import type { WarrantyItemRow, WarrantyReceiptRow } from '@/lib/warranty/items';
import { setBillCategoryAction } from '../actions';
import { DialogButton } from '@/components/ui/DialogButton';
import type { PayFrom } from '../mark-paid';
import { factWords } from '../words';
import { Documents } from './documents';
import { AddDueDateDialog, DueDates } from './due-dates';
import type { Person } from './edit-item';
import { ItemHead } from './item-head';
import { Matching, type AccountOption } from './matching';
import { Payments } from './payments';
import { Fact, Facts, Fold, Folds, Section } from './section';
import { SourceTransaction, type SourceTxn } from './source-transaction';

export interface BillPageProps {
  item: WarrantyItemRow;
  installments: readonly InstallmentRow[];
  payments: readonly ItemLedgerRow[];
  rules: readonly LoanRule[];
  documents: readonly WarrantyReceiptRow[];
  categories: AutoSaveSelectOption[];
  people: Person[];
  accounts: readonly AccountOption[];
  from: PayFrom;
  source: SourceTxn;
  /** From the bills list, for one that repeats. */
  next: { date: string; priceFromCents: number | null } | null;
  today: string;
}

export function BillPage({
  item,
  installments,
  payments,
  rules,
  documents,
  categories,
  people,
  accounts,
  from,
  source,
  next,
  today,
}: BillPageProps) {
  const hasDates = installmentsAllowedForKind(item.kind);
  const unpaid = installments.filter((row) => row.paidAt === null);
  const words = factWords(item.kind);
  return (
    <div className="flex min-w-0 flex-col gap-9">
      <ItemHead item={item} people={people} today={today} documents={documents.length} />

      <Answer item={item} unpaid={hasDates ? unpaid : []} hasDates={hasDates} next={next} today={today} />

      {hasDates || installments.length > 0 ? (
        <Section
          title="Due dates"
          action={
            hasDates ? (
              <DialogButton size="sm" dialog={(close) => <AddDueDateDialog itemId={item.id} onClose={close} />}>
                Add a due date
              </DialogButton>
            ) : undefined
          }
        >
          <DueDates itemId={item.id} name={item.name} rows={installments} mayPay={hasDates} from={from} today={today} />
        </Section>
      ) : null}

      <Section title="About this bill">
        <Facts>
          <Fact label={words.payee}>{item.vendor}</Fact>
          <Fact label={words.started}>{dayLabel(item.purchaseDate, today)}</Fact>
          <Fact label={words.ends}>{item.isLifetime ? words.noEnd : item.expiryDate === null ? null : dayLabel(item.expiryDate, today)}</Fact>
          <Fact label="Price">{item.priceCents === null ? null : formatCents(item.priceCents)}</Fact>
          <Fact label="Person">{item.ownerName}</Fact>
          <Fact label="Filed as">{ownTypeName(item.typeName, item.kind)}</Fact>
          {hasDates ? (
            <Fact label="Category">
              <AutoSaveSelect
                name="categoryId"
                defaultValue={item.budgetCategoryId === null ? '' : String(item.budgetCategoryId)}
                options={categories}
                fields={{ itemId: String(item.id) }}
                action={(formData) => setBillCategoryAction({}, formData)}
                ariaLabel="Category"
              />
            </Fact>
          ) : null}
          <SourceTransaction source={source} today={today} />
          <Fact label="Notes">{item.notes}</Fact>
        </Facts>
      </Section>

      {payments.length > 0 || matchingAllowedForKind(item.kind) ? (
        <Section title="Payments">
          <Payments itemId={item.id} rows={payments} today={today} empty="No payments linked yet." />
          {matchingAllowedForKind(item.kind) ? <Matching itemId={item.id} kind={item.kind} rules={rules} accounts={accounts} /> : null}
        </Section>
      ) : null}

      <Folds>
        <Fold title={`Documents (${documents.length})`} id="documents">
          <Documents itemId={item.id} documents={documents} empty="Nothing added yet." />
        </Fold>
      </Folds>
    </div>
  );
}

/** The one thing the page is opened for: what it costs, or what is due next. */
function Answer({
  item,
  unpaid,
  hasDates,
  next,
  today,
}: {
  item: WarrantyItemRow;
  unpaid: readonly InstallmentRow[];
  hasDates: boolean;
  next: BillPageProps['next'];
  today: string;
}) {
  const [first] = unpaid;
  if (first !== undefined) {
    const total = unpaid.reduce((sum, row) => sum + row.amountCents, 0);
    return (
      <Figure
        amount={formatCents(first.amountCents)}
        after={`due ${dayLabel(first.dueDate, today)}`}
        under={unpaid.length === 1 ? null : `${unpaid.length} due dates still to pay, ${formatCents(total)} in all.`}
      />
    );
  }
  if (hasDates) return <p className="text-lg text-muted">Nothing due.</p>;
  if (item.billingAmountCents === null || item.billingCycle === null) {
    return <p className="text-lg text-muted">No amount yet. Add one with Edit and it counts in your bills.</p>;
  }
  const under = [
    next === null ? null : next.date < today ? `Was due ${dayLabel(next.date, today)}, not paid yet.` : `Next one ${dayLabel(next.date, today)}.`,
    next?.priceFromCents == null ? null : `Up from ${formatCents(next.priceFromCents)}.`,
  ].filter((part) => part !== null);
  return (
    <Figure
      amount={formatCents(item.billingAmountCents)}
      after={item.billingCycle === 'monthly' ? 'a month' : 'a year'}
      under={under.length === 0 ? null : under.join(' ')}
    />
  );
}

function Figure({ amount, after, under }: { amount: string; after: string; under: string | null }) {
  return (
    <div className="flex flex-col gap-1.5">
      <p className="flex flex-wrap items-baseline gap-x-2.5 text-lg text-ink">
        <b className="tabnum text-4xl leading-none font-bold tracking-tight">{amount}</b>
        {after}
      </p>
      {under === null ? null : <p className="text-md text-muted">{under}</p>}
    </div>
  );
}
