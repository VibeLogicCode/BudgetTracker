import { asc, eq } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { billInstallments, transactions, warrantyItems } from '@/db/schema';
import { listAttributablePeople } from '@/lib/auth/users';
import { canActOnOwner, isSelfScoped, ownerScope, type Viewer } from '@/lib/auth/viewer';
import { listCategories } from '@/lib/categories';
import { billsFor } from '@/lib/bills-list';
import { defaultBoundsAround } from '@/lib/categorize/amount-bounds';
import { buildContext, type CategorizeContext } from '@/lib/categorize/engine';
import { categoryProblem, storeMemory } from '@/lib/categorize/next-time';
import { billMarkFor, householdRuleFor } from '@/lib/categorize/stores';
import { dayLabel, daysBetweenIso, todayIso } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { listLoanSummaries, visibleLoanLinksForTransactions, type LoanLink, type LoanSummary } from '@/lib/loans';
import { waitingAmong } from '@/lib/row-edits';
import { effectivePartPerson } from '@/lib/split-person';
import { sharesOf, splitsForTransactions } from '@/lib/splits';
import { displayNameOf, getTransaction, importedTransactionIds, listTransactions, type TransactionRow } from '@/lib/transactions';
import { isLoanRepayment } from '@/lib/warranty/constants';
import { unpaidInstallments } from '@/lib/warranty/installments';
import type { PanelData, PanelDue, PanelLink, PanelLoan, PanelPart, PanelStore } from './row-types';

/** How far from a bill's due date its payment is still offered. The nearest one always is. */
const DUE_WITHIN_DAYS = 45;

/** One transaction, whole, for whoever is looking; null when it is gone or is not theirs to open. */
export function panelData(rowId: number, viewer: Viewer, now: Date): PanelData | null {
  const own = ownerScope(viewer);
  if (getTransaction(rowId, viewer) === null) return null;
  // The list's own read: a self-only member gets their part of a shared charge, never the whole.
  const row = listTransactions({ id: rowId, pageSize: 1 }, viewer).rows[0];
  if (row === undefined) return null;

  const today = todayIso(now, readEnv().tz);
  const selfOnly = isSelfScoped(viewer);
  const ctx = buildContext();
  const waiting = waitingAmong([rowId]).has(rowId);
  const loanLinks = visibleLoanLinksForTransactions([rowId], viewer).get(rowId) ?? [];
  const parts = (splitsForTransactions([rowId]).get(rowId) ?? [])
    .filter((part) => own === null || effectivePartPerson(part, row.attributedUserId) === own)
    .map((part): PanelPart => ({ ...part, loan: part.loanItemId == null ? null : (loanLinks.find((link) => link.itemId === part.loanItemId)?.itemName ?? 'A loan') }));
  const shares = sharesOf([rowId], viewer).get(rowId) ?? { divided: false, restCents: null, partly: null };
  const imported = importedTransactionIds([rowId]).length > 0;
  const store = selfOnly || row.normalizedMerchant === '' ? null : storeOf(row.normalizedMerchant, ctx);
  // One walk for each loan, so it is read once and handed on.
  const loans = selfOnly ? [] : listLoanSummaries(today, viewer);
  const links = selfOnly ? [] : linksOf(row, loanLinks, loans, today);

  return {
    id: row.id,
    name: displayNameOf(row),
    bankText: row.rawDescription,
    renamed: row.displaySource === 'manual' || row.displaySource === 'rename',
    day: dayLabel(row.date, today),
    accountName: row.accountName,
    amountCents: row.amountCents,
    transfer: row.isTransfer,
    waiting,
    categoryId: row.categoryId,
    filedBy: selfOnly ? null : filedBy(row, waiting, shares.divided ? parts.length : 0, store, ctx),
    personId: row.attributedUserId,
    personName: row.attributedUserName,
    note: row.notes ?? '',
    parts,
    ...shares,
    store,
    bill: store === null ? null : billAnswer(row, links, today, viewer, ctx),
    about: defaultBoundsAround(row.amountCents),
    links,
    paysLoan: parts.length > 0 || row.isTransfer || hasOwnCategory(row) ? null : (links.find((link) => link.kind === 'loan')?.name ?? null),
    loans: loansFor(loanLinks, loans),
    dues: selfOnly || row.amountCents >= 0 ? [] : duesNear(row.date, today),
    // Archived ones too, so a purchase filed under one still says so.
    categories: listCategories({ includeArchived: true }).map(({ id, name, parentId, sortOrder, isArchived }) => ({
      id,
      name,
      parentId,
      sortOrder,
      isArchived,
    })),
    people: selfOnly ? [] : listAttributablePeople().map((person) => ({ id: person.id, name: person.name })),
    selfOnly,
    canDelete: !selfOnly && canActOnOwner(row.attributedUserId, viewer),
    imported,
  };
}

function storeOf(merchant: string, ctx: CategorizeContext): PanelStore | null {
  const memory = storeMemory([merchant], ctx).get(merchant);
  if (memory === undefined || memory.key === '') return null;
  const from = memory.switchedFrom;
  const category = from === null || categoryProblem(from) !== null ? undefined : listCategories().find((one) => one.id === from);
  return {
    key: memory.key,
    name: memory.name,
    merchant,
    nextTime: memory.nextTime,
    switchedFrom: category === undefined ? null : { id: category.id, name: category.name },
  };
}

/** Filed under a category, not only guessed at or waiting for somebody to look at a new store. */
function hasOwnCategory(row: TransactionRow): boolean {
  if (row.categoryId === null || row.source === 'bayes') return false;
  return getDb().select({ newStore: transactions.newStore }).from(transactions).where(eq(transactions.id, row.id)).get()?.newStore === false;
}

/** Asked of money spent at a store, unless this purchase already pays a bill or loan that was typed in. */
function billAnswer(row: TransactionRow, links: readonly PanelLink[], today: string, viewer: Viewer, ctx: CategorizeContext): PanelData['bill'] {
  if (row.isTransfer || row.amountCents >= 0 || links.length > 0) return null;
  const merchant = row.normalizedMerchant;
  if (billsFor({ today, ownerUserId: null, viewer }).paysTypedBill({ id: row.id, merchant })) return null;
  return billMarkFor(merchant, ctx) ?? 'unset';
}

function filedBy(row: TransactionRow, waiting: boolean, partCount: number, store: PanelStore | null, ctx: CategorizeContext): string | null {
  if (waiting) return 'Waiting in Review';
  if (partCount > 0) return `Split into ${partCount} parts`;
  if (row.isTransfer || row.categoryId === null) return null;
  if (row.source === 'manual') return 'Filed by hand';
  if (row.source !== 'rule') return 'Filed on the app’s own suggestion';
  return householdRuleFor(row.normalizedMerchant, row.amountCents, ctx) === null
    ? 'Filed from the built-in store list'
    : `Filed by what was set for ${store?.name ?? 'this store'}`;
}

/** The loans it can be part of: every one with a balance, and the ones it is on already. */
function loansFor(links: readonly LoanLink[], loans: readonly LoanSummary[]): PanelLoan[] {
  return loans
    .filter((loan) => loan.currentBalanceCents !== null || links.some((link) => link.itemId === loan.itemId))
    .map((loan) => ({ id: loan.itemId, name: loan.name, direction: loan.loanDirection, owingCents: loan.owingTodayCents }));
}

/** What was owed before this link paid some of it back. */
function owedBefore(link: LoanLink, amountCents: number, loan: LoanSummary | undefined): number | null {
  if (loan === undefined || loan.owingTodayCents === null || !isLoanRepayment(loan.loanDirection, amountCents)) return null;
  const owed = loan.owingTodayCents + link.appliedCents;
  return owed > 0 && owed < Math.abs(amountCents) ? owed : null;
}

function linksOf({ id: rowId, amountCents }: TransactionRow, loanLinks: readonly LoanLink[], loans: readonly LoanSummary[], today: string): PanelLink[] {
  const onLoans = loanLinks.map(
    (link): PanelLink => ({
      kind: 'loan',
      itemId: link.itemId,
      name: link.itemName,
      detail: null,
      cents: link.amountCents,
      owedCents: owedBefore(link, amountCents, loans.find((loan) => loan.itemId === link.itemId)),
    }),
  );
  const bills = getDb()
    .select({ itemId: warrantyItems.id, name: warrantyItems.name, dueDate: billInstallments.dueDate })
    .from(billInstallments)
    .innerJoin(warrantyItems, eq(warrantyItems.id, billInstallments.itemId))
    .where(eq(billInstallments.paidTxnId, rowId))
    .orderBy(asc(billInstallments.id))
    .all()
    .map(
      (bill): PanelLink => ({
        kind: 'bill',
        itemId: bill.itemId,
        name: bill.name,
        detail: `due ${dayLabel(bill.dueDate, today)}`,
        cents: Math.abs(amountCents),
        owedCents: null,
      }),
    );
  return [...onLoans, ...bills];
}

/** The unpaid bills this purchase could be: every one due around its date, and the nearest of each bill. */
function duesNear(date: string, today: string): PanelDue[] {
  const byItem = new Map<number, { due: PanelDue; days: number; name: string; dueDate: string }[]>();
  for (const row of unpaidInstallments({ today, windowEnd: '9999-12-31', includeOverdue: true })) {
    const list = byItem.get(row.itemId) ?? [];
    list.push({
      due: { installmentId: row.installmentId, itemId: row.itemId, label: `${row.itemName}, due ${dayLabel(row.dueDate, today)}` },
      days: Math.abs(daysBetweenIso(row.dueDate, date)),
      name: row.itemName,
      dueDate: row.dueDate,
    });
    byItem.set(row.itemId, list);
  }
  return [...byItem.values()]
    .flatMap((list) => {
      const nearest = list.reduce((best, one) => (one.days < best.days ? one : best));
      return list.filter((one) => one === nearest || one.days <= DUE_WITHIN_DAYS);
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.dueDate.localeCompare(b.dueDate))
    .map((one) => one.due);
}
