import type { ReactNode } from 'react';
import { SaidHere } from './said';

export default function BillsLayout({ children }: { children: ReactNode }) {
  return <SaidHere>{children}</SaidHere>;
}
