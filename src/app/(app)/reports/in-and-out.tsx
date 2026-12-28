import Link from 'next/link';
import { Money } from '@/components/ui/Money';
import type { Viewer } from '@/lib/auth/viewer';
import { isSelfScoped } from '@/lib/auth/viewer';
import type { ResolvedRange } from '@/lib/date-range';
import { monthEnd, monthLabel, monthOf, monthsBetween, monthStart } from '@/lib/dates';
import { formatCents } from '@/lib/money';
import { PLACES } from '@/lib/places';
import { cashflowTrend, categoryBreakdown, type MonthTrendRow } from '@/lib/reports';
import { savingsRate } from '@/lib/savings-rate';
import { savingsTargetsFor } from '@/lib/savings-target';
import { transactionsHref } from '@/lib/transaction-links';
import { FoldTable } from './fold-table';
import { Empty, Facts, LINK, NO_CATEGORY, Section, shortMonth, TD, TD_NAME, TD_NUM, TH, TH_NUM } from './section';

export interface CashflowMonth extends MonthTrendRow {
  /** null when the month has no target, or a percent target had no income to work from. */
  targetCents: number | null;
  met: boolean;
}

/**
 * The months of the range, at most 24, each with the household's savings target. There is one target
 * for the household, so `met` is judged on the household's figures even with a person picked.
 */
export function cashflowMonths(range: ResolvedRange, person: string, viewer: Viewer): CashflowMonth[] {
  const scope = person === '' ? null : person === 'unattributed' ? 'unattributed' : Number(person);
  const count = Math.min(24, monthsBetween(monthOf(range.from), monthOf(range.to)) + 1);
  const endMonth = monthOf(range.to);
  const rows = cashflowTrend(count, { endMonth, attributedUserId: scope }, viewer);
  // One read for every month's target, not savingsProgress month by month.
  const household = scope === null || isSelfScoped(viewer) ? rows : cashflowTrend(count, { endMonth }, viewer);
  const targets = savingsTargetsFor(household);
  const net = new Map(household.map((row) => [row.month, row.netCents]));
  return rows.map((row) => {
    const targetCents = targets.get(row.month) ?? null;
    return { ...row, targetCents, met: targetCents !== null && (net.get(row.month) ?? 0) >= targetCents };
  });
}

const percent = (value: number) => `${value}%`.replace('-', '−');

function keptShare(row: MonthTrendRow): string {
  return row.incomeCents > 0 ? percent(Math.round((row.netCents / row.incomeCents) * 100)) : '—';
}

export function InAndOut({
  range,
  today,
  person,
  viewer,
}: {
  range: ResolvedRange;
  today: string;
  person: string;
  viewer: Viewer;
}) {
  // A month that has not started has nothing to draw.
  const months = cashflowMonths(range, person, viewer).filter((row) => row.month <= monthOf(today));
  const rate = savingsRate(months);
  const unfiled = months.reduce((sum, row) => sum + row.uncategorizedInCents, 0);
  const targeted = months.filter((row) => row.targetCents !== null);
  const met = targeted.filter((row) => row.met).length;
  // Money in counts every dollar that came in, so the three figures add up.
  const inOf = (row: MonthTrendRow) => row.incomeCents + row.uncategorizedInCents;
  const most = Math.max(1, ...months.map((row) => Math.max(inOf(row), row.spendCents)));
  const height = (cents: number) => `${Math.max(0, (cents / most) * 100)}%`;

  // Ascending: income reads as negative spending, so the largest source comes first.
  const scope = person === '' ? null : person === 'unattributed' ? 'unattributed' : Number(person);
  const sources = categoryBreakdown({ from: range.from, to: range.to, attributedUserId: scope, includeIncome: true }, viewer)
    .filter((row) => row.isIncome)
    .sort((a, b) => a.spentCents - b.spentCents);

  const empty = months.every((row) => inOf(row) === 0 && row.spendCents === 0);

  return (
    <Section title="In and out">
      {empty ? (
        <Empty>Nothing came in or went out in this period.</Empty>
      ) : (
        <>
          <Facts
            items={[
              { label: 'In', value: <Money cents={rate.incomeCents + unfiled} plain /> },
              { label: 'Out', value: <Money cents={rate.spendCents} plain /> },
              { label: 'Kept', value: <Money cents={rate.netCents} /> },
              ...(rate.pct === null ? [] : [{ label: 'Share saved', value: percent(rate.pct) }]),
            ]}
          />
          {unfiled > 0 ? <p className="text-sm text-muted">In includes {formatCents(unfiled)} with no category.</p> : null}
          {targeted.length > 0 ? (
            <p className="text-sm text-muted">
              Savings target met in {met} of {targeted.length} month{targeted.length === 1 ? '' : 's'}.
            </p>
          ) : null}

          <p className="flex gap-4 text-xs text-muted">
            <span className="flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2.5 rounded-[3px] bg-field-border" />
              In
            </span>
            <span className="flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2.5 rounded-[3px] bg-bar-fill" />
              Out
            </span>
          </p>
          {/* Drawn only: the table under it says the same in words and figures. */}
          <div aria-hidden="true" data-chart="in-and-out" className="flex items-end gap-1 sm:gap-3">
            {months.map((row) => (
              <div key={row.month} className="flex min-w-0 flex-1 flex-col items-center gap-1.5">
                <div className="flex h-40 w-full items-end justify-center gap-0.5 sm:gap-1">
                  <span style={{ height: height(inOf(row)) }} className="w-2/5 max-w-7 rounded-t-[3px] bg-field-border" />
                  <span style={{ height: height(row.spendCents) }} className="w-2/5 max-w-7 rounded-t-[3px] bg-bar-fill" />
                </div>
                <span className={`text-xs text-muted ${months.length > 6 ? 'max-sm:hidden' : ''}`}>{shortMonth(row.month)}</span>
              </div>
            ))}
          </div>

          <FoldTable
            label="In and out, month by month"
            count={months.length}
            head={
              <tr>
                <th scope="col" className={TH}>Month</th>
                <th scope="col" className={TH_NUM}>In</th>
                <th scope="col" className={TH_NUM}>Out</th>
                <th scope="col" className={TH_NUM}>Share saved</th>
                {targeted.length > 0 ? <th scope="col" className={`${TH_NUM} max-sm:hidden`}>Target</th> : null}
              </tr>
            }
            // Newest first, so the rows a phone shows are the latest.
            rows={[...months].reverse().map((row) => (
              <tr key={row.month}>
                <th scope="row" className={`${TD} text-left font-normal`}>
                  <Link
                    href={transactionsHref(
                      { range: { from: monthStart(row.month), to: monthEnd(row.month) }, person },
                      { kind: 'filter' },
                    )}
                    aria-label={monthLabel(row.month)}
                    className={LINK}
                  >
                    {shortMonth(row.month, true)}
                  </Link>
                </th>
                <td className={TD_NUM}>
                  <Money cents={inOf(row)} plain />
                </td>
                <td className={TD_NUM}>
                  <Money cents={row.spendCents} plain />
                </td>
                <td className={TD_NUM}>{keptShare(row)}</td>
                {targeted.length > 0 ? (
                  <td className={`${TD_NUM} max-sm:hidden`}>
                    {row.targetCents === null ? '—' : `${formatCents(row.targetCents)} ${row.met ? 'met' : 'missed'}`}
                  </td>
                ) : null}
              </tr>
            ))}
          />
        </>
      )}

      <h3 className="pt-2 text-sm font-semibold text-ink">Where it came from</h3>
      {sources.length === 0 ? (
        <Empty>
          No income in this period.{' '}
          {viewer.role === 'admin' ? (
            <Link href={PLACES.categories.href} className="text-accent-text underline">
              Mark a category as income
            </Link>
          ) : (
            'An admin marks which categories are income.'
          )}
        </Empty>
      ) : (
        <FoldTable
          label="Income by source"
          count={sources.length}
          head={
            <tr>
              <th scope="col" className={TH}>Source</th>
              <th scope="col" className={TH_NUM}>Received</th>
            </tr>
          }
          rows={sources.map((row) => (
            <tr key={row.categoryId ?? 'none'}>
              <td className={TD_NAME}>
                <Link
                  href={transactionsHref({ range, person }, { kind: 'category', categoryId: row.categoryId, exact: row.direct })}
                  className={LINK}
                >
                  <span className="truncate">{row.categoryId === null ? NO_CATEGORY : row.categoryName}</span>
                </Link>
              </td>
              {/* Income arrives as negative spending; the amount that came in is its size. */}
              <td className={TD_NUM}>
                <Money cents={-row.spentCents} plain />
              </td>
            </tr>
          ))}
        />
      )}
    </Section>
  );
}
