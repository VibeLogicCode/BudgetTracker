import Link from 'next/link';
import { Bar } from '@/components/ui/Bar';
import { Money } from '@/components/ui/Money';
import { Tabs } from '@/components/ui/Tabs';
import type { Viewer } from '@/lib/auth/viewer';
import type { ResolvedRange } from '@/lib/date-range';
import { addMonthsClamped, spanLabel } from '@/lib/dates';
import { earliestDate } from '@/lib/insights';
import { categoryBreakdown, personSpendSplit, topMerchants } from '@/lib/reports';
import { transactionsHref } from '@/lib/transaction-links';
import { FoldTable } from './fold-table';
import { Empty, LINK, NO_CATEGORY, Section, SHARED, TD, TD_NAME, TD_NUM, TH, TH_NUM } from './section';

export type Grouping = 'category' | 'merchant' | 'person';

interface Line {
  key: string;
  name: string;
  note?: string;
  href: string;
  cents: number;
  priorCents: number;
}

const NOUN: Record<Grouping, string> = { category: 'Category', merchant: 'Store', person: 'Person' };

/** `person` is the page's own filter: '', 'unattributed' or a user id. */
function lines(by: Grouping, range: ResolvedRange, person: string, viewer: Viewer) {
  const scope = person === '' ? null : person === 'unattributed' ? 'unattributed' : Number(person);
  // The same window a year earlier. A clamped shift, so 29 February lands on 28 February.
  const window = { from: range.from, to: range.to };
  const prior = { from: addMonthsClamped(range.from, -12), to: addMonthsClamped(range.to, -12) };
  const linkScope = { range, person };
  // Half a year of figures against a whole one is not a comparison, so there is none until the
  // household's transactions go back to the start of that window.
  const known = (earliestDate(null) ?? range.from) <= prior.from;

  if (by === 'merchant') {
    const before = known ? topMerchants({ ...prior, limit: Number.MAX_SAFE_INTEGER, attributedUserId: scope }, viewer) : [];
    const byName = new Map(before.map((row) => [row.normalizedMerchant, row.spentCents]));
    const rows: Line[] = topMerchants({ ...window, limit: 15, attributedUserId: scope }, viewer).map((row) => ({
      key: row.normalizedMerchant,
      name: row.normalizedMerchant,
      note: row.count === 1 ? '1 charge' : `${row.count} charges`,
      href: transactionsHref(linkScope, { kind: 'merchant', merchant: row.normalizedMerchant }),
      cents: row.spentCents,
      priorCents: byName.get(row.normalizedMerchant) ?? 0,
    }));
    return { rows, hasPrior: before.length > 0, prior };
  }

  if (by === 'person') {
    const wanted = (userId: number | null) =>
      scope === null || (scope === 'unattributed' ? userId === null : userId === scope);
    const before = known ? personSpendSplit(prior, viewer) : [];
    const byUser = new Map(before.map((row) => [row.userId, row.spentCents]));
    const rows: Line[] = personSpendSplit(window, viewer)
      .filter((row) => wanted(row.userId) && (row.spentCents !== 0 || (byUser.get(row.userId) ?? 0) !== 0))
      .map((row) => ({
        key: String(row.userId ?? 'shared'),
        name: row.userId === null ? SHARED : row.label,
        href: transactionsHref({ range, person: row.userId ?? 'unattributed' }, { kind: 'filter' }),
        cents: row.spentCents,
        priorCents: byUser.get(row.userId) ?? 0,
      }));
    return { rows, hasPrior: before.some((row) => row.spentCents !== 0), prior };
  }

  const before = known ? categoryBreakdown({ ...prior, attributedUserId: scope, rollup: true }, viewer) : [];
  const byCategory = new Map(before.map((row) => [row.categoryId, row.spentCents]));
  const rows: Line[] = categoryBreakdown({ ...window, attributedUserId: scope, rollup: true }, viewer).map((row) => ({
    key: String(row.categoryId ?? 'none'),
    name: row.categoryId === null ? NO_CATEGORY : row.categoryName,
    href: transactionsHref(linkScope, { kind: 'category', categoryId: row.categoryId, exact: row.direct }),
    cents: row.spentCents,
    priorCents: byCategory.get(row.categoryId) ?? 0,
  }));
  return { rows, hasPrior: before.length > 0, prior };
}

function change(cents: number, priorCents: number): string {
  if (priorCents === 0) return cents === 0 ? '—' : 'New';
  const pct = Math.round(((cents - priorCents) / priorCents) * 100);
  return pct === 0 ? 'Same' : `${pct > 0 ? '+' : '−'}${Math.abs(pct)}%`;
}

export function Where({
  by,
  range,
  person,
  viewer,
  hrefFor,
}: {
  by: Grouping;
  range: ResolvedRange;
  person: string;
  viewer: Viewer;
  hrefFor: (by: Grouping) => string;
}) {
  const { rows, hasPrior, prior } = lines(by, range, person, viewer);
  const most = Math.max(0, ...rows.map((row) => row.cents));

  return (
    <Section
      title="Where the money went"
      action={
        <Tabs
          label="Group spending by"
          current={hrefFor(by)}
          items={[
            { href: hrefFor('category'), label: 'By category' },
            { href: hrefFor('merchant'), label: 'By store' },
            { href: hrefFor('person'), label: 'By person' },
          ]}
        />
      }
    >
      {rows.length === 0 ? (
        <Empty>Nothing spent from {spanLabel(range.from, range.to)}.</Empty>
      ) : (
        <>
          <FoldTable
            label={`Spending by ${NOUN[by].toLowerCase()}`}
            count={rows.length}
            head={
              <tr>
                <th scope="col" className={TH}>{NOUN[by]}</th>
                <th scope="col" className={TH_NUM}>Spent</th>
                {hasPrior ? (
                  <>
                    <th scope="col" className={TH_NUM}>Same period last year</th>
                    <th scope="col" className={`${TH_NUM} max-sm:hidden`}>Change</th>
                  </>
                ) : null}
              </tr>
            }
            rows={rows.map((row) => (
              <tr key={row.key}>
                <td className={TD_NAME}>
                  <Link href={row.href} className={LINK} title={row.name}>
                    <span className="truncate">{row.name}</span>
                  </Link>
                  {row.note ? <span className="block text-xs text-muted">{row.note}</span> : null}
                  <div className="pb-1">
                    <Bar value={Math.max(0, row.cents)} max={most} />
                  </div>
                </td>
                <td className={TD_NUM}>
                  <Money cents={row.cents} plain />
                </td>
                {hasPrior ? (
                  <>
                    <td className={`${TD_NUM} text-muted`}>
                      {row.priorCents === 0 ? '—' : <Money cents={row.priorCents} plain />}
                    </td>
                    <td className={`${TD} tabnum text-right text-muted max-sm:hidden`}>{change(row.cents, row.priorCents)}</td>
                  </>
                ) : null}
              </tr>
            ))}
          />
          {hasPrior ? (
            <p className="text-xs text-muted">
              Last year is {spanLabel(prior.from, prior.to)}.
            </p>
          ) : null}
        </>
      )}
    </Section>
  );
}
