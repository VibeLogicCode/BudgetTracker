import Link from 'next/link';
import { Money } from '@/components/ui/Money';
import type { Viewer } from '@/lib/auth/viewer';
import { listCategories } from '@/lib/categories';
import type { ResolvedRange } from '@/lib/date-range';
import { addMonths, monthEnd, monthLabel, monthOf, monthStart } from '@/lib/dates';
import { categoryMonthOverMonth } from '@/lib/reports';
import { transactionsHref } from '@/lib/transaction-links';
import { FoldTable } from './fold-table';
import { Empty, LINK, NUM_LINK, Section, shortMonth, TD, TD_NUM, TH, TH_NUM } from './section';

/** The most months one table holds. A longer range shows its last two years. */
export const MAX_MONTHS = 24;

const STICKY = 'sticky left-0 z-10 bg-canvas';

export function MonthByMonth({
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
  const scope = person === '' ? null : person === 'unattributed' ? 'unattributed' : Number(person);
  // No column for a month that has not started.
  const toMonth = [monthOf(range.to), monthOf(today)].sort()[0]!;
  const earliest = addMonths(toMonth, -(MAX_MONTHS - 1));
  const asked = monthOf(range.from);
  const fromMonth = asked < earliest ? earliest : asked > toMonth ? toMonth : asked;
  const { months, rows } = categoryMonthOverMonth({ fromMonth, toMonth, attributedUserId: scope }, viewer);

  const all = listCategories({ includeArchived: true });
  const parents = new Set(all.flatMap((category) => (category.parentId === null ? [] : [category.parentId])));
  // These rows are each category's own spending, so a parent's row is what was filed straight to it.
  const nameOf = (row: { categoryId: number; categoryName: string }) =>
    parents.has(row.categoryId) ? `${row.categoryName}, not in a sub-category` : row.categoryName;

  const target = (categoryId: number) => ({ kind: 'category' as const, categoryId, exact: true });
  const shownRange = asked < earliest ? { from: monthStart(fromMonth), to: range.to } : range;

  return (
    <Section title="Month by month">
      {rows.length === 0 ? (
        <Empty>No spending with a category in these months.</Empty>
      ) : (
        <FoldTable
          label="Spending by category, month by month"
          count={rows.length}
          scroll
          head={
            <tr>
              <th scope="col" className={`${TH} ${STICKY}`}>Category</th>
              {months.map((month, index) => (
                <th scope="col" key={month} className={`${TH_NUM} whitespace-nowrap`}>
                  <abbr title={monthLabel(month)} className="no-underline">
                    {shortMonth(month, index === 0 || month.endsWith('-01'))}
                  </abbr>
                </th>
              ))}
              <th scope="col" className={TH_NUM}>Total</th>
            </tr>
          }
          rows={rows.map((row) => (
            <tr key={row.categoryId}>
              <th scope="row" className={`${TD} ${STICKY} max-w-40 text-left font-normal`}>
                <Link href={transactionsHref({ range: shownRange, person }, target(row.categoryId))} className={LINK}>
                  <span className="truncate" title={nameOf(row)}>{nameOf(row)}</span>
                </Link>
              </th>
              {months.map((month) => {
                const cents = row.byMonth[month] ?? 0;
                return (
                  <td key={month} className={TD_NUM}>
                    {cents === 0 ? (
                      <span className="text-muted">—</span>
                    ) : (
                      <Link
                        href={transactionsHref(
                          { range: { from: monthStart(month), to: monthEnd(month) }, person },
                          target(row.categoryId),
                        )}
                        aria-label={`${nameOf(row)}, ${monthLabel(month)}: ${(cents / 100).toFixed(2)}`}
                        className={NUM_LINK}
                      >
                        <Money cents={cents} plain />
                      </Link>
                    )}
                  </td>
                );
              })}
              <td className={`${TD_NUM} font-semibold`}>
                <Money cents={row.totalCents} plain />
              </td>
            </tr>
          ))}
        />
      )}
      {asked < earliest ? <p className="text-xs text-muted">The last {MAX_MONTHS} months of the period.</p> : null}
    </Section>
  );
}
