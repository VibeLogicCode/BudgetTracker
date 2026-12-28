'use client';

import { useSay } from '@/components/ui/Said';
import { TransactionPanel } from '../transactions/transaction-panel';
import type { OpenPurchase } from './purchases';

/** One purchase and everything that can be changed about it, beside the budget it counts against. */
export function OpenRow({ row, onClose, onChanged }: { row: OpenPurchase; onClose: () => void; onChanged: () => void }) {
  const say = useSay();
  return (
    <TransactionPanel rowId={row.id} title={row.merchant} onClose={onClose} onChanged={onChanged} onDeleted={(name) => say(`${name} deleted.`)} />
  );
}
