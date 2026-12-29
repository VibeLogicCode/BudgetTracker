import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { billInstallments, loanPayments, transactions, warrantyItems, warrantyItemTypes } from '@/db/schema';
import { listAccounts } from '@/lib/accounts';
import { ownerScope, type Viewer } from '@/lib/auth/viewer';
import { withinRecordedAmountBand } from '@/lib/categorize/amount-bounds';
import { buildContext } from '@/lib/categorize/engine';
import { storeName } from '@/lib/categorize/stores';
import { addDaysIso, addMonths, addMonthsClamped, daysBetweenIso, monthEnd, monthOf, monthsBetween, todayIso } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { sumCents } from '@/lib/money';
import { PLACES } from '@/lib/places';
import { samePrice } from '@/lib/predict/anomalies';
import {
  CREEP_MONTHLY_GAP_MAX_DAYS,
  CREEP_MONTHLY_GAP_MIN_DAYS,
  CREEP_YEARLY_GAP_MAX_DAYS,
  CREEP_YEARLY_GAP_MIN_DAYS,
  RECURRING_LATE_GRACE_DAYS,
  SAME_BILL_DAYS,
} from '@/lib/predict/constants';
import { divRound, medianCents } from '@/lib/predict/stats';
import { chargeHistory, type ChargeHistory, type PaidCharge, type RepeatingCharge } from '@/lib/recurring';
import { soleOwnerClause } from '@/lib/splits';
import { notEnded } from '@/lib/warranty/expiry-sql';

/**
 * Every bill in one list. Three things are bills: what a person typed (a subscription or contract
 * with an amount, a bill with due dates), the payment on a loan the household owes, and a charge
 * the transactions show coming back that nobody has to mark (src/lib/recurring.ts). One bill is one
 * row: a typed bill takes the charges that pay it, and those are not found a second time.
 *
 * What is still due this month is read here and nowhere else, so Home's figure and the list agree.
 */

export interface BillRow {
  /** `item:N`, `found:MERCHANT` or `installment:N`; an upcoming row adds its date. Unique in its list. */
  id: string;
  source: 'typed' | 'found';
  itemId: number | null;
  /** The bank's text the mark buttons post; null on a typed bill. */
  merchant: string | null;
  name: string;
  payee: string | null;
  amountCents: number;
  cadence: 'monthly' | 'yearly' | 'once';
  /** The next date still to be paid. In the past when it is late. */
  nextDate: string | null;
  /** The old price, while the newest charge is the first at a new one. */
  priceFromCents: number | null;
  /** The day a subscription or contract ends, when it has one. */
  cancelBy: string | null;
  /** This month's payment is in. */
  paid: boolean;
  href: string | null;
}

export interface BillsOverview {
  /** Charges that come back but vary, or come once a year: is it a bill? Nothing here is counted. */
  ask: BillRow[];
  /** What is not paid yet, from overdue dates to thirty days ahead, by the month it falls in. */
  upcoming: { month: string; totalCents: number; rows: BillRow[] }[];
  everyMonth: BillRow[];
  /** A yearly bill counts a twelfth. */
  everyMonthCents: number;
}

/** One payment the bank has still to take this month. */
export interface PaymentToCome {
  itemId: number | null;
  /** The bill's newest payment so far. It says where the next one will be filed. */
  lastPaymentId: number | null;
  amountCents: number;
}

export interface BillsRead extends BillsOverview {
  /** Everything unpaid up to the end of this month, overdue included. */
  dueCents: number;
  /** Marked paid by hand this month, and not in the transactions yet. */
  markedPaidCents: number;
  /** The payments `dueCents` and `markedPaidCents` add up. */
  toCome: PaymentToCome[];
  /** The bills with due dates that are paid by moving money between accounts. */
  paidByTransfer: ReadonlySet<number>;
  /** Did this row pay one of these bills? Then it says nothing about everyday spending. */
  paysBill(row: { id: number; merchant: string; amountCents: number }): boolean;
  /** Is this row, or its store, already the payment of a bill or loan somebody typed in? */
  paysTypedBill(row: { id: number; merchant: string }): boolean;
  /** Counted charges whose newest one is the first at a new price, by the bank's text. */
  priceRises: { merchant: string; name: string; fromCents: number; toCents: number; cadence: 'monthly' | 'yearly' }[];
}

const UPCOMING_DAYS = 30;
/** An unpaid due date older than this was forgotten here, not at the bank. */
const OVERDUE_DAYS = 90;
/** How far ahead the next date of a yearly bill can be. */
const NEXT_DATE_DAYS = 400;
/** A yearly charge this close to its date paid it. */
const YEARLY_SLACK_DAYS = 45;
/** Two payments closer than this are not two months' payments. */
const SHORTEST_MONTH_DAYS = 20;
/** The bank's row for a due date lands from this long before it to this long after. */
const INSTALLMENT_EARLY_DAYS = 20;
const INSTALLMENT_LATE_DAYS = 60;
/** The bank's row for a payment marked by hand lands within this many days of the mark. */
const MARKED_PAID_DAYS = 14;
/** A store with more charges than this in the last SPARSE_DAYS sells more than the bill. */
const SPARSE_CHARGES = 4;
const SPARSE_DAYS = 90;
/** A loan payment under this share of the typed one is part of it: half a mortgage every two weeks. */
const PART_PAYMENT_SHARE = 0.75;

interface TypedItem {
  itemId: number;
  name: string;
  vendor: string | null;
  isLoan: boolean;
  cadence: 'monthly' | 'yearly';
  amountCents: number;
  /** The day it was bought or borrowed: it falls on that day of the month. */
  anchor: string;
  endsOn: string | null;
}

interface Installment {
  id: number;
  itemId: number;
  name: string;
  vendor: string | null;
  dueDate: string;
  amountCents: number;
  paidAt: string | null;
  paidTxnId: number | null;
  /** Of the linked row, when there is one. */
  paidTxnDate: string | null;
  paidTxnMerchant: string | null;
  paidByTransfer: boolean | null;
  unlinkedAt: string | null;
}

/** A bill that repeats, with the charges that paid it. */
interface RepeatingBill {
  row: Omit<BillRow, 'nextDate' | 'paid'>;
  charges: PaidCharge[];
  anchor: string | null;
  endsOn: string | null;
  /** Set when it charges every so many days rather than on a day of the month. */
  everyDays: number | null;
  /** The typed amount is paid in parts through the month. */
  inParts: boolean;
  /** Its payments are transfers, which are not spending, so it is never "still due" out of income. */
  outsideSpending: boolean;
}

interface Expected {
  date: string;
  amountCents: number;
}

/** Subscriptions, contracts and owed loans with an amount and a cycle that have not ended. */
function typedItems(today: string, scope: number | null): TypedItem[] {
  const clauses = [
    inArray(warrantyItemTypes.kind, ['subscription', 'contract', 'loan']),
    isNotNull(warrantyItems.billingCycle),
    gt(warrantyItems.billingAmountCents, 0),
    eq(warrantyItems.loanDirection, 'owed'),
    or(isNull(warrantyItems.currentBalanceCents), gt(warrantyItems.currentBalanceCents, 0)),
    notEnded(today),
  ];
  if (scope !== null) clauses.push(eq(warrantyItems.ownerUserId, scope));
  return getDb()
    .select({
      itemId: warrantyItems.id,
      name: warrantyItems.name,
      vendor: warrantyItems.vendor,
      kind: warrantyItemTypes.kind,
      cycle: warrantyItems.billingCycle,
      amountCents: warrantyItems.billingAmountCents,
      anchor: warrantyItems.purchaseDate,
      endsOn: warrantyItems.expiryDate,
    })
    .from(warrantyItems)
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(and(...clauses))
    .orderBy(warrantyItems.id)
    .all()
    .map(({ kind, cycle, amountCents, ...item }) => ({
      ...item,
      isLoan: kind === 'loan',
      cadence: cycle === 'monthly' ? ('monthly' as const) : ('yearly' as const),
      amountCents: amountCents as number,
    }));
}

function installmentsOf(today: string, scope: number | null): Installment[] {
  const clauses = [eq(warrantyItemTypes.kind, 'bill'), gte(billInstallments.dueDate, addDaysIso(today, -NEXT_DATE_DAYS))];
  if (scope !== null) clauses.push(eq(warrantyItems.ownerUserId, scope));
  return getDb()
    .select({
      id: billInstallments.id,
      itemId: warrantyItems.id,
      name: warrantyItems.name,
      vendor: warrantyItems.vendor,
      dueDate: billInstallments.dueDate,
      amountCents: billInstallments.amountCents,
      paidAt: billInstallments.paidAt,
      paidTxnId: billInstallments.paidTxnId,
      paidTxnDate: transactions.date,
      paidTxnMerchant: transactions.normalizedMerchant,
      paidByTransfer: transactions.isTransfer,
      unlinkedAt: billInstallments.unlinkedAt,
    })
    .from(billInstallments)
    .innerJoin(warrantyItems, eq(warrantyItems.id, billInstallments.itemId))
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .leftJoin(transactions, eq(transactions.id, billInstallments.paidTxnId))
    .where(and(...clauses))
    .orderBy(billInstallments.dueDate, billInstallments.id)
    .all();
}

interface LoanPaymentRow extends PaidCharge {
  itemId: number;
  isTransfer: boolean;
}

/** Rows already tied to an item. They pay that item and nothing else. */
function linkedRows(since: string): { loan: LoanPaymentRow[]; installmentTxnIds: Set<number> } {
  const db = getDb();
  const loan = db
    .select({
      id: transactions.id,
      itemId: loanPayments.itemId,
      date: transactions.date,
      merchant: transactions.normalizedMerchant,
      amountCents: loanPayments.amountCents,
      accountId: transactions.accountId,
      isTransfer: transactions.isTransfer,
    })
    .from(loanPayments)
    .innerJoin(transactions, eq(transactions.id, loanPayments.txnId))
    .where(and(gte(transactions.date, since)))
    .orderBy(desc(transactions.date), desc(transactions.id))
    .all()
    .reverse();
  const installmentTxnIds = new Set(
    db
      .select({ id: billInstallments.paidTxnId })
      .from(billInstallments)
      .where(isNotNull(billInstallments.paidTxnId))
      .all()
      .map((row) => row.id as number),
  );
  return { loan, installmentTxnIds };
}

/** Money out filed as a transfer, by the bank's text. The charge history holds spending only. */
function transfersOut(since: string, viewer: Viewer): Map<string, PaidCharge[]> {
  const own = ownerScope(viewer);
  const clauses = [eq(transactions.isTransfer, true), lt(transactions.amountCents, 0), gte(transactions.date, since)];
  if (own !== null) clauses.push(soleOwnerClause(own));
  const out = new Map<string, PaidCharge[]>();
  const rows = getDb()
    .select({
      id: transactions.id,
      date: transactions.date,
      merchant: transactions.normalizedMerchant,
      amountCents: transactions.amountCents,
      accountId: transactions.accountId,
    })
    .from(transactions)
    .where(and(...clauses))
    .orderBy(asc(transactions.date), asc(transactions.id))
    .all();
  for (const row of rows) {
    const known = out.get(row.merchant) ?? [];
    known.push({ ...row, amountCents: Math.abs(row.amountCents) });
    out.set(row.merchant, known);
  }
  return out;
}

/** Said of any card's bill, so they do not say which card. */
const CARD_BILL_WORDS = ['BILL', 'PAYMENT', 'PAYMENTS', 'STATEMENT', 'BALANCE', 'MONTHLY', 'MY', 'THE', 'CREDIT', 'CARD'];
const CARD_NETWORKS = ['VISA', 'MASTERCARD', 'AMEX'];

/** The words that tell one card from another, and whether the text says it is a card at all. */
function cardName(text: string): { words: string[]; saysCard: boolean } {
  const all = text.toUpperCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '' && !/^\d+$/.test(word));
  return {
    words: all.filter((word) => !CARD_BILL_WORDS.includes(word)),
    saysCard: all.includes('CARD') || CARD_NETWORKS.some((network) => all.includes(network)),
  };
}

/**
 * Is this the bill of a card whose purchases are in the app? Its name or payee has to say so. The
 * bank's name alone does not, since its other accounts have bills too, and a fee is money spent
 * whoever charges it.
 */
function ownCardBills(viewer: Viewer): (bill: { name: string; vendor: string | null }) => boolean {
  const cards = listAccounts({}, viewer)
    .filter((account) => account.type === 'credit')
    .map((account) => ({ ...cardName(account.name), bank: cardName(account.institution).words }));
  const isCard = (text: string): boolean => {
    const { words, saysCard } = cardName(text);
    return cards.some((card) => {
      const within = (names: readonly string[]) => words.every((word) => names.includes(word));
      if (saysCard) return words.length === 0 ? card.words.length === 0 : within([...card.words, ...card.bank]);
      return words.length > 0 && !card.saysCard && within(card.words) && card.words.every((word) => words.includes(word)) && !within(card.bank);
    });
  };
  return ({ name, vendor }) => !/\b(fees?|insurance)\b/i.test(name) && (isCard(name) || (vendor !== null && isCard(vendor)));
}

const dayOf = (date: string): number => Number(date.slice(8, 10));

/** Days apart on the calendar's wheel: the 31st and the 1st are one apart. */
function dayGap(a: number, b: number): number {
  const gap = Math.abs(a - b);
  return Math.min(gap, 31 - gap);
}

function onDay(month: string, day: number): string {
  return `${month}-${String(Math.min(day, dayOf(monthEnd(month)))).padStart(2, '0')}`;
}

/**
 * The day of the month a bill falls on: the one its last six charges sit closest around. The typed
 * day stands while the charges agree with it, so a weekend does not move the bill.
 */
function usualDay(charges: readonly PaidCharge[], anchor: string | null): number | null {
  const typed = anchor === null ? null : dayOf(anchor);
  const days = charges.slice(-6).map((charge) => dayOf(charge.date));
  if (days.length === 0) return typed;
  const spread = (day: number) => days.reduce((sum, other) => sum + dayGap(day, other), 0);
  const seen = days.reduce((best, day) => (spread(day) <= spread(best) ? day : best));
  return typed !== null && dayGap(typed, seen) <= SAME_BILL_DAYS ? typed : seen;
}

/** The month a payment is for: rent due on the 1st and paid on the 30th is for the month after. */
function monthPaidFor(date: string, day: number): string {
  const own = monthOf(date);
  return [own, addMonths(own, -1), addMonths(own, 1)].reduce((best, month) =>
    Math.abs(daysBetweenIso(onDay(month, day), date)) < Math.abs(daysBetweenIso(onDay(best, day), date)) ? month : best,
  );
}

/** The last month these charges paid for. An extra payment days after the last one pays no new month. */
function paidThrough(charges: readonly PaidCharge[], day: number): string | null {
  let through: string | null = null;
  let from: string | null = null;
  for (const { date } of charges) {
    const month = monthPaidFor(date, day);
    if (through !== null && from !== null && (month <= through || daysBetweenIso(from, date) < SHORTEST_MONTH_DAYS)) continue;
    through = month;
    from = date;
  }
  return through;
}

/** The dates a bill is still to be paid on, oldest first, to `through`. */
function expectedDates(bill: RepeatingBill, input: { today: string; through: string; history: ChargeHistory }): Expected[] {
  const { today, through, history } = input;
  const month = monthOf(today);
  const last = bill.charges[bill.charges.length - 1];
  const news = history.newsThrough(last?.accountId ?? null);
  const amountCents = bill.row.amountCents;

  /** Past its date and not in: due while the bank's news has not run a week past it. */
  const stillExpected = (date: string): boolean => {
    if (date >= today) return true;
    if (monthOf(date) === month) return news === null || daysBetweenIso(date, news) <= RECURRING_LATE_GRACE_DAYS;
    // From last month only when it is days late and the bank has shown it is not there.
    return last !== undefined && daysBetweenIso(date, today) <= RECURRING_LATE_GRACE_DAYS && news !== null && news >= date;
  };
  const wanted = (date: string): boolean =>
    date <= through &&
    monthOf(date) >= addMonths(month, -1) &&
    (bill.anchor === null || date >= bill.anchor) &&
    (bill.endsOn === null || date <= bill.endsOn) &&
    stillExpected(date);
  const out: string[] = [];

  if (bill.row.cadence === 'once') return [];
  if (bill.everyDays !== null && last !== undefined) {
    for (let date = addDaysIso(last.date, bill.everyDays); date <= through; date = addDaysIso(date, bill.everyDays)) {
      if (wanted(date)) out.push(date);
    }
  } else if (bill.row.cadence === 'yearly') {
    const base = bill.anchor ?? (last?.date as string);
    const first = Math.floor(monthsBetween(monthOf(base), month) / 12) - 1;
    for (let years = Math.max(first, bill.anchor === null ? 1 : 0); ; years += 1) {
      const date = addMonthsClamped(base, years * 12);
      if (date > through) break;
      const paid = bill.charges.some((charge) => Math.abs(daysBetweenIso(charge.date, date)) <= YEARLY_SLACK_DAYS);
      if (!paid && wanted(date)) out.push(date);
    }
  } else {
    const day = usualDay(bill.charges, bill.anchor);
    if (day === null) return [];
    if (bill.inParts) {
      const paidCents = sumCents(bill.charges.filter((charge) => monthOf(charge.date) === month).map((charge) => charge.amountCents));
      const rest = Math.max(0, amountCents - paidCents);
      const date = onDay(month, day) >= today ? onDay(month, day) : monthEnd(month);
      const next = onDay(addMonths(month, 1), day);
      return [...(rest > 0 ? [{ date, amountCents: rest }] : []), { date: next, amountCents }].filter((row) => row.date <= through);
    }
    const paid = paidThrough(bill.charges, day);
    for (let at = addMonths(month, -1); onDay(at, day) <= through; at = addMonths(at, 1)) {
      if ((paid === null || at > paid) && wanted(onDay(at, day))) out.push(onDay(at, day));
    }
  }
  return out.map((date) => ({ date, amountCents }));
}

/** Pairs each bill with the charge closest to its amount, each used once. */
function pairByAmount(
  items: readonly TypedItem[],
  charges: readonly RepeatingCharge[],
  allowed: (item: TypedItem, charge: RepeatingCharge) => boolean,
): Map<number, RepeatingCharge> {
  const pairs = items.flatMap((item) =>
    charges
      .filter((charge) => charge.row.cadence === item.cadence && allowed(item, charge))
      .map((charge) => ({ item, charge, off: Math.abs((charge.row.typicalCents ?? charge.row.lastAmountCents) - item.amountCents) })),
  );
  pairs.sort((a, b) => a.off - b.off || a.item.itemId - b.item.itemId);
  const out = new Map<number, RepeatingCharge>();
  const used = new Set<string>();
  for (const { item, charge } of pairs) {
    if (out.has(item.itemId) || used.has(charge.row.merchant)) continue;
    out.set(item.itemId, charge);
    used.add(charge.row.merchant);
  }
  return out;
}

/** The charges that make up a found rhythm, with any dated ahead of today. */
function runOf(charge: RepeatingCharge, today: string): PaidCharge[] {
  const past = charge.charges.filter((row) => row.date <= today);
  return [...past.slice(-Math.max(1, charge.runLength)), ...charge.charges.filter((row) => row.date > today)];
}

function everyDaysOf(charge: RepeatingCharge | undefined): number | null {
  if (charge === undefined || charge.row.cadence !== 'monthly' || charge.gapDays === null) return null;
  // Four weeks: only February makes a calendar month that short, and never twice.
  return charge.runLength >= 3 && charge.gapDays <= 28 ? Math.round(charge.gapDays) : null;
}

const itemHref = (itemId: number): string => `${PLACES.bills.href}/${itemId}`;

/** How a run of due dates repeats, when it does. */
function scheduleCadence(rows: readonly Installment[]): 'monthly' | 'yearly' | null {
  const gaps = rows.slice(1).map((row, index) => daysBetweenIso(rows[index].dueDate, row.dueDate));
  const gap = medianCents(gaps);
  if (gap === null) return null;
  if (gap >= CREEP_MONTHLY_GAP_MIN_DAYS && gap <= CREEP_MONTHLY_GAP_MAX_DAYS) return 'monthly';
  return gap >= CREEP_YEARLY_GAP_MIN_DAYS && gap <= CREEP_YEARLY_GAP_MAX_DAYS ? 'yearly' : null;
}

/**
 * The bills of the household, or of one person (`ownerUserId`; a self viewer's own scope always
 * wins). `today` decides the month.
 */
export function billsFor(input: { today: string; ownerUserId: number | null; viewer: Viewer }): BillsRead {
  const { today } = input;
  const month = monthOf(today);
  const tz = readEnv().tz;
  const scope = ownerScope(input.viewer) ?? input.ownerUserId;
  const history = chargeHistory(input);
  const names = buildContext();
  const items = typedItems(today, scope);
  const installments = installmentsOf(today, scope);
  const linked = linkedRows(addDaysIso(today, -NEXT_DATE_DAYS));
  const loanTxnIds = new Set(linked.loan.map((row) => row.id));
  /** Rows that have paid something here. One row pays one bill. */
  const used = new Set<number>(linked.installmentTxnIds);

  const since = addDaysIso(today, -NEXT_DATE_DAYS);
  const transfers = transfersOut(since, input.viewer);
  /** Payments that are not spending, so the bills they pay are never due out of income. */
  const transferIds = new Set([...[...transfers.values()].flat(), ...linked.loan.filter((row) => row.isTransfer)].map((row) => row.id));
  const isOwnCard = ownCardBills(input.viewer);
  const isCardItem = (item: TypedItem) => !item.isLoan && item.cadence === 'monthly' && isOwnCard(item);
  const sparseSince = addDaysIso(today, -SPARSE_DAYS);
  const sparse = (merchant: string): boolean =>
    (history.chargesByMerchant.get(merchant) ?? []).filter((row) => row.date >= sparseSince).length <= SPARSE_CHARGES;
  /**
   * Is this charge that bill's, given the store's name already fits? A transfer has to be its price:
   * savings moved at the same bank fit the name too.
   */
  const paysAmount = (row: Pick<PaidCharge, 'id' | 'merchant' | 'amountCents'>, amountCents: number, near: boolean): boolean =>
    row.amountCents === amountCents ||
    (samePrice(row.amountCents, amountCents) && (near || sparse(row.merchant))) ||
    (!transferIds.has(row.id) && sparse(row.merchant) && withinRecordedAmountBand(row.amountCents, amountCents));

  const billItems = new Map<number, Installment[]>();
  for (const row of installments) billItems.set(row.itemId, [...(billItems.get(row.itemId) ?? []), row]);
  /** A loan or plan typed without an amount: the charge says what it costs, the item says what it is. */
  const standInFor = ({ tracked }: RepeatingCharge['row']) =>
    tracked !== null && !items.some((typed) => typed.itemId === tracked.itemId) && !billItems.has(tracked.itemId) ? tracked : null;

  // Which charge that comes back is which typed bill: by name, then by the same amount on the same days.
  const running = history.repeating.filter((charge) => charge.running && charge.row.cadence !== null);
  const paired = pairByAmount(
    items,
    running,
    (item, charge) =>
      withinRecordedAmountBand(charge.row.typicalCents ?? charge.row.lastAmountCents, item.amountCents) &&
      history.itemCovers(item.itemId, charge.row.merchant),
  );
  const claimed = new Set([...paired.values()].map((charge) => charge.row.merchant));
  /** Monthly schedules no charge fits by name: the amount each asks for next, and the store already tied to it. */
  const unnamed: { itemId: number; amountCents: number; paidAt: string | null }[] = [];
  for (const [itemId, schedule] of billItems) {
    // A schedule that has run out no longer stands for the store's charges.
    const last = schedule[schedule.length - 1];
    const cadence = scheduleCadence(schedule);
    if (cadence !== 'yearly' && last.dueDate < addDaysIso(today, -YEARLY_SLACK_DAYS)) continue;
    let named = false;
    for (const { row } of history.repeating) {
      if (!history.itemCovers(itemId, row.merchant)) continue;
      const cents = row.typicalCents ?? row.lastAmountCents;
      if (!schedule.some((due) => withinRecordedAmountBand(cents, due.amountCents))) continue;
      claimed.add(row.merchant);
      named = true;
    }
    if (named || cadence !== 'monthly' || isOwnCard(last)) continue;
    const paidAt = schedule.findLast((due) => due.paidTxnMerchant !== null)?.paidTxnMerchant ?? null;
    unnamed.push({
      itemId,
      amountCents: (schedule.find((due) => due.paidAt === null) ?? last).amountCents,
      paidAt: paidAt === null ? null : history.readUnder(paidAt),
    });
  }
  const byAmount = pairByAmount(
    items.filter((item) => !paired.has(item.itemId) && !isCardItem(item)),
    running.filter((charge) => !claimed.has(charge.row.merchant)),
    (item, charge) => charge.row.typicalCents === item.amountCents && dayGap(dayOf(item.anchor), dayOf(charge.row.lastDate)) <= SAME_BILL_DAYS,
  );
  for (const [itemId, charge] of byAmount) {
    paired.set(itemId, charge);
    claimed.add(charge.row.merchant);
  }

  // The other stores a typed bill's name fits: the rows there that are its price pay it.
  const ownRun = new Set(running.map((charge) => charge.row.merchant));
  const paidBy = new Map<number, PaidCharge[]>(items.map((item) => [item.itemId, []]));
  for (const [merchant, charges] of [...[...history.chargesByMerchant].filter(([text]) => !ownRun.has(text)), ...transfers]) {
    const recent = charges.filter((row) => row.date >= since && !used.has(row.id) && !loanTxnIds.has(row.id));
    if (recent.length === 0) continue;
    const covering = items.filter((item) => history.itemCovers(item.itemId, merchant));
    if (covering.length === 0) continue;
    for (const row of recent) {
      const near = (item: TypedItem) => dayGap(dayOf(item.anchor), dayOf(row.date)) <= SAME_BILL_DAYS;
      const [best] = covering
        // A payment on a loan that is a transfer counts once it is tied to the loan.
        .filter((item) => !(item.isLoan && transferIds.has(row.id)) && paysAmount(row, item.amountCents, near(item)))
        .sort((a, b) => Math.abs(a.amountCents - row.amountCents) - Math.abs(b.amountCents - row.amountCents) || Number(near(b)) - Number(near(a)));
      if (best === undefined) continue;
      paidBy.get(best.itemId)?.push(row);
      used.add(row.id);
    }
  }

  // The only bill of an amount and the only charge of exactly that amount are one bill, whatever day was typed.
  const lone = <T extends { amountCents: number }>(all: readonly T[], amountCents: number): T | null => {
    const same = all.filter((one) => one.amountCents === amountCents);
    return same.length === 1 ? same[0] : null;
  };
  const unpaired = [
    ...items
      .filter(
        (item) =>
          item.cadence === 'monthly' &&
          !paired.has(item.itemId) &&
          !isCardItem(item) &&
          paidBy.get(item.itemId)?.length === 0 &&
          !linked.loan.some((row) => row.itemId === item.itemId),
      )
      .map(({ itemId, amountCents }) => ({ itemId, amountCents, paidAt: null })),
    ...unnamed,
  ];
  // Only charges that count: one that varies is a question, and one an item with no amount explains is that item's.
  const free = running
    .filter(({ row }) => !claimed.has(row.merchant) && row.tier !== 'looks' && row.cadence === 'monthly' && standInFor(row) === null)
    .map((charge) => ({ charge, amountCents: charge.row.typicalCents ?? charge.row.lastAmountCents }));
  const chargeOfSchedule = new Map<number, string>();
  for (const { itemId, amountCents, paidAt } of unpaired) {
    const match = lone(unpaired, amountCents) === null ? null : lone(free, amountCents);
    if (match === null || (paidAt !== null && paidAt !== match.charge.row.merchant)) continue;
    claimed.add(match.charge.row.merchant);
    if (billItems.has(itemId)) chargeOfSchedule.set(itemId, match.charge.row.merchant);
    else paired.set(itemId, match.charge);
  }
  for (const charge of paired.values()) runOf(charge, today).forEach((row) => used.add(row.id));

  // Due dates. The bank's row for one settles it, whether or not a person marked it paid.
  const settled = new Map<number, PaidCharge>();
  for (const [itemId, schedule] of billItems) {
    const open = schedule.filter((due) => due.paidTxnId === null && due.unlinkedAt === null);
    if (open.length === 0) continue;
    const own = chargeOfSchedule.get(itemId);
    const rows = [...history.chargesByMerchant, ...transfers]
      .filter(([merchant, charges]) => charges[charges.length - 1].date >= since && (merchant === own || history.itemCovers(itemId, merchant)))
      .flatMap(([, charges]) => charges)
      .filter((row) => row.date >= since && !used.has(row.id) && !loanTxnIds.has(row.id))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
    for (const row of rows) {
      // A charge known by its amount alone may fall on any day of the month it pays.
      const itsMonth = (due: Installment) => row.merchant === own && monthOf(due.dueDate) === monthOf(row.date);
      const [best] = open
        .filter((due) => {
          const after = daysBetweenIso(due.dueDate, row.date);
          const inTime = after >= -INSTALLMENT_EARLY_DAYS && after <= INSTALLMENT_LATE_DAYS;
          return !settled.has(due.id) && (inTime || itsMonth(due)) && paysAmount(row, due.amountCents, true);
        })
        .sort(
          (a, b) =>
            Number(itsMonth(b)) - Number(itsMonth(a)) || Math.abs(daysBetweenIso(a.dueDate, row.date)) - Math.abs(daysBetweenIso(b.dueDate, row.date)),
        );
      if (best === undefined) continue;
      settled.set(best.id, row);
      used.add(row.id);
    }
  }

  /** Bills with due dates that are paid by moving money: the last payment says, and before any the name does. */
  const movesMoney = new Set<number>();
  const newestPayment = new Map<number, number>();
  for (const [itemId, schedule] of billItems) {
    const payments = schedule.flatMap((due) => {
      const row = settled.get(due.id);
      if (row !== undefined) return [{ id: row.id, date: row.date, isTransfer: transferIds.has(row.id) }];
      return due.paidTxnId === null || due.paidTxnDate === null ? [] : [{ id: due.paidTxnId, date: due.paidTxnDate, isTransfer: due.paidByTransfer === true }];
    });
    const last = payments.reduce<(typeof payments)[number] | null>((newest, one) => (newest === null || one.date >= newest.date ? one : newest), null);
    if (last !== null) newestPayment.set(itemId, last.id);
    if (last === null ? scheduleCadence(schedule) !== 'yearly' && isOwnCard(schedule[0]) : last.isTransfer) movesMoney.add(itemId);
  }

  // Under a name nothing here knows, a row of exactly the amount at the right time is the payment.
  const unclaimed = (cents: number, from: string, to: string): PaidCharge | undefined => {
    for (const charges of history.chargesByMerchant.values()) {
      if (claimed.has(charges[0].merchant) || ownRun.has(charges[0].merchant)) continue;
      const hit = charges.find(
        (row) => row.amountCents === cents && row.date >= from && row.date <= to && !used.has(row.id) && !loanTxnIds.has(row.id),
      );
      if (hit !== undefined) return hit;
    }
    return undefined;
  };

  const stillDue: PaymentToCome[] = [];
  const markedPaid: PaymentToCome[] = [];
  const ofSchedule = ({ itemId, amountCents }: Installment): PaymentToCome => ({ itemId, lastPaymentId: newestPayment.get(itemId) ?? null, amountCents });
  for (const due of installments) {
    if (due.paidAt === null || due.paidTxnId !== null || settled.has(due.id) || movesMoney.has(due.itemId)) continue;
    const paidOn = todayIso(new Date(due.paidAt), tz);
    if (monthOf(paidOn) !== month) continue;
    const from = due.dueDate < paidOn ? due.dueDate : paidOn;
    const hit = unclaimed(due.amountCents, addDaysIso(from, -MARKED_PAID_DAYS), addDaysIso(paidOn, MARKED_PAID_DAYS));
    if (hit !== undefined) used.add(hit.id);
    else markedPaid.push(ofSchedule(due));
  }

  const bills: RepeatingBill[] = [];
  const priceRises: BillsRead['priceRises'] = [];
  const noteRise = (charge: RepeatingCharge | undefined, name: string) => {
    if (!charge?.row.priceRise || charge.row.cadence === null) return;
    priceRises.push({ merchant: charge.row.merchant, name, ...charge.row.priceRise, cadence: charge.row.cadence });
  };
  for (const item of items) {
    const charge = paired.get(item.itemId);
    const loanRows = item.isLoan ? linked.loan.filter((row) => row.itemId === item.itemId) : [];
    const own = charge === undefined ? (paidBy.get(item.itemId) ?? []) : runOf(charge, today);
    const byId = new Map<number, PaidCharge>([...own, ...loanRows].map((row) => [row.id, row]));
    let charges = [...byId.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
    if (charges.length === 0) {
      const at = item.cadence === 'monthly' ? onDay(month, dayOf(item.anchor)) : addMonthsClamped(item.anchor, 12 * Math.round(monthsBetween(monthOf(item.anchor), month) / 12));
      const hit = at < item.anchor ? undefined : unclaimed(item.amountCents, addDaysIso(at, -SAME_BILL_DAYS), addDaysIso(at, SAME_BILL_DAYS));
      if (hit !== undefined) {
        charges = [hit];
        used.add(hit.id);
      }
    }
    noteRise(charge, item.name);
    const lastPayment = loanRows[loanRows.length - 1] ?? charges[charges.length - 1];
    const inParts =
      item.isLoan && item.cadence === 'monthly' && loanRows.length > 0 && loanRows.slice(-3).every((row) => row.amountCents < item.amountCents * PART_PAYMENT_SHARE);
    // What the bank takes every month is what the bill costs, whatever was typed when it was added.
    const steadyCents = charge?.steady && !inParts ? charge.row.typicalCents : null;
    bills.push({
      row: {
        id: `item:${item.itemId}`,
        source: 'typed',
        itemId: item.itemId,
        merchant: null,
        name: item.name,
        payee: item.vendor,
        amountCents: steadyCents ?? item.amountCents,
        cadence: item.cadence,
        priceFromCents: charge?.row.priceRise?.fromCents ?? null,
        cancelBy: item.isLoan ? null : item.endsOn,
        href: itemHref(item.itemId),
      },
      charges,
      anchor: item.anchor,
      endsOn: item.endsOn,
      everyDays: inParts ? null : everyDaysOf(charge),
      inParts,
      outsideSpending: lastPayment === undefined ? isCardItem(item) : transferIds.has(lastPayment.id),
    });
  }

  const found = (charge: RepeatingCharge): RepeatingBill => {
    const { row } = charge;
    const store = storeName(row.merchant, names);
    const item = standInFor(row);
    return {
      row: {
        id: `found:${row.merchant}`,
        source: 'found',
        itemId: item?.itemId ?? null,
        merchant: row.merchant,
        name: item?.itemName ?? store,
        payee: item === null ? null : store,
        amountCents: row.typicalCents ?? row.lastAmountCents,
        cadence: row.cadence ?? 'once',
        priceFromCents: row.priceRise?.fromCents ?? null,
        cancelBy: null,
        href: item === null ? null : itemHref(item.itemId),
      },
      charges: runOf(charge, today),
      anchor: null,
      endsOn: null,
      everyDays: everyDaysOf(charge),
      inParts: false,
      outsideSpending: false,
    };
  };
  const asks: RepeatingBill[] = [];
  const counted: RepeatingCharge[] = [];
  for (const charge of history.repeating) {
    if (!charge.running || claimed.has(charge.row.merchant)) continue;
    // A marked store with no rhythm, at a typed bill's own store, is that bill.
    if (charge.row.cadence === null && items.some((item) => history.itemCovers(item.itemId, charge.row.merchant))) continue;
    if (charge.row.tier !== 'looks') {
      const bill = found(charge);
      bills.push(bill);
      counted.push(charge);
      noteRise(charge, bill.row.name);
      continue;
    }
    // The question names the last amount; nothing is counted until it is answered.
    const ask = found(charge);
    asks.push({ ...ask, row: { ...ask.row, amountCents: charge.row.lastAmountCents } });
  }

  const horizon = addDaysIso(today, UPCOMING_DAYS);
  const upcoming: BillRow[] = [];
  const everyMonth: BillRow[] = [];
  const finish = (bill: RepeatingBill): BillRow => {
    const expected = expectedDates(bill, { today, through: addDaysIso(today, NEXT_DATE_DAYS), history });
    const inMonth = expected.some((next) => monthOf(next.date) <= month);
    const last = bill.charges[bill.charges.length - 1];
    const day = usualDay(bill.charges, bill.anchor);
    const paidFor = last === undefined || day === null ? null : monthPaidFor(last.date, day);
    return {
      ...bill.row,
      nextDate: expected[0]?.date ?? null,
      paid: !inMonth && last !== undefined && (monthOf(last.date) === month || (bill.row.cadence === 'monthly' && paidFor !== null && paidFor >= month)),
    };
  };
  for (const bill of bills) {
    const row = finish(bill);
    everyMonth.push(row);
    for (const next of expectedDates(bill, { today, through: horizon, history })) {
      upcoming.push({ ...row, id: `${row.id}@${next.date}`, nextDate: next.date, amountCents: next.amountCents, paid: false });
      if (monthOf(next.date) > month || bill.outsideSpending) continue;
      stillDue.push({ itemId: row.itemId, lastPaymentId: bill.charges[bill.charges.length - 1]?.id ?? null, amountCents: next.amountCents });
    }
  }

  const oldest = addDaysIso(today, -OVERDUE_DAYS);
  for (const [itemId, schedule] of billItems) {
    const cadence = scheduleCadence(schedule);
    const isPaid = (due: Installment) => due.paidAt !== null || settled.has(due.id);
    const base = {
      source: 'typed' as const,
      itemId,
      merchant: null,
      name: schedule[0].name,
      payee: schedule[0].vendor,
      priceFromCents: null,
      cancelBy: null,
      href: itemHref(itemId),
    };
    for (const due of schedule) {
      if (isPaid(due) || due.dueDate < oldest || due.dueDate > horizon) continue;
      upcoming.push({ ...base, id: `installment:${due.id}`, amountCents: due.amountCents, cadence: cadence ?? 'once', nextDate: due.dueDate, paid: false });
      if (monthOf(due.dueDate) <= month && !movesMoney.has(itemId)) stillDue.push(ofSchedule(due));
    }
    const next = schedule.find((due) => !isPaid(due) && due.dueDate >= oldest);
    if (cadence === null || next === undefined) continue;
    const thisMonth = schedule.filter((due) => monthOf(due.dueDate) === month);
    everyMonth.push({
      ...base,
      id: `item:${itemId}`,
      amountCents: next.amountCents,
      cadence,
      nextDate: next.dueDate,
      paid: thisMonth.length > 0 && thisMonth.every(isPaid),
    });
  }

  // A store that charges on a bill's rhythm sells nothing else. At any other the price tells the bill from the shopping.
  const billStores = new Set(
    [...paired.values(), ...counted].filter(({ row }) => row.cadence !== null).map(({ row }) => row.merchant).concat([...chargeOfSchedule.values()]),
  );
  const paidRows = new Set([...used, ...linked.loan.filter((row) => items.some((item) => item.itemId === row.itemId)).map((row) => row.id)]);
  const schedulesAt = new Map<string, Installment[]>();
  const paysBill: BillsRead['paysBill'] = (row) => {
    if (paidRows.has(row.id) || billStores.has(history.readUnder(row.merchant))) return true;
    let schedules = schedulesAt.get(row.merchant);
    if (schedules === undefined) {
      schedules = [...billItems].flatMap(([itemId, schedule]) => (history.itemCovers(itemId, row.merchant) ? schedule : []));
      schedulesAt.set(row.merchant, schedules);
    }
    return schedules.some((due) => paysAmount({ ...row, amountCents: Math.abs(row.amountCents) }, due.amountCents, true));
  };

  const byName = (a: BillRow, b: BillRow) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  upcoming.sort((a, b) => ((a.nextDate as string) < (b.nextDate as string) ? -1 : (a.nextDate as string) > (b.nextDate as string) ? 1 : b.amountCents - a.amountCents || byName(a, b)));
  everyMonth.sort((a, b) => b.amountCents - a.amountCents || byName(a, b));
  const blocks = new Map<string, BillRow[]>();
  for (const row of upcoming) {
    const key = monthOf(row.nextDate as string);
    blocks.set(key, [...(blocks.get(key) ?? []), row]);
  }

  return {
    ask: asks.map(finish).sort((a, b) => b.amountCents - a.amountCents || byName(a, b)),
    upcoming: [...blocks].map(([key, rows]) => ({ month: key, totalCents: sumCents(rows.map((row) => row.amountCents)), rows })),
    everyMonth,
    // A bill with no rhythm of its own has no monthly figure to add.
    everyMonthCents: sumCents(everyMonth.map((row) => (row.cadence === 'monthly' ? row.amountCents : row.cadence === 'yearly' ? divRound(row.amountCents, 12) : 0))),
    dueCents: sumCents(stillDue.map((payment) => payment.amountCents)),
    markedPaidCents: sumCents(markedPaid.map((payment) => payment.amountCents)),
    toCome: [...stillDue, ...markedPaid],
    paidByTransfer: movesMoney,
    paysBill,
    paysTypedBill: (row) => paidRows.has(row.id) || claimed.has(history.readUnder(row.merchant)),
    priceRises,
  };
}

export function billsOverview(input: { today: string; viewer: Viewer }): BillsOverview {
  const { ask, upcoming, everyMonth, everyMonthCents } = billsFor({ ...input, ownerUserId: null });
  return { ask, upcoming, everyMonth, everyMonthCents };
}
