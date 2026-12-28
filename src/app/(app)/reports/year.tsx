import Link from 'next/link';
import { buttonClass } from '@/components/ui/Button';
import { Money } from '@/components/ui/Money';
import type { Viewer } from '@/lib/auth/viewer';
import { listCategories } from '@/lib/categories';
import { dayLabel, spanLabel } from '@/lib/dates';
import { formatCents } from '@/lib/money';
import { PLACES } from '@/lib/places';
import { cashflowForRange, largestPurchases, UNATTRIBUTED_LABEL } from '@/lib/reports';
import { taxYearReport } from '@/lib/tax';
import { orderTaxRows, taxGrandTotal } from '@/lib/tax-order';
import { transactionsHref } from '@/lib/transaction-links';
import { yearEndPackEstimate, yearEndPackLine } from '@/lib/year-end';
import { YearPicker, type Keep } from './filters';
import { FoldTable } from './fold-table';
import { Empty, Facts, LINK, NO_CATEGORY, Section, SHARED, TD, TD_NAME, TD_NUM, TH, TH_NUM } from './section';

/** One calendar year. The current one stops at today. */
export function Year({
  years,
  year,
  today,
  viewer,
  keep,
}: {
  years: number[];
  year: number | null;
  today: string;
  viewer: Viewer;
  keep: Keep;
}) {
  if (year === null) {
    return (
      <Section title="The year">
        <Empty>No transactions yet, so there is no year to show.</Empty>
      </Section>
    );
  }

  const current = today.startsWith(`${year}-`);
  const window = { from: `${year}-01-01`, to: current ? today : `${year}-12-31` };
  const totals = cashflowForRange(window, {}, viewer);
  const largest = largestPurchases({ ...window, limit: 5 }, viewer);
  const estimate = yearEndPackEstimate(year, viewer);

  const parents = new Map(listCategories({ includeArchived: true }).map((category) => [category.id, category.parentId]));
  const tax = orderTaxRows(
    taxYearReport(year, viewer).map((row) => ({ ...row, parentId: parents.get(row.categoryId) ?? null })),
  );
  const taxLines = tax.flatMap(({ row, nested }) => row.byUser.map((person) => ({ row, nested, person })));

  return (
    <Section title="The year" action={<YearPicker years={years} year={year} keep={keep} />}>
      <p className="text-sm text-muted">
        {spanLabel(window.from, window.to)}, everyone. Transfers are left out.
      </p>
      <Facts
        items={[
          { label: 'In', value: <Money cents={totals.incomeCents + totals.uncategorizedInCents} plain /> },
          { label: 'Out', value: <Money cents={totals.spendCents} plain /> },
          { label: 'Kept', value: <Money cents={totals.netCents} /> },
        ]}
      />
      {totals.uncategorizedInCents > 0 ? (
        <p className="text-sm text-muted">In includes {formatCents(totals.uncategorizedInCents)} with no category.</p>
      ) : null}

      <h3 className="pt-2 text-sm font-semibold text-ink">Largest purchases</h3>
      {largest.length === 0 ? (
        <Empty>No purchases in {year} yet.</Empty>
      ) : (
        <FoldTable
          label="Largest purchases"
          count={largest.length}
          head={
            <tr>
              <th scope="col" className={TH}>Purchase</th>
              <th scope="col" className={TH_NUM}>Amount</th>
            </tr>
          }
          rows={largest.map((row) => (
            <tr key={row.id}>
              <td className={TD_NAME}>
                <Link
                  href={transactionsHref({ range: null, person: null }, { kind: 'transaction', transactionId: row.id })}
                  className={LINK}
                  title={row.description}
                >
                  <span className="truncate">{row.description}</span>
                </Link>
                <span className="block text-xs text-muted">
                  {dayLabel(row.date, today)}, {row.categoryName === 'Uncategorized' ? NO_CATEGORY : row.categoryName}
                </span>
              </td>
              <td className={TD_NUM}>
                <Money cents={row.spentCents} plain />
              </td>
            </tr>
          ))}
        />
      )}

      <h3 className="pt-2 text-sm font-semibold text-ink">Tax categories</h3>
      {tax.length === 0 ? (
        <Empty>
          Nothing in a tax category in {year}.{' '}
          {viewer.role === 'admin' ? (
            <Link href={PLACES.categories.href} className="text-accent-text underline">
              Mark categories for tax
            </Link>
          ) : (
            'An admin marks which categories count.'
          )}
        </Empty>
      ) : (
        <>
          <FoldTable
            label="Tax categories by person"
            count={taxLines.length}
            head={
              <tr>
                <th scope="col" className={TH}>Category</th>
                <th scope="col" className={TH}>Person</th>
                <th scope="col" className={TH_NUM}>Amount</th>
              </tr>
            }
            rows={taxLines.map(({ row, nested, person }) => (
              <tr key={`${row.categoryId}-${person.userId ?? 'shared'}`}>
                <td className={`${TD_NAME} ${nested ? 'pl-5!' : ''}`}>
                  {/* The row's own person and the whole year: the figure beside it, and no other. */}
                  <Link
                    href={transactionsHref(
                      { range: { from: `${year}-01-01`, to: `${year}-12-31` }, person: person.userId ?? 'unattributed' },
                      { kind: 'category', categoryId: row.categoryId },
                    )}
                    className={LINK}
                  >
                    <span className="truncate">{row.categoryName}</span>
                  </Link>
                </td>
                <td className={`${TD} text-muted`}>{person.label === UNATTRIBUTED_LABEL ? SHARED : person.label}</td>
                <td className={TD_NUM}>
                  <Money cents={person.cents} plain />
                </td>
              </tr>
            ))}
            foot={
              <tr>
                <th scope="row" colSpan={2} className={`${TD} text-left font-semibold`}>Total</th>
                <td className={`${TD_NUM} font-semibold`}>
                  <Money cents={taxGrandTotal(tax)} plain />
                </td>
              </tr>
            }
          />
          {tax.some((entry) => entry.nested) ? (
            <p className="text-xs text-muted">
              An indented category is already counted in its parent above, so the total counts it once.
            </p>
          ) : null}
        </>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-2">
        {estimate.tooLarge ? null : (
          <a href={`/api/reports/year-end?year=${year}`} download className={buttonClass('primary')}>
            Download the year-end pack
          </a>
        )}
        <a href={`/api/reports/tax-export?year=${year}`} download className={buttonClass('secondary')}>
          Tax totals (CSV)
        </a>
        <a href={`/api/reports/tax-detail?year=${year}`} download className={buttonClass('secondary')}>
          Tax detail (CSV)
        </a>
      </div>
      <p className="text-sm text-muted">{yearEndPackLine(estimate)}</p>
    </Section>
  );
}
