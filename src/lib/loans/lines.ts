import type { ItemLedgerRow, LoanAnchor } from '@/lib/loans';
import type { LedgerRow, LoanHistory } from '@/lib/loans/ledger';

export interface LoanLine {
  key: string;
  kind: 'opening' | 'advance' | 'payment' | 'interest' | 'checked';
  /**
   * `inside`: from before the first balance, which holds it already. `ahead`: its day has not come.
   * `alone`: on a loan without a balance, so nothing can be said about what it left.
   */
  state: 'counted' | 'inside' | 'ahead' | 'alone';
  date: string;
  /** What it did to what is owed, signed. Null on the balance a loan starts with. */
  changeCents: number | null;
  /** On the loan after it. Null where it moved nothing. */
  balanceCents: number | null;
  /** How much of a repayment covered interest. */
  interestCents: number;
  detail?: LedgerRow['detail'];
  payment?: ItemLedgerRow;
  /** The balance somebody typed in, on the line it made. */
  check?: LoanAnchor;
  /** A payment on the very day of a balance: only a person knows which came first. */
  onCheckDay: boolean;
}

/**
 * v2.3.0. The one list on a loan's page: everything that happened, newest first. Until then a payment, the
 * interest and the balances each had a list of their own, and no two of them agreed on what to call a thing.
 *
 * The walk says what each line did and `payments` who paid it, from which account. They meet by the
 * transaction's id, never by day and amount.
 */
export function loanLines({
  history,
  payments,
  checks,
  today,
  isRepayment = () => true,
}: {
  history: LoanHistory | null;
  payments: readonly ItemLedgerRow[];
  /** The balances that count. */
  checks: readonly LoanAnchor[];
  today: string;
  /** Which way a transaction's own sign goes on this loan, for the ones the walk says nothing about. */
  isRepayment?: (cents: number) => boolean;
}): LoanLine[] {
  const left = new Map(payments.map((payment) => [payment.txnId, payment]));
  const checkOn = new Map(checks.map((check) => [check.asOfDate, check]));
  const take = (id: number | undefined) => {
    const payment = id === undefined ? undefined : left.get(id);
    if (payment !== undefined) left.delete(payment.txnId);
    return payment;
  };
  const moved = (state: LoanLine['state'], date: string, cents: number, payment: ItemLedgerRow | undefined, key: string): LoanLine => ({
    key,
    kind: cents < 0 ? 'payment' : 'advance',
    state,
    date,
    changeCents: cents,
    balanceCents: null,
    interestCents: 0,
    payment,
    onCheckDay: checkOn.has(date),
  });

  const counted: LoanLine[] = [];
  for (const [index, row] of (history?.rows ?? []).entries()) {
    // What has built up since is said once, over the list, and a loan that began here began with nothing.
    if (row.kind === 'accrued' || (row.kind === 'opening' && row.balanceCents === 0)) continue;
    const isMove = row.kind === 'payment' || row.kind === 'advance';
    const check = row.kind === 'opening' || row.kind === 'checked' ? checkOn.get(row.date) : undefined;
    counted.push({
      key: `${row.kind}-${row.id ?? `${row.date}-${index}`}`,
      kind: row.kind,
      state: 'counted',
      date: row.date,
      changeCents: changeOf(row),
      balanceCents: row.balanceCents,
      interestCents: row.detail?.paidToInterestCents ?? 0,
      detail: row.detail,
      payment: isMove ? take(row.id) : undefined,
      check,
      onCheckDay: isMove && checkOn.has(row.date),
    });
  }
  const inside = (history?.earlier ?? []).map((move, index) => moved('inside', move.date, move.amountCents, take(move.id), `inside-${move.id ?? index}`));

  const others = [...left.values()].map((payment) => {
    const size = Math.abs(payment.amountCents);
    return moved(payment.date > today ? 'ahead' : 'alone', payment.date, isRepayment(payment.amountCents) ? -size : size, payment, `payment-${payment.txnId}`);
  });
  const ahead = others.filter((line) => line.state === 'ahead');
  const alone = others.filter((line) => line.state === 'alone');
  return [...ahead, ...alone, ...[...inside, ...counted].reverse()];
}

/** Signed, or null for the balance a loan starts with. */
function changeOf(row: LedgerRow): number | null {
  if (row.kind === 'opening') return null;
  if (row.kind === 'checked') return row.changeCents ?? 0;
  if (row.kind === 'payment') return -(row.paymentCents ?? 0);
  return row.kind === 'advance' ? (row.principalCents ?? 0) : (row.interestCents ?? 0);
}
