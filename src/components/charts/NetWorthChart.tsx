'use client';

import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { NetWorthPoint } from '@/lib/networth';
import { AXIS_TICK, CHART_GRID, TOOLTIP_CURSOR, tooltipStyles } from './chart-theme';

/**
 * Own, owe and net over time, with cents shown as dollars and every colour a theme token. Debts is
 * the positive amount owed, so the line reads as "how much", not as a dip below zero; it is dashed
 * so it is told from Assets without colour. The page writes the same figures in a table beside this.
 */
export function NetWorthChart({ data }: { data: NetWorthPoint[] }) {
  const series = data.map((point) => ({
    month: point.month,
    Assets: point.assetsCents / 100,
    Debts: point.debtsCents / 100,
    Net: point.netCents / 100,
  }));
  return (
    <div className="h-64 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={series} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid {...CHART_GRID} />
          <XAxis dataKey="month" {...AXIS_TICK} />
          <YAxis {...AXIS_TICK} width={64} />
          <Tooltip
            formatter={(value: number) => `$${value.toFixed(2)}`}
            cursor={{ ...TOOLTIP_CURSOR, stroke: 'var(--line-strong)' }}
            {...tooltipStyles()}
          />
          <Legend wrapperStyle={{ fontSize: 12, color: 'var(--muted)', paddingTop: 8 }} />
          <Line type="monotone" dataKey="Assets" stroke="var(--positive-solid)" strokeWidth={2} dot={false} />
          <Line type="monotone" dataKey="Debts" stroke="var(--negative-solid)" strokeWidth={2} strokeDasharray="6 4" dot={false} />
          <Line type="monotone" dataKey="Net" stroke="var(--accent-text)" strokeWidth={2} dot={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
