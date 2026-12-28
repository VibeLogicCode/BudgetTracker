'use client';

import Link from 'next/link';
import { buttonClass } from '@/components/ui/Button';
import { DetailPanel } from '@/components/ui/DetailPanel';
import { transactionsHref } from '@/lib/transaction-links';
import type { OpenPurchase } from './purchases';

/** One purchase, beside the budget it counts against. */
export function OpenRow({ row, onClose, onChanged }: { row: OpenPurchase; onClose: () => void; onChanged: () => void }) {
  return (
    <DetailPanel
      key={row.id}
      open
      title={row.merchant}
      onClose={() => {
        // It may have been changed in another tab.
        onChanged();
        onClose();
      }}
    >
      <Link
        href={transactionsHref({ range: null, person: null }, { kind: 'transaction', transactionId: row.id, via: 'budgets' })}
        className={buttonClass('secondary', 'md', 'self-start')}
      >
        Open in Transactions
      </Link>
    </DetailPanel>
  );
}
