import { afterEach, describe, expect, it } from 'vitest';
import { recordInstallmentPayment, markInstallmentPaid } from '@/lib/warranty/installments';
import { leftToSpend, type LeftToSpend } from '@/lib/left-to-spend';
import { billsFor } from '@/lib/bills-list';
import { cashflowTrend } from '@/lib/reports';
import { saveSavingsTarget } from '@/lib/savings-target';
import { insertTestAccount } from '../helpers/db';
import { moneyFixture, type MoneyFixture } from '../helpers/money-fixture';

/** Home's one figure: coming in, less spent, less bills still due, less savings. Today is 2026-12-10. */
const TODAY = '2026-12-10';
const MONTH = '2026-12';

let f: MoneyFixture | null = null;
afterEach(() => {
  f?.cleanup();
  f = null;
});

/** Three months of pay at $5,000 and a little spending in each. */
function setup(): MoneyFixture {
  const s = moneyFixture();
  f = s;
  for (const month of ['2026-09', '2026-10', '2026-11']) {
    s.row({ merchant: 'PAYROLL', date: `${month}-15`, cents: 500000, category: 'Salary' });
    s.row({ date: `${month}-04`, cents: -10000, category: 'Groceries' });
    s.row({ date: `${month}-24`, cents: -20000, category: 'Groceries' });
  }
  return s;
}
const read = (s: MoneyFixture, over: { today?: string; month?: string; person?: number | null } = {}): LeftToSpend =>
  leftToSpend({ month: over.month ?? MONTH, today: over.today ?? TODAY, ownerUserId: over.person ?? null, viewer: s.household });
const adds = (figure: LeftToSpend) =>
  expect(figure.leftCents).toBe(figure.incomeCents - figure.spentCents - figure.dueCents - figure.savingsCents);

describe('left to spend', () => {
  it('is what is coming in, less spent, bills still due and savings', () => {
    const s = setup();
    s.row({ date: '2026-12-03', cents: -12345, category: 'Groceries' });
    s.item({ name: 'Internet plan', cycle: 'monthly', cents: 9200, since: '2025-01-20' });
    s.monthly('STREAMBOX', '2026-11-20', 1899);
    saveSavingsTarget({ month: MONTH, mode: 'percent', value: 10 });
    const figure = read(s);
    expect(figure).toEqual({
      month: MONTH,
      phase: 'current',
      incomeCents: 500000,
      receivedCents: 0,
      incomeIsUsual: true,
      spentCents: 12345,
      dueCents: 11099,
      savingsCents: 50000,
      leftCents: 426556,
      daysLeft: 21,
      // November 1 to 10.
      lastMonthAtThisPointCents: 10000,
    });
    adds(figure);
  });

  it('uses what came in once it passes the usual, and only what came in while there is no usual', () => {
    const s = setup();
    s.row({ merchant: 'PAYROLL', date: '2026-12-02', cents: 520000, category: 'Salary' });
    expect(read(s)).toMatchObject({ incomeCents: 520000, receivedCents: 520000, incomeIsUsual: false });
    const fresh = moneyFixture();
    try {
      fresh.row({ merchant: 'PAYROLL', date: '2026-12-02', cents: 90000, category: 'Salary' });
      fresh.row({ date: '2026-12-03', cents: -2500 });
      expect(read(fresh)).toMatchObject({ incomeCents: 90000, incomeIsUsual: false, spentCents: 2500, savingsCents: 0, leftCents: 87500, lastMonthAtThisPointCents: null });
    } finally {
      fresh.cleanup();
    }
  });

  it('spent is the same figure Reports gives, and a transfer changes nothing', () => {
    const s = setup();
    s.row({ date: '2026-12-03', cents: -12345, category: 'Groceries' });
    s.row({ date: '2026-12-04', cents: 2345, category: 'Groceries' });
    const before = read(s);
    expect(before.spentCents).toBe(cashflowTrend(1, { endMonth: MONTH }, s.household)[0]?.spendCents);
    s.row({ merchant: 'TFR TO SAVINGS', date: '2026-12-05', cents: -80000, transfer: true });
    expect(read(s)).toEqual(before);
  });

  it('a finished month has nothing due, no days left and only what came in', () => {
    const s = setup();
    s.item({ name: 'Internet plan', cycle: 'monthly', cents: 9200, since: '2025-01-20' });
    const water = s.item({ name: 'Water bill', kind: 'bill' });
    s.installment(water, '2026-11-28', 6400);
    const figure = read(s, { month: '2026-11' });
    expect(figure).toMatchObject({
      phase: 'finished',
      incomeCents: 500000,
      incomeIsUsual: false,
      spentCents: 30000,
      dueCents: 0,
      leftCents: 470000,
      daysLeft: 0,
      lastMonthAtThisPointCents: null,
    });
    adds(figure);
  });

  it('is the bills list’s own figure for what is still due', () => {
    const s = setup();
    s.monthly('STREAMBOX', '2026-11-20', 1899);
    const water = s.item({ name: 'Water bill', kind: 'bill' });
    s.installment(water, '2026-12-30', 6400);
    s.installment(water, '2027-01-05', 6400);
    const { dueCents, upcoming } = billsFor({ today: TODAY, ownerUserId: null, viewer: s.household });
    expect(read(s).dueCents).toBe(dueCents);
    expect(upcoming.find((block) => block.month === MONTH)?.totalCents).toBe(dueCents);
  });

  it('counts the last day of the month as no days left', () => {
    expect(read(setup(), { today: '2026-12-31' }).daysLeft).toBe(0);
  });
});

describe('paying a bill moves it from due to spent', () => {
  it('a found charge landing leaves the figure where it was; a different amount moves it by the difference', () => {
    const s = setup();
    s.monthly('STREAMBOX', '2026-11-10', 1899);
    const before = read(s);
    expect(before.dueCents).toBe(1899);
    s.row({ merchant: 'STREAMBOX', date: TODAY, cents: -1999 });
    const after = read(s);
    expect(after).toMatchObject({ dueCents: 0, spentCents: before.spentCents + 1999 });
    expect(after.leftCents).toBe(before.leftCents - 100);
  });

  it('a typed bill landing under a name nobody typed leaves it too', () => {
    const s = setup();
    s.item({ name: 'Internet plan', cycle: 'monthly', cents: 9200, since: '2026-08-09' });
    const before = read(s);
    s.row({ merchant: 'FASTNET 4417', date: '2026-12-09', cents: -9200 });
    expect(read(s)).toMatchObject({ dueCents: 0, spentCents: 9200, leftCents: before.leftCents });
  });

  it('marking one paid by hand leaves it, before the bank’s row and after', () => {
    const s = setup();
    const water = s.item({ name: 'Water bill', kind: 'bill', vendor: 'City Hall' });
    const id = s.installment(water, '2026-12-12', 6400);
    const before = read(s);
    expect(before.dueCents).toBe(6400);
    markInstallmentPaid(id, '2026-12-10T15:00:00.000Z');
    expect(read(s)).toMatchObject({ dueCents: 0, spentCents: 6400, leftCents: before.leftCents });
    s.row({ merchant: 'CITY HALL', date: '2026-12-11', cents: -6400 });
    expect(read(s, { today: '2026-12-12' })).toMatchObject({ dueCents: 0, spentCents: 6400, leftCents: before.leftCents });
  });

  it('marking an overdue one paid leaves it as well', () => {
    const s = setup();
    const water = s.item({ name: 'Water bill', kind: 'bill', vendor: 'City Hall' });
    const id = s.installment(water, '2026-11-28', 6400);
    const before = read(s);
    expect(before.dueCents).toBe(6400);
    markInstallmentPaid(id, '2026-12-10T15:00:00.000Z');
    expect(read(s).leftCents).toBe(before.leftCents);
  });

  it('recording the payment as a transaction leaves it', () => {
    const s = setup();
    const water = s.item({ name: 'Water bill', kind: 'bill' });
    const id = s.installment(water, '2026-12-12', 6400);
    const before = read(s);
    expect(recordInstallmentPayment({ installmentId: id, accountId: s.chequing, userId: s.alex, today: TODAY, actorRole: 'admin', asTransfer: false }).ok).toBe(true);
    expect(read(s)).toMatchObject({ dueCents: 0, spentCents: 6400, leftCents: before.leftCents });
  });

  it('one paid before the month started is neither due nor spent in it', () => {
    const s = setup();
    const water = s.item({ name: 'Water bill', kind: 'bill', vendor: 'City Hall' });
    const id = s.installment(water, '2026-12-02', 6400);
    s.row({ merchant: 'CITY HALL', date: '2026-11-29', cents: -6400 });
    expect(read(s)).toMatchObject({ dueCents: 0, spentCents: 0 });
    markInstallmentPaid(id, '2026-12-03T15:00:00.000Z');
    expect(read(s)).toMatchObject({ dueCents: 0, spentCents: 0 });
    expect(read(s, { month: '2026-11' }).spentCents).toBe(36400);
  });

  it('a payment on a loan leaves it', () => {
    const s = setup();
    const id = s.item({ name: 'Car loan', kind: 'loan', cycle: 'monthly', cents: 41200, balanceCents: 1_100_000, since: '2024-05-10' });
    const before = read(s);
    expect(before.dueCents).toBe(41200);
    s.linkLoan(s.row({ merchant: 'NORTH AUTO FINANCE', date: '2026-12-09', cents: -41200 }), id, 41200);
    expect(read(s)).toMatchObject({ dueCents: 0, spentCents: 41200, leftCents: before.leftCents });
  });
});

describe('a bill paid by moving money between accounts', () => {
  /** $800 bought on a card the household has here, which its card bill then asks for. */
  function withCard(): { s: MoneyFixture; card: number } {
    const s = setup();
    const card = insertTestAccount(s.db, { name: 'Maple Visa', institution: 'Maple Bank', type: 'credit' });
    s.row({ date: '2026-12-03', cents: -80000, category: 'Groceries', account: card });
    return { s, card };
  }
  const listed = (s: MoneyFixture) => billsFor({ today: TODAY, ownerUserId: null, viewer: s.household }).upcoming.flatMap((block) => block.rows.map((row) => row.name));

  it('with due dates: the last one paid by a transfer keeps the next out, before it is paid and after', () => {
    const { s } = withCard();
    const bill = s.item({ name: 'Store card', kind: 'bill', vendor: 'North Outfitters' });
    s.installment(bill, '2026-11-20', 61000, { txnId: s.row({ merchant: 'WEB PMT 0042', date: '2026-11-19', cents: -61000, transfer: true }) });
    const next = s.installment(bill, '2026-12-20', 80000);
    const before = read(s);
    expect(before).toMatchObject({ spentCents: 80000, dueCents: 0, leftCents: 420000 });
    expect(listed(s)).toEqual(['Store card']);
    const paid = s.row({ merchant: 'WEB PMT 0042', date: TODAY, cents: -80000, transfer: true });
    s.db.run(`update bill_installments set paid_at = '2026-12-10T15:00:00.000Z', paid_txn_id = ${paid} where id = ${next}`);
    expect(read(s)).toEqual(before);
  });

  it.each([
    ['Maple Visa', null],
    ['Visa bill', null],
    ['Card payment', 'Maple Visa'],
  ])('named after a card here (%s, paid to %s) is out before any payment is known', (name, vendor) => {
    const { s } = withCard();
    s.item({ name, vendor, cycle: 'monthly', cents: 80000, since: '2025-01-20' });
    s.installment(s.item({ name, vendor, kind: 'bill' }), '2026-12-22', 80000);
    expect(read(s)).toMatchObject({ dueCents: 0, leftCents: 420000 });
    expect(listed(s)).toEqual([name, name]);
  });

  it.each([
    // The account, then the bill's name and payee, then whether the bill is that card's.
    ['Credit Card', 'Credit card bill', null, true],
    ['Credit Card', 'Maple Bank credit card', null, true],
    ['Maple Bank Credit Card', 'Credit card', 'Maple Bank card', true],
    ['Everyday', 'Everyday', null, true],
    ['Maple Bank Credit Card', 'Safe deposit box', 'Maple Bank', false],
    ['Maple Bank', 'Safe deposit box', 'Maple Bank', false],
    ['Maple Visa', 'Credit card', null, false],
    ['Maple Visa', 'North Mastercard', null, false],
    ['Everyday', 'Everyday parking', null, false],
  ])('an account called %s: is %s, paid to %s, its bill? %s', (account, name, vendor, own) => {
    const s = setup();
    insertTestAccount(s.db, { name: account, institution: 'Maple Bank', type: 'credit' });
    s.item({ name, vendor, cycle: 'monthly', cents: 80000, since: '2025-01-20' });
    expect(read(s).dueCents).toBe(own ? 0 : 80000);
  });

  it('marking it paid by hand adds nothing to spent', () => {
    const { s } = withCard();
    const id = s.installment(s.item({ name: 'Maple Visa', kind: 'bill' }), '2026-12-12', 80000);
    const before = read(s);
    markInstallmentPaid(id, '2026-12-10T15:00:00.000Z');
    expect(read(s)).toEqual(before);
  });

  it('whose charge at the bank is filed as a transfer is out, and that charge pays it', () => {
    const { s } = withCard();
    s.item({ name: 'North card', cycle: 'monthly', cents: 30000, since: '2025-01-08' });
    const dated = s.item({ name: 'Lakeside card', kind: 'bill' });
    for (const date of ['2026-10-12', '2026-11-12', '2026-12-12']) s.installment(dated, date, 20000);
    for (const date of ['2026-10-08', '2026-11-08']) s.row({ merchant: 'NORTH CARD 0042', date, cents: -30000, transfer: true });
    for (const date of ['2026-10-11', '2026-11-11']) s.row({ merchant: 'LAKESIDE CARD PMT', date, cents: -20000, transfer: true });
    const before = read(s);
    expect(before.dueCents).toBe(0);
    expect(listed(s)).toEqual(['North card', 'Lakeside card', 'North card']);
    s.row({ merchant: 'NORTH CARD 0042', date: '2026-12-09', cents: -30000, transfer: true });
    s.row({ merchant: 'LAKESIDE CARD PMT', date: '2026-12-10', cents: -20000, transfer: true });
    expect(read(s)).toEqual(before);
    expect(listed(s)).toEqual(['North card']);
  });

  it('what only looks like the card is still due: its fee, its bank’s mortgage, and a bill last paid as spending', () => {
    const { s } = withCard();
    s.item({ name: 'Maple Visa annual fee', vendor: 'Maple Visa', cycle: 'annual', cents: 12000, since: '2024-12-20' });
    s.item({ name: 'Card fee', vendor: 'Maple Visa', cycle: 'monthly', cents: 1300, since: '2025-01-21' });
    s.item({ name: 'Home mortgage', kind: 'loan', vendor: 'Maple Bank', cycle: 'monthly', cents: 200000, balanceCents: 36_000_000, since: '2024-05-12' });
    s.item({ name: 'Safe deposit box', kind: 'contract', vendor: 'Maple Bank', cycle: 'monthly', cents: 2500, since: '2025-01-22' });
    // Savings moved at the same bank, once near the mortgage's amount and once exactly on it.
    s.row({ merchant: 'MAPLE BANK TFR', date: '2026-11-22', cents: -150000, transfer: true });
    s.row({ merchant: 'MAPLE BANK TFR', date: '2026-12-09', cents: -200000, transfer: true });
    const visa = s.item({ name: 'Maple Visa', kind: 'bill' });
    s.installment(visa, '2026-11-20', 61000, { txnId: s.row({ merchant: 'WEB PMT 0042', date: '2026-11-19', cents: -61000 }) });
    s.installment(visa, '2026-12-20', 80000);
    expect(read(s).dueCents).toBe(12000 + 1300 + 200000 + 2500 + 80000);
  });
});

describe('whose money', () => {
  it('a person’s figure is their own rows and bills, with no household savings in it', () => {
    const s = setup();
    saveSavingsTarget({ month: MONTH, mode: 'amount', value: 30000 });
    s.row({ date: '2026-12-03', cents: -4000, person: s.sam });
    s.row({ date: '2026-12-03', cents: -9000, person: s.alex });
    s.item({ name: 'Sam plan', cycle: 'monthly', cents: 2000, since: '2025-01-20', owner: s.sam });
    s.item({ name: 'Alex plan', cycle: 'monthly', cents: 7000, since: '2025-01-20', owner: s.alex });
    expect(read(s, { person: s.sam })).toMatchObject({ spentCents: 4000, dueCents: 2000, savingsCents: 0 });
    // Whatever is asked for, a self-only member reads their own.
    for (const person of [null, s.alex, s.sam]) {
      expect(leftToSpend({ month: MONTH, today: TODAY, ownerUserId: person, viewer: s.selfOnly(s.sam) })).toMatchObject({
        incomeCents: 0,
        spentCents: 4000,
        dueCents: 2000,
        savingsCents: 0,
        leftCents: -6000,
      });
    }
  });
});
