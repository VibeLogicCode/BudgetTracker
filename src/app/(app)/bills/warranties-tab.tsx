import { wholeDollars } from '@/lib/money';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { WarrantiesIcon } from '@/components/icons';
import { FormError } from '@/components/FormError';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureSummary } from '@/components/ui/Disclosure';
import { EmptyState } from '@/components/ui/EmptyState';
import type { Viewer } from '@/lib/auth/viewer';
import { itemHref } from '@/lib/item-links';
import { PLACES } from '@/lib/places';
import { listWarrantyReceipts } from '@/lib/warranty/items';
import type { WarrantyListItem } from '@/lib/warranty/search';
import { allItems } from './items';
import { ReceiptButton } from './receipt-button';
import { endsWords } from './words';

/** A list this long is searched, not read. */
const SEARCH_FROM = 9;

export function WarrantiesTab({ viewer, today, q }: { viewer: Viewer; today: string; q: string }) {
  const { rows, error } = allItems(viewer, today, q);
  const items = rows.filter((item) => item.kind === 'warranty');
  const current = items.filter((item) => item.status !== 'expired');
  // The latest to end first: the one somebody is most likely still asking about.
  const ended = items.filter((item) => item.status === 'expired').reverse();

  if (q === '' && items.length === 0) {
    return (
      <EmptyState
        icon={WarrantiesIcon}
        title="No warranties yet"
        action={
          <Link href="/bills/new?kind=warranty" className={buttonClass('secondary')}>
            Add a warranty
          </Link>
        }
      >
        Keep the receipt here and see how long the cover lasts.
      </EmptyState>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {q !== '' || items.length >= SEARCH_FROM ? <Search q={q} /> : null}
      <FormError message={error} />
      {q !== '' && error === undefined ? (
        <p role="status" className="text-sm text-muted">
          {items.length === 0 ? `Nothing found for “${q}”.` : `${items.length} found for “${q}”.`}
        </p>
      ) : null}
      {current.length === 0 ? null : <Rows>{current.map((item) => <Row key={item.id} item={item} today={today} />)}</Rows>}
      {ended.length === 0 ? null : (
        // Searching for something that has ended should not hide it behind a fold.
        <details open={q !== '' || current.length === 0} className="group/disclosure flex flex-col">
          <DisclosureSummary className="min-h-11">Ended ({ended.length})</DisclosureSummary>
          <Rows>{ended.map((item) => <Row key={item.id} item={item} today={today} />)}</Rows>
        </details>
      )}
    </div>
  );
}

function Rows({ children }: { children: ReactNode }) {
  return <ul className="border-y border-line">{children}</ul>;
}

function Row({ item, today }: { item: WarrantyListItem; today: string }) {
  const detail = [item.vendor, item.priceCents === null ? null : wholeDollars(item.priceCents)].filter((part) => part !== null).join(', ');
  const receipts = item.receiptCount === 0 ? [] : listWarrantyReceipts(item.id);
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-0.5 border-t border-line py-2.5 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_auto_7rem]">
      <span className="min-w-0">
        <Link href={itemHref(item.id)} className="inline-flex min-h-11 max-w-full items-center font-semibold text-ink underline-offset-3 hover:underline sm:min-h-0">
          <span className="truncate">{item.name}</span>
        </Link>
        {detail === '' ? null : <span className="block truncate text-sm text-muted">{detail}</span>}
      </span>
      <span
        className={`col-start-1 text-sm sm:col-start-2 sm:text-right ${item.status === 'expiring' ? 'font-semibold text-warning' : 'text-muted'}`}
      >
        {endsWords(item, today)}
      </span>
      <span className="col-start-2 row-span-2 row-start-1 flex justify-end sm:col-start-3 sm:row-span-1">
        {receipts.length === 0 ? (
          <Link
            href={`${itemHref(item.id)}#documents`}
            aria-label={`Add a receipt for ${item.name}`}
            className={buttonClass('text', 'sm', 'shrink-0')}
          >
            Add a receipt
          </Link>
        ) : (
          <ReceiptButton
            name={item.name}
            receipts={receipts.map(({ id, originalFilename, mime, fileExists }) => ({ id, originalFilename, mime, fileExists }))}
          />
        )}
      </span>
    </li>
  );
}

function Search({ q }: { q: string }) {
  return (
    <form action={PLACES.bills.href} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="tab" value="warranties" />
      <input
        type="search"
        name="q"
        defaultValue={q}
        aria-label="Search names, stores and the words on receipts"
        placeholder="Name, store or a word on the receipt"
        className="field-control w-full sm:w-80"
      />
      <button type="submit" className={buttonClass('secondary')}>
        Search
      </button>
      {q === '' ? null : (
        <Link href={PLACES.warranties.href} className={buttonClass('text')}>
          Clear
        </Link>
      )}
    </form>
  );
}
