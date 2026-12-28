import type { ReactNode } from 'react';
import { SaidHere } from '@/components/ui/Said';

export default function TransactionsLayout({ children }: { children: ReactNode }) {
  return <SaidHere>{children}</SaidHere>;
}
