// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { buildSavingsSeries, flowTooltipValue, hasAnyTarget, SavingsChart } from '@/components/charts/SavingsChart';
import type { SavingsChartRow } from '@/components/charts/SavingsChart';

// recharts' ResponsiveContainer needs ResizeObserver, which jsdom does not provide.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub;

afterEach(cleanup);

/**
 * Lane 4: SavingsChart's own data-shaping helper (src/components/charts/SavingsChart.tsx),
 * unit tested directly rather than through a render -- see the describe block above for why
 * recharts itself is not a reachable assertion under jsdom.
 */
describe('buildSavingsSeries (src/components/charts/SavingsChart.tsx)', () => {
  it('carries Income/Spend/Net through in dollars', () => {
    const [point] = buildSavingsSeries([
      { month: '2026-06', incomeCents: 500000, spendCents: 350000, netCents: 150000, uncategorizedInCents: 0, targetCents: null },
    ]);
    expect(point.Income).toBe(5000);
    expect(point.Spend).toBe(3500);
    expect(point.Net).toBe(1500);
  });

  it('resolves a set target to dollars', () => {
    const [point] = buildSavingsSeries([
      { month: '2026-06', incomeCents: 500000, spendCents: 350000, netCents: 150000, uncategorizedInCents: 0, targetCents: 100000 },
    ]);
    expect(point.Target).toBe(1000);
  });

  it('a month with no target produces Target: null, never 0 -- a zero would read as "your target was nothing"', () => {
    const [point] = buildSavingsSeries([
      { month: '2026-06', incomeCents: 500000, spendCents: 350000, netCents: 150000, uncategorizedInCents: 0, targetCents: null },
    ]);
    expect(point.Target).toBeNull();
  });

  it('accumulates the cumulative-saved column across the range, starting back at 0 each call', () => {
    const points = buildSavingsSeries([
      { month: '2026-04', incomeCents: 500000, spendCents: 400000, netCents: 100000, uncategorizedInCents: 0, targetCents: null },
      { month: '2026-05', incomeCents: 500000, spendCents: 450000, netCents: 50000, uncategorizedInCents: 0, targetCents: null },
      // A deficit month reduces the running total rather than clamping at 0 -- the column is a
      // plain running sum, not a floor.
      { month: '2026-06', incomeCents: 500000, spendCents: 600000, netCents: -100000, uncategorizedInCents: 0, targetCents: null },
    ]);
    expect(points.map((p) => p['Cumulative saved'])).toEqual([1000, 1500, 500]);
  });

  /** v1.60.0 item 2: the tooltip names uncategorized money in beside Income, so the three add up. */
  it('the tooltip adds "plus $X not categorized yet" to Income only, and only when there is some', () => {
    const [point, quiet] = buildSavingsSeries([
      { month: '2026-05', incomeCents: 500000, spendCents: 350000, netCents: 152500, uncategorizedInCents: 2500, targetCents: null },
      { month: '2026-06', incomeCents: 500000, spendCents: 350000, netCents: 150000, uncategorizedInCents: 0, targetCents: null },
    ]);
    expect(point.uncategorizedIn).toBe(25);
    expect(flowTooltipValue(5000, 'Income', point)).toBe('$5000.00 (plus $25.00 not categorized yet)');
    expect(flowTooltipValue(3500, 'Spend', point)).toBe('$3500.00');
    expect(flowTooltipValue(1525, 'Net', point)).toBe('$1525.00');
    expect(flowTooltipValue(5000, 'Income', quiet)).toBe('$5000.00');
  });
});

/**
 * v1.21.0 plan, item 5. `hasAnyTarget` decides defect 3 (a Target line/legend entry drawn when
 * no savings target was ever set) -- exported for exactly the reason buildSavingsSeries is: a
 * plain function can be pinned directly without fighting jsdom's inability to mount
 * ResponsiveContainer's children.
 */
describe('hasAnyTarget (src/components/charts/SavingsChart.tsx)', () => {
  it('false when every point in the window has no target', () => {
    const series = buildSavingsSeries([
      { month: '2026-05', incomeCents: 500000, spendCents: 400000, netCents: 100000, uncategorizedInCents: 0, targetCents: null },
      { month: '2026-06', incomeCents: 500000, spendCents: 450000, netCents: 50000, uncategorizedInCents: 0, targetCents: null },
    ]);
    expect(hasAnyTarget(series)).toBe(false);
  });

  it('true the moment any single point has a target, even if the rest do not', () => {
    const series = buildSavingsSeries([
      { month: '2026-05', incomeCents: 500000, spendCents: 400000, netCents: 100000, uncategorizedInCents: 0, targetCents: null },
      { month: '2026-06', incomeCents: 500000, spendCents: 450000, netCents: 50000, uncategorizedInCents: 0, targetCents: 100000 },
    ]);
    expect(hasAnyTarget(series)).toBe(true);
  });
});

/**
 * v1.21.0 plan, item 5. SavingsChart itself, rendered: recharts' ResponsiveContainer still
 * measures 0x0 under jsdom (the same limitation noted throughout this file), so nothing inside
 * it is assertable -- but the split this item introduces put a plain heading ("Cumulative
 * saved") OUTSIDE that container, specifically so the split is visible even under this
 * limitation, and that much IS assertable.
 */
describe('SavingsChart (src/components/charts/SavingsChart.tsx)', () => {
  it('renders the cumulative-saved chart with its own heading, not folded back into one chart', () => {
    const { container } = render(
      <SavingsChart
        data={[{ month: '2026-06', incomeCents: 500000, spendCents: 400000, netCents: 100000, uncategorizedInCents: 0, targetCents: null }]}
      />,
    );
    expect(within(container).getByText('Cumulative saved')).toBeTruthy();
  });
});

/**
 * v1.31.0, F-01 / F-04 / F-08.
 *
 * Every assertion below reads an `href` off the rendered DOM rather than calling
 * `transactionsHref` and comparing strings: what a person gets when they click the number is the
 * behaviour worth pinning, and a test that rebuilt the URL with the same helper the component
 * used would pass even if the component had passed it the WRONG SCOPE -- which is precisely the
 * defect class this feature had to avoid (v1.30.0 shipped three fixes for paths that dropped a
 * person scope). So every expected scope is spelled out here, literally, per card.
 */

function cardByTitle(container: HTMLElement, title: string): HTMLElement {
  const heading = Array.from(container.querySelectorAll('h2')).find((h) => h.textContent === title);
  if (!heading) throw new Error(`No card titled ${title}`);
  const card = heading.closest('section');
  if (!card) throw new Error(`No <section> around the ${title} card`);
  return card as HTMLElement;
}
