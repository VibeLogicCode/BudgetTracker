'use client';

import { dayLabel } from '@/lib/dates';
import { ownTypeName } from '@/lib/item-links';
import type { ItemLedgerRow } from '@/lib/loans';
import { formatCents } from '@/lib/money';
import type { InstallmentRow } from '@/lib/warranty/installments';
import type { WarrantyItemRow, WarrantyReceiptRow } from '@/lib/warranty/items';
import type { WarrantyStatus } from '@/lib/warranty/expiry';
import type { PayFrom } from '../mark-paid';
import { endsWords, factWords } from '../words';
import { Documents } from './documents';
import { DueDates } from './due-dates';
import type { Person } from './edit-item';
import { ItemHead } from './item-head';
import { Payments } from './payments';
import { Fact, Facts, Section } from './section';
import { SourceTransaction, type SourceTxn } from './source-transaction';

export interface WarrantyPageProps {
  item: WarrantyItemRow;
  status: WarrantyStatus;
  installments: readonly InstallmentRow[];
  payments: readonly ItemLedgerRow[];
  documents: readonly WarrantyReceiptRow[];
  people: Person[];
  from: PayFrom;
  source: SourceTxn;
  today: string;
}

export function WarrantyPage({ item, status, installments, payments, documents, people, from, source, today }: WarrantyPageProps) {
  const words = factWords('warranty');
  const bought = [
    `Bought ${dayLabel(item.purchaseDate, today)}`,
    item.vendor === null ? null : `at ${item.vendor}`,
    item.priceCents === null ? null : `for ${formatCents(item.priceCents)}`,
  ].filter((part) => part !== null);
  return (
    <div className="flex min-w-0 flex-col gap-9">
      <ItemHead item={item} people={people} today={today} documents={documents.length} />

      <div className="flex flex-col gap-1.5">
        <p className={`text-2xl font-bold tracking-tight ${status === 'expiring' ? 'text-warning' : status === 'expired' ? 'text-muted' : 'text-ink'}`}>
          {endsWords(item, today)}
        </p>
        <p className="text-md break-words text-muted">{bought.join(' ')}.</p>
      </div>

      <Section title="Receipt" id="documents">
        <Documents itemId={item.id} documents={documents} empty="No receipt yet. Add a photo of it and its words can be searched." />
      </Section>

      <Section title="About it">
        <Facts>
          <Fact label="Model">{item.model}</Fact>
          <Fact label="Serial number">{item.serial}</Fact>
          <Fact label="Lasts">
            {item.isLifetime ? words.noEnd : item.warrantyMonths === null ? null : `${item.warrantyMonths} ${item.warrantyMonths === 1 ? 'month' : 'months'}`}
          </Fact>
          <Fact label="Person">{item.ownerName}</Fact>
          <Fact label="Filed as">{ownTypeName(item.typeName, item.kind)}</Fact>
          <SourceTransaction source={source} today={today} />
          <Fact label="Notes">{item.notes}</Fact>
        </Facts>
      </Section>

      {/* Left from when an item could change kind: they can still be read, unmarked and unlinked. */}
      {installments.length === 0 ? null : (
        <Section title="Due dates">
          <DueDates itemId={item.id} name={item.name} rows={installments} mayPay={false} from={from} today={today} />
        </Section>
      )}
      {payments.length === 0 ? null : (
        <Section title="Payments">
          <Payments itemId={item.id} rows={payments} today={today} empty="" />
        </Section>
      )}
    </div>
  );
}
