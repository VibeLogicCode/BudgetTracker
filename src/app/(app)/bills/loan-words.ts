import { addDaysIso, dayLabel, monthLabel, monthOf, monthStart } from '@/lib/dates';
import type { DayFigure, LookedBack, PaymentPreview } from '@/lib/loans';
import { LEDGER_ROW_WORDS } from '@/lib/loans/basis-labels';
import type { InterestBasis } from '@/lib/loans/interest';
import type { LedgerMonth, LoanHistory } from '@/lib/loans/ledger';
import type { LoanLine } from '@/lib/loans/lines';
import { formatCents } from '@/lib/money';
import { loanTransactionName, type LoanDirection } from '@/lib/warranty/constants';
import { rateWords, yearlyRateWords } from './words';

/** Everything a loan's page says about a figure, as sentences. All of it is worked out in src/lib/loans. */

export const money = (cents: number) => formatCents(cents).replace('-', '−');
export const signedMoney = (cents: number) => (cents > 0 ? `+${formatCents(cents)}` : money(cents));

export const lineTitle = (line: LoanLine, direction: LoanDirection): string => LEDGER_ROW_WORDS[direction][line.kind];

/** The second line, small: what somebody would ask about it next. */
export function lineNote(
  line: LoanLine,
  { direction, name, firstBalanceOn, today }: { direction: LoanDirection; name: string; firstBalanceOn: string | null; today: string },
): string | null {
  if (line.state === 'inside') return `Already in the balance of ${dayLabel(firstBalanceOn ?? line.date, today)}`;
  if (line.state === 'ahead') return `Counts from ${dayLabel(line.date, today)}`;
  const change = line.changeCents ?? 0;
  if (line.kind === 'checked') return change === 0 ? 'The app had the same' : `${money(Math.abs(change))} ${change > 0 ? 'more' : 'less'} than the app had`;
  if (line.kind === 'interest') return chargeNote(line.detail, today);
  if (line.kind === 'opening') return line.check?.note ?? null;

  const { payment } = line;
  const size = Math.abs(payment?.amountCents ?? change);
  if (line.state === 'counted' && line.kind === 'payment' && Math.abs(change) < size) return `${money(Math.abs(change))} of the ${money(size)}, which was all that was owed`;
  if (line.interestCents > 0) return splitWords(Math.abs(change), line.interestCents);
  if (payment === undefined) return null;
  const whole = Math.abs(payment.wholeCents);
  return [
    // The name the app gave it says nothing that the line above does not.
    payment.typed || payment.merchant === loanTransactionName(direction, name, payment.amountCents) ? null : payment.merchant,
    payment.accountName,
    whole === size ? null : `part of ${money(whole)}`,
  ]
    .filter((part) => part !== null)
    .join(', ');
}

function splitWords(cents: number, interestCents: number): string {
  if (interestCents === 0) return `${money(cents)} off the loan`;
  return cents === interestCents ? 'All of it is interest' : `${money(interestCents)} interest, ${money(cents - interestCents)} off the loan`;
}

const daysWords = (days: number) => `${days} ${days === 1 ? 'day' : 'days'}`;

/** "6%", or "1% a month" for the one kind of rate that is not a year's. */
const shortRate = (rateBps: number, basis: InterestBasis | undefined) => (basis === 'per_month' ? yearlyRateWords(rateBps, basis) : rateWords(rateBps));

function chargeNote(detail: LoanLine['detail'], today: string): string | null {
  if (detail?.rateBps === undefined) return null;
  const rate = shortRate(detail.rateBps, detail.basis);
  // The days before it had another rate, or none, so how many there were would not explain the sum.
  if (detail.rateFrom !== undefined) return `At ${rate} from ${dayLabel(detail.rateFrom, today)}`;
  return detail.daysCounted === undefined ? `At ${rate}` : `${daysWords(detail.daysCounted)} at ${rate}`;
}

/** Enough to check a charge by hand, or null on a line that is not one. */
export function lineWorking(line: LoanLine): string | null {
  const { detail } = line;
  if (line.kind !== 'interest' || detail?.rateBps === undefined || detail.basis === undefined) return null;
  const { basis, daysCounted = 0, cycleDays = 0, averageDailyBalanceCents: average, carriedCents = 0, settledCents = 0 } = detail;
  const change = line.changeCents ?? 0;
  const before = (line.balanceCents ?? 0) - change;
  const on = average === undefined ? '' : ` on ${average === before ? '' : 'an average of '}${money(average)}`;
  const part = daysCounted === cycleDays || daysCounted === 0 ? '' : `, for ${daysCounted} of the month’s ${cycleDays} days`;
  const rate = rateWords(detail.rateBps);
  const how: Record<InterestBasis, string> = {
    none: '',
    apr_daily: `Worked out daily${on}.${daysCounted === 0 ? '' : ` That is about ${perDay(change / daysCounted)} a day.`}`,
    apr_monthly: `A twelfth of ${rate}${on}${part}.`,
    apr_semiannual: `A month of ${rate}, compounded twice a year${on === '' ? '' : `,${on}`}${part}.`,
    per_month: `${rate}${on}${part}.`,
    simple_on_principal: `A twelfth of ${rate} on the original amount${part}.`,
  };
  return [
    how[basis],
    carriedCents === 0 ? '' : `${money(carriedCents)} of it had built up before the balance was checked.`,
    settledCents === 0 ? '' : `Another ${money(settledCents)} was covered by a payment before.`,
  ]
    .filter((sentence) => sentence !== '')
    .join(' ');
}

const perDay = (cents: number) => (cents < 100 ? `${Math.round(cents)} ${Math.round(cents) === 1 ? 'cent' : 'cents'}` : money(Math.round(cents)));

/** "November" for a whole one, or the two days it runs between. */
export function periodLabel({ from, to, open }: Pick<LedgerMonth, 'from' | 'to' | 'open'>, today: string): string {
  if (open) return `${dayLabel(from, today)} to today`;
  const month = monthOf(from);
  if (from === monthStart(month) && to.endsWith('-01') && monthOf(addDaysIso(to, -1)) === month) {
    return from.slice(0, 4) === today.slice(0, 4) ? monthLabel(month).slice(0, -5) : monthLabel(month);
  }
  return `${dayLabel(from, today)} to ${dayLabel(to, today)}`;
}

/** Under the big figure: what is in it, when interest joins it, and the rate. */
export function nowWords({ history, rateBps, basis, today }: { history: LoanHistory; rateBps: number | null; basis: InterestBasis | null; today: string }): string {
  if (history.owingCents === 0) return 'Paid off.';
  const charges = rateBps !== null && rateBps > 0 && basis !== null && basis !== 'none';
  const sentences: string[] = [];
  // Never more than a month off, so its year would only be read twice.
  const next = dayLabel(history.nextPostingDate, history.nextPostingDate);
  if (history.accruedCents > 0) {
    sentences.push(`${money(history.postedBalanceCents)}, plus ${money(history.accruedCents)} interest ${sinceWords(history, today)}. It is added on ${next}.`);
  } else if (charges) sentences.push(`Interest is added on ${next}.`);
  if (charges) sentences.push(`The rate is ${yearlyRateWords(rateBps, basis)}.`);
  else if (basis === 'none') sentences.push('No interest.');
  return sentences.join(' ');
}

/** The first day of the interest that is still building up: of the month, of the last balance, or of the rate. */
function sinceWords(history: LoanHistory, today: string): string {
  const detail = history.rows.at(-1)?.detail;
  const from =
    detail?.rateFrom ?? (detail?.carriedCents !== undefined || detail?.daysCounted === undefined ? (history.months.at(-1)?.from ?? today) : addDaysIso(today, -detail.daysCounted));
  return from === monthStart(monthOf(today)) ? 'so far this month' : `since ${dayLabel(from, today)}`;
}

export interface BoxWords {
  title: string;
  note: string | null;
}

/** What a payment would do, before it is saved. */
export function previewWords(
  preview: PaymentPreview,
  { amountCents, isPayment, date, today }: { amountCents: number; isPayment: boolean; date: string; today: string },
): BoxWords {
  const { appliedCents, interestCents, owingCents, insideBalanceOf } = preview;
  if (insideBalanceOf !== null) return { title: 'What is owed stays the same.', note: `It is already in the balance of ${dayLabel(insideBalanceOf, today)}.` };
  if (!isPayment) return { title: `That makes it ${money(owingCents)}.`, note: null };
  if (appliedCents === 0) return { title: `Nothing was owed on ${dayLabel(date, today)}.`, note: 'So nothing comes off.' };
  const split =
    interestCents === 0
      ? 'All of it comes off the loan.'
      : interestCents === appliedCents
        ? 'All of it is interest.'
        : `${money(appliedCents - interestCents)} off the loan and ${money(interestCents)} interest.`;
  const over = amountCents - appliedCents;
  const words = over > 0 && interestCents === 0 ? `${money(appliedCents)} comes off the loan.` : split;
  return {
    title: owingCents === 0 ? 'This pays off the loan.' : `That leaves ${money(owingCents)}.`,
    note: over > 0 ? `${words} The other ${money(over)} is more than was owed.` : words,
  };
}

/** What looking back for past payments did. Money that goes out adds to a loan the household gave. */
export function lookedBackWords({ linked, appliedCents, inBalance }: LookedBack, direction: LoanDirection): string {
  if (linked === 0) return 'Nothing from the last 12 months was found.';
  const owed = direction === 'owed';
  const what = `${linked} past ${owed ? 'payment' : 'transaction'}${linked === 1 ? '' : 's'} linked`;
  if (inBalance === linked) return `${what}. The balance has ${linked === 1 ? 'it' : 'them'} already.`;
  const had = inBalance === 0 ? '' : ` ${inBalance} ${inBalance === 1 ? 'was' : 'were'} in it already.`;
  return `${what}, ${money(Math.abs(appliedCents))} ${owed ? 'taken off' : 'added to'} the balance.${had}`;
}

/** What a balance would do, held against what the app has for that day. */
export function checkWords({
  typedCents,
  figure,
  leavesOutInterest,
  date,
  today,
}: {
  typedCents: number | null;
  figure: DayFigure;
  /** The balance is without the interest so far, so that is not what it is held against. */
  leavesOutInterest: boolean;
  date: string;
  today: string;
}): BoxWords {
  const day = dayLabel(date, today);
  const newer = figure.newerOn === null ? null : `What is owed today still counts from the balance of ${dayLabel(figure.newerOn, today)}.`;
  if (figure.owingCents === null) {
    return newer === null
      ? { title: 'This is the first balance.', note: `The loan counts from it. Payments before ${day} are taken as already in it.` }
      : { title: `The app has nothing for ${day}.`, note: newer };
  }
  const without = leavesOutInterest && figure.accruedCents > 0;
  const had = without ? figure.owingCents - figure.accruedCents : figure.owingCents;
  const title = `The app has ${money(had)} for ${day}${without ? `, without ${money(figure.accruedCents)} interest so far` : ''}.`;
  if (typedCents === null) return { title, note: null };
  const gap = typedCents - had;
  return {
    title,
    note: [
      gap === 0 ? 'That is the same.' : `${money(Math.abs(gap))} ${gap > 0 ? 'more' : 'less'} goes in as one line.`,
      newer ?? (gap === 0 ? null : 'Everything before it stays.'),
      figure.hasBalance ? 'It takes the place of the balance already there for that day.' : null,
    ]
      .filter((sentence) => sentence !== null)
      .join(' '),
  };
}
