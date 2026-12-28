import type { ReactNode } from 'react';
import { SaidHere } from '@/components/ui/Said';

export default function BillsLayout({ children }: { children: ReactNode }) {
  return <SaidHere>{children}</SaidHere>;
}
