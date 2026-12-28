'use client';

import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { monthLabel } from '@/lib/dates';
import { formatCents } from '@/lib/money';
import type { NetWorthPoint } from '@/lib/networth';
import { AXIS_TICK, CHART_GRID, TOOLTIP_CURSOR, tooltipStyles } from './chart-theme';

/** $400K down the side: the exact figures are in the table. */
const DOLLARS = new Intl.NumberFormat('en-CA', { notation: 'compact', maximumFractionDigits: 1 });
const shortDollars = (value: number) => `${value < 0 ? '−' : ''}$${DOLLARS.format(Math.abs(value))}`;
const shortMonth = (month: string, withYear: boolean) => {
  const [name, year] = monthLabel(month).split(' ');
  return withYear ? `${name!.slice(0, 3)} ${year}` : name!.slice(0, 3);
};

/**
 * Own, owe and net over time, with cents shown as dollars and every colour a theme token. We owe is
 * the positive amount owed, so the line reads as "how much", not as a dip below zero; it is dashed
 * so it is told from We own without colour. The page writes the same figures in a table beside this.
 */
export function NetWorthChart({ data }: { data: NetWorthPoint[] }) {
  const series = data.map((point) => ({
    month: point.month,
    'We own': point.assetsCents / 100,
    'We owe': point.debtsCents / 100,
    'Net worth': point.netCents / 100,
  }));
  const years = new Set(data.map((point) => point.month.slice(0, 4)));
  return (
    <div className="h-64 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={series} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid {...CHART_GRID} />
          <XAxis dataKey="month" {...AXIS_TICK} tickFormatter={(month: string) => shortMonth(month, years.size > 1)} minTickGap={24} />
          <YAxis {...AXIS_TICK} width={64} tickFormatter={shortDollars} />
          <Tooltip
            formatter={(value: number) => formatCents(Math.round(value * 100)).replace('-', '−')}
            labelFormatter={(month) => shortMonth(String(month), true)}
            cursor={{ ...TOOLTIP_CURSOR, stroke: 'var(--line-strong)' }}
            {...tooltipStyles()}
          />
          <Legend wrapperStyle={{ fontSize: 12, color: 'var(--muted)', paddingTop: 8 }} />
          <Line type="monotone" dataKey="We own" stroke="var(--positive-solid)" strokeWidth={2} dot={false} isAnimationActive={false} />
          <Line type="monotone" dataKey="We owe" stroke="var(--negative-solid)" strokeWidth={2} strokeDasharray="6 4" dot={false} isAnimationActive={false} />
          <Line type="monotone" dataKey="Net worth" stroke="var(--accent-text)" strokeWidth={2} dot={false} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
