import Link from 'next/link';
import type { ReactNode } from 'react';
import { Bar } from '@/components/ui/Bar';
import { buttonClass } from '@/components/ui/Button';
import type { BillRow } from '@/lib/bills-list';
import type { BudgetRow } from '@/lib/budgets';
import { dayLabel } from '@/lib/dates';
import { formatCents } from '@/lib/money';
import { PLACES } from '@/lib/places';
import type { AccountBalance } from './accounts';
import { dollars } from './words';

const ROW = 'flex min-h-12 items-center gap-3.5 border-t border-line py-2.5 first:border-t-0';

/** One part of Home: a heading, one way to the whole of it, and its lines. No box round it. */
export function HomeBlock({ id, title, link, children }: { id: string; title: string; link?: { label: string; name?: string; href: string }; children: ReactNode }) {
  return (
    <section aria-labelledby={`home-${id}`} data-home={id} className="flex min-w-0 flex-col gap-2.5">
      <header className="flex items-baseline gap-3">
        <h2 id={`home-${id}`} className="mr-auto text-lg font-bold text-ink">
          {title}
        </h2>
        {link === undefined ? null : (
          <Link href={link.href} aria-label={link.name} className={buttonClass('text', 'sm', '-mr-2')}>
            {link.label}
          </Link>
        )}
      </header>
      {children}
    </section>
  );
}

export function Quiet({ children }: { children: ReactNode }) {
  return <p className="border-y border-line py-3.5 text-md text-muted">{children}</p>;
}

/** Budget lines in the order they need looking at: most over first, then the least left, then what is used up exactly. */
export function worstFirst(lines: readonly BudgetRow[]): BudgetRow[] {
  const over = (line: BudgetRow) => line.spentCents - (line.limitCents ?? 0);
  // Spent to the cent is a fixed cost that has been paid, not a warning.
  const rank = (line: BudgetRow) => (over(line) > 0 ? 0 : over(line) === 0 ? 2 : 1);
  const share = (line: BudgetRow) => line.spentCents / (line.limitCents || 1);
  return [...lines].sort((a, b) => rank(a) - rank(b) || (rank(a) === 0 ? over(b) - over(a) : share(b) - share(a)) || a.categoryName.localeCompare(b.categoryName));
}

export function BudgetLines({ lines, hrefFor }: { lines: readonly BudgetRow[]; hrefFor: (line: BudgetRow) => string }) {
  return (
    <ul className="border-y border-line">
      {lines.map((line) => {
        const limit = line.limitCents ?? 0;
        const over = line.spentCents > limit;
        return (
          <li key={line.categoryId} className="border-t border-line first:border-t-0">
            <Link href={hrefFor(line)} className="grid min-h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-1.5 py-2.5 hover:bg-surface-2 sm:grid-cols-[minmax(0,8.5rem)_minmax(0,1fr)_6rem]">
              <span className="truncate font-semibold text-ink" title={line.categoryName}>
                {line.categoryName}
              </span>
              <span className={`tabnum text-right text-sm sm:order-last ${over ? 'font-semibold text-negative' : 'text-muted'}`}>
                {over ? `${dollars(line.spentCents - limit)} over` : `${dollars(limit - line.spentCents)} left`}
              </span>
              <span className="max-sm:col-span-2">
                <Bar value={line.spentCents} max={limit} />
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

export function ComingUp({ rows, today }: { rows: readonly BillRow[]; today: string }) {
  if (rows.length === 0) return <Quiet>Nothing in the next 30 days</Quiet>;
  return (
    <ul className="border-y border-line">
      {rows.map((row) => {
        const date = row.nextDate as string;
        const name = <span className="block truncate font-semibold text-ink">{row.name}</span>;
        return (
          <li key={row.id} className={ROW}>
            <span className={`tabnum w-13 shrink-0 text-sm ${date < today ? 'font-semibold text-negative' : 'text-muted'}`}>
              {dayLabel(date, date)}
              {date < today ? <span className="sr-only">, late</span> : null}
            </span>
            <span className="min-w-0 flex-1">
              {row.href === null ? (
                name
              ) : (
                <Link href={row.href} className="underline-offset-3 hover:underline">
                  {name}
                </Link>
              )}
            </span>
            <span className="tabnum shrink-0 text-right text-ink">{formatCents(row.amountCents)}</span>
          </li>
        );
      })}
    </ul>
  );
}

const FACTS = 'grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 text-md';

export function AccountLines({ accounts, today }: { accounts: readonly AccountBalance[]; today: string }) {
  const newest = accounts.reduce((latest, account) => (account.asOf > latest ? account.asOf : latest), '');
  return (
    <>
      <dl className={FACTS}>
        {accounts.map((account) => (
          <div key={account.id} className="contents">
            <dt className="min-w-0 break-words text-muted">
              {account.name}
              {/* Only a balance older than the others says its own date. */}
              {account.asOf === newest ? null : <span className="block text-xs">{dayLabel(account.asOf, today)}</span>}
            </dt>
            <dd className="tabnum text-right font-semibold text-ink">{dollars(account.balanceCents)}</dd>
          </div>
        ))}
      </dl>
      <p className="text-sm text-muted">As of {dayLabel(newest, today)}</p>
    </>
  );
}

export function GoalLines({ goals }: { goals: readonly { id: number; name: string; percent: number }[] }) {
  return (
    <ul className="flex flex-col gap-3">
      {goals.map((goal) => (
        <li key={goal.id}>
          <span className="flex items-baseline gap-3 pb-1.5 text-md">
            <span className="min-w-0 flex-1 truncate text-ink" title={goal.name}>
              {goal.name}
            </span>
            <span className="tabnum shrink-0 text-muted">{goal.percent}%</span>
          </span>
          <Bar value={goal.percent} max={100} tone="savings" />
        </li>
      ))}
    </ul>
  );
}

export function Owed({ cents }: { cents: number }) {
  return (
    <dl className={FACTS}>
      <dt className="text-muted">We owe</dt>
      <dd className="tabnum text-right font-semibold text-ink">{dollars(cents)}</dd>
    </dl>
  );
}

export const ALL_ACCOUNTS = { label: 'Open', name: 'Open accounts', href: PLACES.accounts.href };
