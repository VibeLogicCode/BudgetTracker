import Link from 'next/link';
import { NetWorthChart } from '@/components/charts/lazy';
import { Money } from '@/components/ui/Money';
import type { Viewer } from '@/lib/auth/viewer';
import { monthLabel } from '@/lib/dates';
import { debtOverTime, listLoanRows } from '@/lib/loans';
import { formatCents } from '@/lib/money';
import { netWorthOverTime, type NetWorthPoint } from '@/lib/networth';
import { STALE_SNAPSHOT_DAYS } from '@/lib/networth-constants';
import { PLACES } from '@/lib/places';
import { FoldTable } from './fold-table';
import { Empty, Section, shortMonth, TD, TD_NUM, TH, TH_NUM } from './section';

const MONTHS = 24;

/** What the latest figure leaves out or takes on trust, or null when it covers everything. */
export function accountsNote(missing: number, stale: number): string | null {
  const parts: string[] = [];
  if (missing > 0) parts.push(missing === 1 ? '1 account has no balance yet' : `${missing} accounts have no balance yet`);
  if (stale > 0) {
    parts.push(
      `${stale === 1 ? '1 account has' : `${stale} accounts have`} not reported a balance in over ${STALE_SNAPSHOT_DAYS} days`,
    );
  }
  if (parts.length === 0) return null;
  return `${parts.join(', and ')}. Update ${missing + stale === 1 ? 'it' : 'them'} in Settings, under Accounts.`;
}

function headline(points: NetWorthPoint[]): string {
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const moved = last.netCents - first.netCents;
  if (points.length === 1 || moved === 0) return `Net worth is ${formatCents(last.netCents)}.`;
  return `Net worth is ${moved > 0 ? 'up' : 'down'} ${formatCents(Math.abs(moved))} since ${monthLabel(first.month)}.`;
}

/** The household's, whatever person is picked above: balances belong to accounts. Never for a self-only member. */
export function Worth({ today, viewer }: { today: string; viewer: Viewer }) {
  const debt = debtOverTime(MONTHS);
  const points = netWorthOverTime(MONTHS, { today, viewer, debtSeries: debt });
  const loans = listLoanRows(today, viewer);
  const hasLoans = loans.some((loan) => loan.currentBalanceCents !== null);
  const hasLent = loans.some((loan) => loan.loanDirection !== 'owed' && loan.currentBalanceCents !== null);

  const latest = points[points.length - 1] ?? null;
  const note = latest === null ? null : accountsNote(latest.accountsMissing, latest.accountsStale);

  const net = new Map(points.map((point) => [point.month, point]));
  const owed = new Map(debt.map((point) => [point.month, point]));
  const months = [...new Set([...debt.map((p) => p.month), ...points.map((p) => p.month)])]
    .sort()
    .reverse()
    .filter((month) => net.has(month) || (hasLoans && ((owed.get(month)?.owedCents ?? null) !== null || (owed.get(month)?.lentCents ?? null) !== null)));

  const amount = (cents: number | null | undefined) =>
    cents === null || cents === undefined ? <span className="text-muted">—</span> : <Money cents={cents} plain />;

  return (
    <Section title="Net worth and debt">
      {latest === null ? (
        <Empty>
          No account balances recorded yet.{' '}
          {viewer.role === 'admin' ? (
            <Link href={PLACES.accounts.href} className="text-accent-text underline">
              Record a balance
            </Link>
          ) : (
            'An admin records them in Settings.'
          )}
        </Empty>
      ) : (
        <>
          <p className="text-sm text-ink">
            {headline(points)} We own {formatCents(latest.assetsCents)} and owe {formatCents(latest.debtsCents)}.
          </p>
          <div aria-hidden="true">
            <NetWorthChart data={points} />
          </div>
          {note ? <p className="text-sm text-muted">{note}</p> : null}
        </>
      )}

      {months.length > 0 ? (
        <>
          <FoldTable
            label="Net worth and debt, month by month"
            count={months.length}
            scroll
            head={
              <tr>
                <th scope="col" className={TH}>Month</th>
                <th scope="col" className={TH_NUM}>Net worth</th>
                <th scope="col" className={TH_NUM}>We own</th>
                <th scope="col" className={TH_NUM}>We owe</th>
                {hasLoans ? <th scope="col" className={TH_NUM}>Owed on loans</th> : null}
                {hasLent ? <th scope="col" className={TH_NUM}>Lent out</th> : null}
              </tr>
            }
            rows={months.map((month) => (
              <tr key={month}>
                <th scope="row" className={`${TD} text-left font-normal whitespace-nowrap`}>{shortMonth(month, true)}</th>
                <td className={TD_NUM}>{amount(net.get(month)?.netCents)}</td>
                <td className={TD_NUM}>{amount(net.get(month)?.assetsCents)}</td>
                <td className={TD_NUM}>{amount(net.get(month)?.debtsCents)}</td>
                {hasLoans ? <td className={TD_NUM}>{amount(owed.get(month)?.owedCents)}</td> : null}
                {hasLent ? <td className={TD_NUM}>{amount(owed.get(month)?.lentCents)}</td> : null}
              </tr>
            ))}
          />
          {hasLoans ? (
            <p className="text-xs text-muted">
              A loan’s line starts at its first recorded balance and is worked back from the payments linked since.
            </p>
          ) : null}
        </>
      ) : null}
    </Section>
  );
}
