import { and, eq, gt, lt } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { transactions, warrantyItems, warrantyItemTypes } from '@/db/schema';
import { isSelfScoped, type Viewer } from '@/lib/auth/viewer';
import { backupHealth } from '@/lib/backup';
import { billsFor, type BillsRead } from '@/lib/bills-list';
import { buildContext } from '@/lib/categorize/engine';
import { storeName } from '@/lib/categorize/stores';
import { addDaysIso, addMonthsClamped, dayLabel, localDateOf, todayIso } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { quietAccounts } from '@/lib/import/quiet-accounts';
import { householdInsights } from '@/lib/insights';
import { formatCents } from '@/lib/money';
import { getUserSettings } from '@/lib/notify/config';
import { onboardingSteps } from '@/lib/onboarding';
import { PLACES } from '@/lib/places';

/** One thing that needs a person, with the one button that deals with it. */
export interface TodoLine {
  id: string;
  kind: 'review' | 'switched' | 'import' | 'bill' | 'price' | 'duplicate' | 'unusual' | 'loan-balance' | 'backup' | 'setup';
  text: string;
  sub: string | null;
  /**
   * `mark-paid`: key is the installment's id. `dismiss`: key is the finding's own
   * (src/lib/insight-dismissals.ts), and clearing it clears it for the household.
   */
  action: { label: string; href: string } | { label: string; act: 'mark-paid' | 'dismiss'; key: string };
}

const MOST_LINES = 5;
/** Price rises, double charges and odd ones together: more than this is a report, not a to-do list. */
const MOST_FINDINGS = 3;
const BILL_SOON_DAYS = 7;
const BACKUP_OLD_DAYS = 7;
const LOAN_BALANCE_MONTHS = 3;

/**
 * Home's To do, most pressing first, five lines at most: Review, stores that now ask, bills to pay,
 * statements to import, price rises, double or odd charges, loan balances, backups, setup. Empty is
 * the normal state. A self-only member has none of these to do.
 */
export function homeTodo(input: {
  viewer: Viewer;
  now: Date;
  reviewCount: number;
  switched: { name: string }[];
  /** The household's bills today, when the page has already read them. */
  bills?: BillsRead;
}): TodoLine[] {
  const { viewer, now } = input;
  if (isSelfScoped(viewer)) return [];
  const tz = readEnv().tz;
  const today = todayIso(now, tz);
  const bills = input.bills ?? billsFor({ today, ownerUserId: null, viewer });
  const admin = viewer.role === 'admin';
  return [
    ...reviewLine(input.reviewCount),
    ...switchedLine(input.switched),
    ...billLines(bills, today),
    ...importLine(viewer, now, tz, today),
    ...findingLines(bills, viewer, today),
    ...loanLines(today, tz),
    ...(admin ? backupLine(now, tz, today) : []),
    ...setupLine(admin),
  ].slice(0, MOST_LINES);
}

function reviewLine(count: number): TodoLine[] {
  if (count <= 0) return [];
  return [
    {
      id: 'review',
      kind: 'review',
      text: count === 1 ? '1 transaction to review' : `${count} transactions to review`,
      sub: 'New stores, stores that ask, and suggestions',
      action: { label: 'Review', href: PLACES.review.href },
    },
  ];
}

function switchedLine(switched: { name: string }[]): TodoLine[] {
  if (switched.length === 0) return [];
  const one = switched.length === 1;
  return [
    {
      id: 'switched',
      kind: 'switched',
      text: one ? `${switched[0].name} now asks each time` : `${switched.length} stores now ask each time`,
      sub: one ? 'You filed its purchases under more than one category.' : 'You filed their purchases under more than one category.',
      action: { label: one ? 'See it' : 'See them', href: PLACES.rules.href },
    },
  ];
}

/** Dated bills only: a subscription charges itself, so there is nothing to mark. */
function billLines(bills: BillsRead, today: string): TodoLine[] {
  const soon = addDaysIso(today, BILL_SOON_DAYS);
  return bills.upcoming
    .flatMap((block) => block.rows)
    .filter((row) => row.id.startsWith('installment:') && row.nextDate !== null && row.nextDate <= soon)
    .map((row) => {
      const key = row.id.slice('installment:'.length);
      const date = row.nextDate as string;
      return {
        id: `bill:${key}`,
        kind: 'bill' as const,
        text: `${row.name}, ${formatCents(row.amountCents)}`,
        sub: date === today ? 'Due today' : `${date < today ? 'Was due' : 'Due'} ${dayLabel(date, today)}`,
        action: { label: 'Mark paid', act: 'mark-paid' as const, key },
      };
    });
}

function importLine(viewer: Viewer, now: Date, tz: string, today: string): TodoLine[] {
  const quiet = quietAccounts({ now, tz, householdWeeks: getUserSettings(viewer.id).staleImportWeeks });
  if (quiet.length === 0) return [];
  const names = quiet.length > 3 ? `${quiet.length} accounts` : quiet.map((row) => row.name).join(', ').replace(/, ([^,]*)$/, ' and $1');
  return [
    {
      id: 'import',
      kind: 'import',
      text: `Time to import ${names}`,
      sub: `Nothing since ${dayLabel(quiet[0].lastImportIso, today)}`,
      action: { label: 'Import', href: PLACES.import.href },
    },
  ];
}

/** Price rises on charges the bills count, then double charges and odd ones. Anything cleared stays cleared. */
function findingLines(bills: BillsRead, viewer: Viewer, today: string): TodoLine[] {
  const findings = householdInsights({ today, viewer, limit: null });
  if (findings.length === 0) return [];
  const names = buildContext();
  const prices = findings.flatMap((finding): TodoLine[] => {
    const rise = finding.kind === 'creep' ? bills.priceRises.find((row) => row.merchant === finding.merchant) : undefined;
    if (rise === undefined) return [];
    return [
      {
        id: finding.key,
        kind: 'price',
        text: `${rise.name} went up`,
        sub: `From ${formatCents(rise.fromCents)} to ${formatCents(rise.toCents)} a ${rise.cadence === 'yearly' ? 'year' : 'month'}`,
        action: { label: 'OK', act: 'dismiss', key: finding.key },
      },
    ];
  });
  const priced = new Set(findings.filter((finding) => finding.kind === 'creep').map((finding) => finding.transactionId));
  const odd = findings.flatMap((finding): TodoLine[] => {
    const name = storeName(finding.merchant, names);
    const amount = formatCents(Math.abs(finding.amountCents));
    const on = dayLabel(finding.date, today);
    const action = { label: 'OK', act: 'dismiss' as const, key: finding.key };
    if (finding.kind === 'duplicate') {
      return [{ id: finding.key, kind: 'duplicate', text: `${name}, charged twice?`, sub: `${amount} twice, the last on ${on}`, action }];
    }
    // A price rise is already its own line.
    if (finding.kind !== 'unusual' || priced.has(finding.transactionId)) return [];
    return [{ id: finding.key, kind: 'unusual', text: `${name}, ${amount}`, sub: `More than usual, on ${on}`, action }];
  });
  return [...prices, ...odd].slice(0, MOST_FINDINGS);
}

function loanLines(today: string, tz: string): TodoLine[] {
  const since = addMonthsClamped(today, -LOAN_BALANCE_MONTHS);
  return getDb()
    .select({ id: warrantyItems.id, name: warrantyItems.name, typedAt: warrantyItems.balanceUpdatedAt })
    .from(warrantyItems)
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(and(eq(warrantyItemTypes.kind, 'loan'), gt(warrantyItems.currentBalanceCents, 0), lt(warrantyItems.balanceUpdatedAt, today)))
    .orderBy(warrantyItems.balanceUpdatedAt, warrantyItems.id)
    .all()
    .map((row) => ({ ...row, typedOn: localDateOf(row.typedAt as string, tz) }))
    .filter((row) => row.typedOn < since)
    .map((row) => ({
      id: `loan:${row.id}`,
      kind: 'loan-balance' as const,
      text: `Check the balance of ${row.name}`,
      sub: `Last updated ${dayLabel(row.typedOn, today)}`,
      action: { label: 'Update', href: `${PLACES.bills.href}/${row.id}` },
    }));
}

function backupLine(now: Date, tz: string, today: string): TodoLine[] {
  const health = backupHealth(now);
  const last = health.lastBackupAt === null ? null : dayLabel(localDateOf(health.lastBackupAt, tz), today);
  const days = health.ageHours === null ? 0 : Math.floor(health.ageHours / 24);
  const action = { label: 'Open', href: PLACES.backups.href };
  if (health.state === 'failed') {
    const sub = last === null ? 'There is no good one yet' : `The last good one is from ${last}`;
    return [{ id: 'backup', kind: 'backup', text: 'The last backup failed', sub, action }];
  }
  if (days <= BACKUP_OLD_DAYS) return [];
  return [{ id: 'backup', kind: 'backup', text: `No backup for ${days} days`, sub: `The last one is from ${last}`, action }];
}

/** One step at a time: an account first, because every statement goes into one. */
function setupLine(admin: boolean): TodoLine[] {
  const [step] = onboardingSteps();
  if (step?.key === 'account') {
    if (!admin) return [];
    return [
      {
        id: 'setup:account',
        kind: 'setup',
        text: 'Add your first account',
        sub: 'Every statement goes into one',
        action: { label: 'Add account', href: PLACES.accounts.href },
      },
    ];
  }
  if (step?.key !== 'import') return [];
  // Purchases typed in by hand are a way to use the app, not a step left undone.
  if (getDb().select({ id: transactions.id }).from(transactions).limit(1).get() !== undefined) return [];
  return [
    {
      id: 'setup:import',
      kind: 'setup',
      text: 'Add your first statement',
      sub: 'Download it from your bank and drop it in',
      action: { label: 'Import', href: PLACES.import.href },
    },
  ];
}
