'use client';

import { Bar } from '@/components/ui/Bar';
import { Notice } from '@/components/ui/Notice';
import { RowDialog } from '@/components/ui/RowDialog';
import { dayLabel } from '@/lib/dates';
import { ownTypeName } from '@/lib/item-links';
import type { LoanDetail, LoanRule } from '@/lib/loans';
import { BASIS_LABELS } from '@/lib/loans/basis-labels';
import type { RateInForce } from '@/lib/loans/ledger';
import type { LoanPaymentLine } from '@/lib/loans/payment-split';
import { formatCents, wholeDollars } from '@/lib/money';
import type { WarrantyItemRow, WarrantyReceiptRow } from '@/lib/warranty/items';
import { DialogButton } from '@/components/ui/DialogButton';
import { countInterestFromAction, recomputeLoanBalanceAction } from '../item-actions';
import type { PayFrom } from '../mark-paid';
import { ActionButton, useSay } from '@/components/ui/Said';
import { factWords, loanWords, ordinal, rateWords } from '../words';
import { Balances, Rates } from './balances';
import { Documents } from './documents';
import { EditItemDialog, type Person } from './edit-item';
import { ItemHead } from './item-head';
import { LoanLedger } from './ledger';
import { LoanPaymentDialog } from './loan-payment';
import { AddNameButton, Matching, type AccountOption } from './matching';
import { Payments } from './payments';
import { Fact, Facts, Fold, Folds, Part, Section } from './section';
import { SourceTransaction, type SourceTxn } from './source-transaction';
import { UpdateBalanceForm } from './update-balance-form';

export interface LoanPageProps {
  item: WarrantyItemRow;
  detail: LoanDetail | null;
  payments: readonly LoanPaymentLine[];
  rates: readonly RateInForce[];
  rules: readonly LoanRule[];
  documents: readonly WarrantyReceiptRow[];
  people: Person[];
  accounts: readonly AccountOption[];
  from: PayFrom;
  source: SourceTxn;
  today: string;
}

export function LoanPage({ item, detail, payments, rates, rules, documents, people, accounts, from, source, today }: LoanPageProps) {
  const loan = detail?.summary ?? null;
  const ledger = detail?.ledger ?? null;
  const lent = item.loanDirection === 'lent';
  const owing = loan?.owingTodayCents ?? item.currentBalanceCents;
  const fraction = loan?.payoffFraction ?? null;
  const balances = loan?.reconciliation?.anchors ?? [];
  const newest = loan?.reconciliation?.newest ?? null;
  const anchorDate = newest?.asOfDate ?? item.balanceUpdatedAt?.slice(0, 10) ?? null;
  const words = factWords('loan', item.loanDirection);
  const hasRate = item.interestRateBps !== null && item.interestRateBps > 0;
  const updateBalance = (close: () => void) => (
    <UpdateBalanceDialog item={item} interest={loan?.interest ?? null} today={today} onClose={close} />
  );
  const paidOff = owing === 0;
  const charges = hasRate && item.interestRateBasis !== 'none';
  // A loan that turned interest-free this month still has the days before that to add.
  const unposted = ledger === null || paidOff || (!charges && ledger.accruedCents === 0) ? null : ledger;
  // The figures start at the newest balance, or where the loan itself does.
  const countedFrom = anchorDate !== null && anchorDate > item.purchaseDate ? anchorDate : item.purchaseDate;
  const firstRate = rates[0]?.effectiveFrom ?? countedFrom;

  return (
    <div className="flex min-w-0 flex-col gap-9">
      <ItemHead
        item={item}
        people={people}
        today={today}
        anchorDate={anchorDate}
        hadRate={rates.length > 0}
        documents={documents.length}
        actions={
          <>
            <DialogButton dialog={updateBalance}>Update balance</DialogButton>
            <DialogButton
              variant="primary"
              dialog={(close) => (
                <LoanPaymentDialog
                  itemId={item.id}
                  direction={item.loanDirection}
                  usualCents={item.billingAmountCents}
                  startDate={item.purchaseDate}
                  from={from}
                  today={today}
                  onClose={close}
                />
              )}
            >
              Record a payment
            </DialogButton>
          </>
        }
      />

      <section aria-label={lent ? 'Owed to you today' : 'Owing today'} className="flex flex-col gap-3">
        {owing === null ? (
          <p className="text-lg text-muted">
            No balance yet. Copy it from your latest statement with <b className="font-semibold text-ink">Update balance</b>.
          </p>
        ) : (
          <p className="flex flex-wrap items-baseline gap-x-3 text-xl font-medium tracking-tight text-ink sm:text-2xl">
            <b data-hero className="tabnum text-5xl leading-none sm:text-7xl font-bold tracking-tighter">
              {wholeDollars(owing)}
            </b>
            {lent ? 'owed to you today' : 'owing today'}
          </p>
        )}
        {fraction === null ? null : <Bar value={fraction} max={1} size="lg" />}
        <p className="text-md text-muted empty:hidden">
          {paidOff
            ? 'Paid off.'
            : loanWords({
                fraction,
                payoffMonth: loan?.payoffProjection?.projectedPayoffMonth ?? null,
                rateBps: item.interestRateBps,
                basis: item.interestRateBasis,
              })}
        </p>
        {unposted === null ? null : (
          <dl>
            <Fact label="Unposted interest this month">
              <b className="block text-lg font-semibold tabnum">{formatCents(unposted.accruedCents)}</b>
              <span className="text-sm text-muted">
                It is in the figure above, and joins the balance on {dayLabel(unposted.nextPostingDate, today)}.
              </span>
            </Fact>
          </dl>
        )}
        {unposted !== null && firstRate > countedFrom ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-md text-muted">
            <p>Interest is only counted from {dayLabel(firstRate, today)}.</p>
            <ActionButton
              action={countInterestFromAction}
              fields={{ itemId: item.id, day: countedFrom }}
              undo={({ from }) => (from === undefined ? undefined : { action: countInterestFromAction, fields: { itemId: item.id, day: from } })}
            >
              Count it from {dayLabel(countedFrom, today)}
            </ActionButton>
          </div>
        ) : null}
        {loan?.reconciliation?.stale && newest !== null && !paidOff ? (
          <p className="text-md text-muted">The last statement here is from {dayLabel(newest.asOfDate, today)}. Update the balance to keep this right.</p>
        ) : null}
        {/* Without this a loan with 10% on it shows no interest and nothing says why. Nothing is assumed:
            a monthly rate read as a yearly one is out by twelve. */}
        {hasRate && item.interestRateBasis === null ? (
          <Notice tone="warning">
            <p>Say how the {rateWords(item.interestRateBps ?? 0)} is charged and the interest is worked out for you.</p>
            <DialogButton
              size="sm"
              className="mt-1 self-start"
              dialog={(close) => <EditItemDialog item={item} people={people} today={today} anchorDate={anchorDate} hadRate={rates.length > 0} focusRate onClose={close} />}
            >
              Choose how it is charged
            </DialogButton>
          </Notice>
        ) : null}
        {hasRate && item.interestRateBasis !== null && item.currentBalanceCents === null ? (
          <Notice tone="info">Interest is worked out from a balance on a known date, so it starts once you add one.</Notice>
        ) : null}
      </section>

      <Section title="Payments">
        <Payments
          itemId={item.id}
          rows={payments}
          loan={item.loanDirection}
          today={today}
          empty="No payments linked yet."
          emptyAction={
            <AddNameButton itemId={item.id} kind="loan" accounts={accounts}>
              Find payments by name
            </AddNameButton>
          }
        />
      </Section>

      <Folds>
        <Fold title="Interest details">
          <Facts>
            <Fact label={words.payee}>{item.vendor}</Fact>
            <Fact label="Original amount">{item.principalCents === null ? null : formatCents(item.principalCents)}</Fact>
            <Fact label="Payment">
              {item.billingAmountCents === null || item.billingCycle === null
                ? null
                : `${formatCents(item.billingAmountCents)} a ${item.billingCycle === 'monthly' ? 'month' : 'year'}`}
            </Fact>
            <Fact label="How the rate is charged">{item.interestRateBasis === null ? null : BASIS_LABELS[item.interestRateBasis]}</Fact>
            <Fact label="Interest is added">{item.postingDay == null ? null : `On the ${ordinal(item.postingDay)}`}</Fact>
            <Fact label={words.started}>{dayLabel(item.purchaseDate, today)}</Fact>
            <Fact label={words.ends}>{item.expiryDate === null ? null : dayLabel(item.expiryDate, today)}</Fact>
            <Fact label="Person">{item.ownerName}</Fact>
            <Fact label="Filed as">{ownTypeName(item.typeName, item.kind)}</Fact>
            <SourceTransaction source={source} today={today} />
            <Fact label="Notes">{item.notes}</Fact>
          </Facts>
          {ledger === null ? null : (
            <LoanLedger itemId={item.id} ledger={ledger} direction={item.loanDirection} interestFree={item.interestRateBasis === 'none'} today={today} />
          )}
          <Balances itemId={item.id} balances={balances} today={today} />
          <Rates rates={rates} today={today} />
          <Matching itemId={item.id} kind="loan" rules={rules} accounts={accounts} />
          {item.currentBalanceCents === null || payments.length === 0 ? null : (
            <Part
              title="Balance looks wrong?"
              action={
                <ActionButton action={recomputeLoanBalanceAction} fields={{ itemId: item.id }}>
                  Work it out again
                </ActionButton>
              }
            >
              <p className="text-sm text-muted">
                Goes through every linked payment again, in the order they were made. Unlinking an old payment can put the
                balance above your latest statement.
              </p>
            </Part>
          )}
        </Fold>
        <Fold title={`Documents (${documents.length})`} id="documents">
          <Documents itemId={item.id} documents={documents} empty="No statements added yet." />
        </Fold>
      </Folds>
    </div>
  );
}

function UpdateBalanceDialog({
  item,
  interest,
  today,
  onClose,
}: {
  item: WarrantyItemRow;
  interest: Parameters<typeof UpdateBalanceForm>[0]['interest'];
  today: string;
  onClose: () => void;
}) {
  const say = useSay();
  const onSaved = (message: string) => {
    say(message);
    onClose();
  };
  return (
    <RowDialog
      dialogId="update-balance-dialog"
      title="Update balance"
      description="Copy the balance from your latest statement. The estimate is corrected from there."
      onClose={onClose}
    >
      <UpdateBalanceForm itemId={item.id} direction={item.loanDirection} interest={interest} today={today} onSaved={onSaved} onClose={onClose} />
    </RowDialog>
  );
}
