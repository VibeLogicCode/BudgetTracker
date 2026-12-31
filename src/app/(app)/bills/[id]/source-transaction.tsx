import Link from 'next/link';
import { dayLabel } from '@/lib/dates';
import { transactionsHref } from '@/lib/transaction-links';
import { Fact } from './section';

/** The purchase an item was made from. `gone` when an import that held it was undone. */
export type SourceTxn = { date: string; store: string } | 'gone' | null;

export function SourceTransaction({ source, today }: { source: SourceTxn; today: string }) {
  if (source === null) return null;
  if (source === 'gone') return <Fact label="Made from">A transaction that has since been deleted</Fact>;
  return (
    <Fact label="Made from">
      <Link
        href={transactionsHref({ range: null, person: null }, { kind: 'merchant', merchant: source.store })}
        className="text-accent-text underline-offset-3 hover:underline max-sm:inline-flex max-sm:min-h-11 max-sm:items-center"
      >
        {source.store}, {dayLabel(source.date, today)}
      </Link>
    </Fact>
  );
}
