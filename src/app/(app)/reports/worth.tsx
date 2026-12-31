import Link from 'next/link';
import { NetWorthChart } from '@/components/charts/lazy';
import { Money } from '@/components/ui/Money';
import type { Viewer } from '@/lib/auth/viewer';
import { monthLabel } from '@/lib/dates';
import { debtOverTime, listLoanRows, loansKnownFrom } from '@/lib/loans';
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

/**
 * How net worth moved, measured only over months that count the same things as the newest one. A loan
 * or an account whose balance starts partway is missing from every month before it, and the step where
 * it arrives is not money lost.
 */
export function headline(points: NetWorthPoint[], loansFrom: string | null): string {
  const last = points[points.length - 1]!;
  let from = points.length - 1;
  while (from > 0) {
    const before = points[from - 1]!;
    if (before.accountsMissing !== last.accountsMissing || (loansFrom !== null && before.month < loansFrom)) break;
    from -= 1;
  }
  const first = points[from]!;
  const moved = last.netCents - first.netCents;
  if (first === last || moved === 0) return `Net worth is ${figure(last.netCents)}.`;
  return `Net worth is ${figure(last.netCents)}, ${moved > 0 ? 'up' : 'down'} ${figure(Math.abs(moved))} since ${monthLabel(first.month)}.`;
}

const figure = (cents: number) => formatCents(cents).replace('-', '−');

/** The household's, whatever person is picked above: balances belong to accounts. Never for a self-only member. */
export function Worth({ today, viewer }: { today: string; viewer: Viewer }) {
  const debt = debtOverTime(MONTHS);
  const points = netWorthOverTime(MONTHS, { today, viewer, debtSeries: debt });
  const loans = listLoanRows(today, viewer);
  const hasLoans = loans.some((loan) => loan.currentBalanceCents !== null);
  const hasLent = loans.some((loan) => loan.loanDirection !== 'owed' && loan.currentBalanceCents !== null);

  const latest = points[points.length - 1] ?? null;
  const note = latest === null ? null : accountsNote(latest.accountsMissing, latest.accountsStale);

  const known = loansKnownFrom();
  const net = new Map(points.map((point) => [point.month, point]));
  const owed = new Map(debt.map((point) => [point.month, point]));
  /** Before it, every loan stands at a balance typed in later, which is no history. */
  const firstLoan = debt.find((point) => !point.flat && (point.owedCents ?? 0) + (point.lentCents ?? 0) > 0)?.month;
  const months = [...new Set([...debt.map((p) => p.month), ...points.map((p) => p.month)])]
    .sort()
    .reverse()
    .filter((month) => net.has(month) || (firstLoan !== undefined && month >= firstLoan));
  // Beside what is on loans, a phone has no room for these two. The latest of both is said above.
  const wide = hasLoans ? 'max-sm:hidden' : '';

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
            {headline(points, known)} We own {figure(latest.assetsCents)} and owe {figure(latest.debtsCents)}.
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
                <th scope="col" className={`${TH_NUM} ${wide}`}>We own</th>
                <th scope="col" className={`${TH_NUM} ${wide}`}>We owe</th>
                {hasLoans ? <th scope="col" className={TH_NUM}>Owed on loans</th> : null}
                {hasLent ? <th scope="col" className={TH_NUM}>Lent out</th> : null}
              </tr>
            }
            rows={months.map((month) => (
              <tr key={month}>
                <th scope="row" className={`${TD} text-left font-normal whitespace-nowrap`}>{shortMonth(month, true)}</th>
                <td className={TD_NUM}>{amount(net.get(month)?.netCents)}</td>
                <td className={`${TD_NUM} ${wide}`}>{amount(net.get(month)?.assetsCents)}</td>
                <td className={`${TD_NUM} ${wide}`}>{amount(net.get(month)?.debtsCents)}</td>
                {hasLoans ? <td className={TD_NUM}>{amount(owed.get(month)?.owedCents)}</td> : null}
                {hasLent ? <td className={TD_NUM}>{amount(owed.get(month)?.lentCents)}</td> : null}
              </tr>
            ))}
          />
          {known !== null && months.some((month) => owed.get(month)?.flat) ? (
            <p className="text-xs text-muted">Before {monthLabel(known)}, a loan counts at the first balance typed in for it.</p>
          ) : null}
        </>
      ) : null}
    </Section>
  );
}
