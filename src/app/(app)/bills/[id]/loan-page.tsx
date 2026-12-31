'use client';

import { Bar } from '@/components/ui/Bar';
import { DialogButton } from '@/components/ui/DialogButton';
import { Notice } from '@/components/ui/Notice';
import { ActionButton } from '@/components/ui/Said';
import { addMonthsClamped, dayLabel } from '@/lib/dates';
import { ownTypeName } from '@/lib/item-links';
import type { ItemLedgerRow, LoanAnchor, LoanDetail, LoanRule, UncountedPayments } from '@/lib/loans';
import { BASIS_LABELS } from '@/lib/loans/basis-labels';
import { postingDayFor, type RateInForce } from '@/lib/loans/ledger';
import { loanLines } from '@/lib/loans/lines';
import { formatCents } from '@/lib/money';
import { isLoanRepayment } from '@/lib/warranty/constants';
import type { WarrantyItemRow, WarrantyReceiptRow } from '@/lib/warranty/items';
import { money, nowWords } from '../loan-words';
import { saveLoanRuleAction } from '../item-actions';
import type { PayFrom } from '../mark-paid';
import { addedOn, factWords, payoffWords, rateWords, yearlyRateWords } from '../words';
import { CheckBalanceDialog } from './check-balance';
import { CountFrom } from './count-from';
import { Documents } from './documents';
import { EditItemDialog, type Person } from './edit-item';
import { History } from './history';
import { ItemHead } from './item-head';
import { LoanPaymentDialog } from './loan-payment';
import { AddNameButton, Matching, undoName, type AccountOption } from './matching';
import { Rates } from './rates';
import { Fact, Facts, Fold, Folds, Section } from './section';
import { SourceTransaction, type SourceTxn } from './source-transaction';

export interface LoanPageProps {
  item: WarrantyItemRow;
  detail: LoanDetail | null;
  payments: readonly ItemLedgerRow[];
  /** The balances that count, oldest first. */
  balances: readonly LoanAnchor[];
  rates: readonly RateInForce[];
  rules: readonly LoanRule[];
  /** Regular payments in the accounts that nobody has put on this loan. */
  uncounted: UncountedPayments | null;
  documents: readonly WarrantyReceiptRow[];
  people: Person[];
  accounts: readonly AccountOption[];
  from: PayFrom;
  source: SourceTxn;
  today: string;
}

export function LoanPage({ item, detail, payments, balances, rates, rules, uncounted, documents, people, accounts, from, source, today }: LoanPageProps) {
  const loan = detail?.summary ?? null;
  const history = detail?.history ?? null;
  const direction = item.loanDirection;
  const lent = direction === 'lent';
  const owing = loan?.owingTodayCents ?? item.currentBalanceCents;
  const fraction = loan?.payoffFraction ?? null;
  const words = factWords('loan', direction);
  const hasRate = item.interestRateBps !== null && item.interestRateBps > 0;
  const charges = hasRate && item.interestRateBasis !== null && item.interestRateBasis !== 'none';
  const lines = loanLines({ history, payments, checks: balances, today, isRepayment: (cents) => isLoanRepayment(direction, cents) });

  // Interest can only count from a balance, so that is the first day it could.
  const countedFrom = balances.at(-1)?.asOfDate ?? item.purchaseDate;
  const firstRate = rates[0]?.effectiveFrom;
  const lateFrom = charges && firstRate !== undefined && firstRate > countedFrom ? firstRate : undefined;

  /*
    With a regular payment and nothing counted for a whole month or year since the newest balance, the figure
    only grows. When the payments are in the accounts the page offers them; when they are not, it says so.
  */
  const newest = balances.at(-1)?.asOfDate;
  const nothingCounted =
    !lent && newest !== undefined && owing !== null && owing > 0 && item.billingAmountCents !== null && item.billingCycle !== null &&
    addMonthsClamped(newest, item.billingCycle === 'annual' ? 12 : 1) < today && !payments.some((payment) => payment.date > newest);

  const paymentDialog = (close: () => void, change?: ItemLedgerRow) => (
    <LoanPaymentDialog
      itemId={item.id}
      direction={direction}
      owingCents={owing}
      usualCents={item.billingAmountCents}
      startDate={item.purchaseDate}
      balanceDays={balances.map((balance) => balance.asOfDate)}
      from={from}
      change={change}
      today={today}
      onClose={close}
    />
  );
  const balanceDialog = (close: () => void, change?: LoanAnchor) => (
    <CheckBalanceDialog itemId={item.id} direction={direction} startDate={item.purchaseDate} change={change} today={today} onClose={close} />
  );

  return (
    <div className="flex min-w-0 flex-col gap-9">
      <ItemHead
        item={item}
        people={people}
        today={today}
        hadRate={rates.length > 0}
        documents={documents.length}
        payments={payments.length}
        typedPayments={payments.filter((payment) => payment.typed).length}
      />

      <section aria-label={lent ? 'Owed to you today' : 'Owing today'} className="flex flex-col gap-3">
        {owing === null ? (
          <p className="text-lg text-muted">
            No balance yet.{from.mayAdd ? ' Add it with ' : null}
            {from.mayAdd ? <b className="font-semibold text-ink">Check the balance</b> : null}
            {from.mayAdd ? ', and everything here counts from it.' : null}
          </p>
        ) : (
          <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xl font-medium tracking-tight text-ink sm:text-2xl">
            <b data-hero className="tabnum text-5xl leading-none font-bold tracking-tighter sm:text-7xl">
              {money(owing)}
            </b>
            {lent ? 'owed to you today' : 'owing today'}
          </p>
        )}
        {history === null ? null : (
          <p className="text-md text-muted empty:hidden">{nowWords({ history, rateBps: item.interestRateBps, basis: item.interestRateBasis, today })}</p>
        )}
        {fraction === null || owing === 0 ? null : (
          <div className="flex flex-col gap-1.5">
            <Bar value={fraction} max={1} size="lg" />
            <p className="text-md text-muted">{payoffWords(fraction, loan?.payoffProjection?.projectedPayoffMonth ?? null)}.</p>
          </div>
        )}
        {uncounted !== null ? (
          <Notice tone="warning">
            <p>
              {uncounted.count === 1 ? 'A payment' : `${uncounted.count} payments`} of {formatCents(uncounted.amountCents)} to {uncounted.merchantContains}{' '}
              {uncounted.count === 1 ? 'is' : 'are'} not counted, so this is too high.
            </p>
            <ActionButton
              action={saveLoanRuleAction}
              fields={{ itemId: item.id, merchantContains: uncounted.merchantContains, backfill: 'on' }}
              undo={undoName}
              className="mt-1 self-start max-sm:min-h-11"
            >
              {uncounted.count === 1 ? 'Count it' : 'Count them'}
            </ActionButton>
          </Notice>
        ) : nothingCounted ? (
          <p className="text-md text-muted">No payments are counted since {dayLabel(newest, today)}, so this may be too high.</p>
        ) : loan !== null && loan.checkIsOld && loan.checkedOn !== null && owing !== null && owing > 0 ? (
          <p className="text-md text-muted">The last balance here is from {dayLabel(loan.checkedOn, today)}. Check it to keep this right.</p>
        ) : null}
        {/* Without this a loan with 10% on it shows no interest and nothing says why. Nothing is assumed:
            a monthly rate read as a yearly one is out by twelve. */}
        {hasRate && item.interestRateBasis === null ? (
          <Notice tone="warning">
            <p>Say how the {rateWords(item.interestRateBps ?? 0)} is charged and the interest is worked out for you.</p>
            <DialogButton
              size="sm"
              className="mt-1 self-start"
              dialog={(close) => <EditItemDialog item={item} people={people} today={today} hadRate={rates.length > 0} payments={payments.length} focusRate onClose={close} />}
            >
              Choose how it is charged
            </DialogButton>
          </Notice>
        ) : null}
        <div className="flex flex-wrap gap-2 pt-1">
          <DialogButton variant="primary" className="max-sm:min-h-11" dialog={(close) => paymentDialog(close)}>
            Record a payment
          </DialogButton>
          {from.mayAdd ? (
            <DialogButton className="max-sm:min-h-11" dialog={(close) => balanceDialog(close)}>
              Check the balance
            </DialogButton>
          ) : null}
        </div>
      </section>

      <Section title="History">
        {lines.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-y border-line py-3">
            <p className="text-md text-muted">No payments or balances.</p>
            {lent ? null : (
              <AddNameButton itemId={item.id} kind="loan" accounts={accounts}>
                Find payments by name
              </AddNameButton>
            )}
          </div>
        ) : (
          <History
            loan={{
              itemId: item.id,
              name: item.name,
              direction,
              firstBalanceOn: balances[0]?.asOfDate ?? null,
              mayCheck: from.mayAdd,
              hasMoreBalances: balances.length > 1,
              today,
            }}
            lines={lines}
            months={history?.months ?? []}
            days={history?.days ?? []}
            dialogs={{ changePayment: (row, close) => paymentDialog(close, row), changeBalance: (balance, close) => balanceDialog(close, balance) }}
          />
        )}
      </Section>

      <Folds>
        <Fold title="Details">
          <Facts>
            <Fact label={words.payee}>{item.vendor}</Fact>
            <Fact label="Original amount">{item.principalCents === null ? null : formatCents(item.principalCents)}</Fact>
            <Fact label="Payment">
              {item.billingAmountCents === null || item.billingCycle === null
                ? null
                : `${formatCents(item.billingAmountCents)} a ${item.billingCycle === 'monthly' ? 'month' : 'year'}`}
            </Fact>
            <Fact label="Interest">{charges ? yearlyRateWords(item.interestRateBps ?? 0, item.interestRateBasis) : null}</Fact>
            <Fact label="How the rate is charged">{item.interestRateBasis === null ? null : BASIS_LABELS[item.interestRateBasis]}</Fact>
            <Fact label="Interest is added">{charges ? addedOn(postingDayFor(item.purchaseDate, item.postingDay ?? null)) : null}</Fact>
            <Fact label={`Interest ${lent ? 'they have paid' : 'paid'} so far`}>
              {history === null || history.interestPaidToDateCents === 0 ? null : formatCents(history.interestPaidToDateCents)}
            </Fact>
            <Fact label={words.started}>{dayLabel(item.purchaseDate, today)}</Fact>
            <Fact label={words.ends}>{item.expiryDate === null ? null : dayLabel(item.expiryDate, today)}</Fact>
            <Fact label="Person">{item.ownerName}</Fact>
            <Fact label="Filed as">{ownTypeName(item.typeName, item.kind)}</Fact>
            <SourceTransaction source={source} today={today} />
            <Fact label="Notes">{item.notes}</Fact>
          </Facts>
          {lateFrom === undefined ? null : <CountFrom itemId={item.id} counted={lateFrom} start={countedFrom} today={today} />}
          <Rates rates={rates} today={today} />
          <Matching itemId={item.id} kind="loan" direction={direction} rules={rules} accounts={accounts} />
        </Fold>
        <Fold title={`Documents (${documents.length})`} id="documents">
          <Documents itemId={item.id} documents={documents} empty="Nothing added yet." />
        </Fold>
      </Folds>
    </div>
  );
}
