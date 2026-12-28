import type { ReactNode } from 'react';
import { SaidHere } from '../bills/said';

export default function TransactionsLayout({ children }: { children: ReactNode }) {
  return <SaidHere>{children}</SaidHere>;
}
