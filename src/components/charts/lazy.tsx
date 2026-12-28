'use client';

import dynamic from 'next/dynamic';

/**
 * Charts, loaded only when a page draws one: recharts is the largest thing this app sends to a
 * browser. The wrapper is a client module because a server page may not ask for `ssr: false`, and
 * a chart measures its own box, so a copy drawn on the server would be thrown away.
 */
function ChartSkeleton({ height }: { height: number }) {
  return (
    <div
      role="presentation"
      className="w-full rounded-md bg-surface-2"
      style={{ height }}
      data-chart-skeleton
    />
  );
}

/** The height mirrors the chart's own ResponsiveContainer, so nothing shifts when the real one lands. */
export const NetWorthChart = dynamic(() => import('./NetWorthChart').then((m) => m.NetWorthChart), {
  ssr: false,
  loading: () => <ChartSkeleton height={260} />,
});
