import { afterEach, describe, expect, it } from 'vitest';
import { billsFor, billsOverview, type BillRow } from '@/lib/bills-list';
import { addDaysIso, monthEnd } from '@/lib/dates';
import { PLACES } from '@/lib/places';
import { moneyFixture, type MoneyFixture } from '../helpers/money-fixture';

/** The one list of bills: typed ones, loan payments, and charges found in the transactions. Today is 2026-12-10. */
const TODAY = '2026-12-10';

let f: MoneyFixture | null = null;
afterEach(() => {
  f?.cleanup();
  f = null;
});
const setup = () => (f = moneyFixture());

const overview = (s: MoneyFixture, today = TODAY) => billsOverview({ today, viewer: s.household });
const due = (s: MoneyFixture, today = TODAY, ownerUserId: number | null = null) => billsFor({ today, ownerUserId, viewer: s.household }).dueCents;
const names = (rows: BillRow[]) => rows.map((row) => row.name);
const upcoming = (s: MoneyFixture, today = TODAY) =>
  overview(s, today).upcoming.map((block) => [block.month, block.totalCents, block.rows.map((row) => `${row.name} ${row.nextDate}`)]);

describe('a charge found in the transactions', () => {
  it('counts without a mark when it is steady, and falls in the month its next charge does', () => {
    const s = setup();
    s.monthly('STREAMBOX', '2026-11-20', 1899);
    s.monthly('IRONWORKS GYM', '2026-12-05', 5500);
    expect(upcoming(s)).toEqual([
      ['2026-12', 1899, ['STREAMBOX 2026-12-20']],
      ['2027-01', 5500, ['IRONWORKS GYM 2027-01-05']],
    ]);
    const { everyMonth, everyMonthCents, ask } = overview(s);
    expect(everyMonth).toMatchObject([
      { id: 'found:IRONWORKS GYM', source: 'found', itemId: null, merchant: 'IRONWORKS GYM', cadence: 'monthly', nextDate: '2027-01-05', paid: true, href: null },
      { id: 'found:STREAMBOX', amountCents: 1899, nextDate: '2026-12-20', paid: false },
    ]);
    expect(everyMonthCents).toBe(7399);
    expect(ask).toEqual([]);
    expect(due(s)).toBe(1899);
  });

  it('asks once about one whose amount varies, counting nothing until the answer', () => {
    const s = setup();
    s.monthly('LAKE HYDRO', '2026-11-20', [9000, 4400, 12100]);
    expect(overview(s)).toMatchObject({ upcoming: [], everyMonth: [], everyMonthCents: 0, ask: [{ merchant: 'LAKE HYDRO', source: 'found', amountCents: 12100, cadence: 'monthly' }] });
    s.mark('LAKE HYDRO', 'recurring');
    expect(overview(s)).toMatchObject({ ask: [], everyMonthCents: 9000 });
    expect(due(s)).toBe(9000);
    s.mark('LAKE HYDRO', 'not_recurring');
    expect(overview(s)).toEqual({ ask: [], upcoming: [], everyMonth: [], everyMonthCents: 0 });
  });

  it('asks about a yearly charge, and a kept one counts a twelfth', () => {
    const s = setup();
    for (const date of ['2024-12-22', '2025-12-22']) s.row({ merchant: 'DOMAIN HOST', date, cents: -2400 });
    s.row({ merchant: 'DOMAIN HOST', date: '2023-12-22', cents: -2400 });
    s.row({ date: '2026-12-09', cents: -100 });
    expect(overview(s)).toMatchObject({ everyMonth: [], ask: [{ merchant: 'DOMAIN HOST', cadence: 'yearly' }] });
    s.mark('DOMAIN HOST', 'recurring');
    expect(overview(s)).toMatchObject({
      ask: [],
      everyMonth: [{ merchant: 'DOMAIN HOST', cadence: 'yearly', amountCents: 2400, nextDate: '2026-12-22', paid: false }],
      everyMonthCents: 200,
    });
    expect(due(s)).toBe(2400);
  });

  it('is counted at the new price after a rise, and says what it was', () => {
    const s = setup();
    s.monthly('STREAMBOX', '2026-12-04', [1899, 1899, 1899, 2199]);
    expect(overview(s).everyMonth).toMatchObject([{ amountCents: 2199, priceFromCents: 1899, paid: true }]);
  });

  it('a payment that lands a day early, in the month before, pays its own month', () => {
    const s = setup();
    for (const date of ['2026-09-01', '2026-10-01', '2026-11-01', '2026-11-30']) s.row({ merchant: 'CEDAR PROPERTY MGMT', date, cents: -200000 });
    expect(due(s, '2026-12-02')).toBe(0);
    expect(overview(s, '2026-12-10').everyMonth).toMatchObject([{ nextDate: '2027-01-01', paid: true }]);
  });

  it('a payment that lands late, in the month after, leaves its own month still due', () => {
    const s = setup();
    for (const date of ['2026-08-31', '2026-09-30', '2026-10-31']) s.row({ merchant: 'CEDAR PROPERTY MGMT', date, cents: -200000 });
    s.row({ date: '2026-12-01', cents: -500 });
    // November's has not landed and December's is still to come.
    expect(due(s, '2026-12-01')).toBe(400000);
    s.row({ merchant: 'CEDAR PROPERTY MGMT', date: '2026-12-01', cents: -200000 });
    expect(due(s, '2026-12-01')).toBe(200000);
  });

  it('stays due while the statement is not in yet, and stops once the bank’s news runs past it', () => {
    const s = setup();
    s.monthly('STREAMBOX', '2026-11-03', 1899);
    expect(due(s)).toBe(1899);
    // Typed in by hand: no news from the bank.
    s.row({ date: '2026-12-10', cents: -400, origin: 'manual' });
    expect(due(s, '2026-12-28')).toBe(1899);
    s.row({ date: '2026-12-09', cents: -400 });
    expect(due(s)).toBe(1899);
    s.row({ date: '2026-12-12', cents: -400 });
    expect(due(s, '2026-12-12')).toBe(0);
  });

  it('a charge every four weeks can fall twice in one month', () => {
    const s = setup();
    for (const date of ['2026-09-10', '2026-10-08', '2026-11-05']) s.row({ merchant: 'CLEANING CREW', date, cents: -8000 });
    expect(upcoming(s, '2026-12-01')).toEqual([['2026-12', 16000, ['CLEANING CREW 2026-12-03', 'CLEANING CREW 2026-12-31']]]);
    s.row({ merchant: 'CLEANING CREW', date: '2026-12-03', cents: -8000 });
    expect(due(s)).toBe(8000);
  });

  it('goes by the name of a loan typed without a payment, and leads to it', () => {
    const s = setup();
    const id = s.item({ name: 'Home mortgage', kind: 'loan', balanceCents: 36_000_000 });
    s.rule(id, 'MTG 8841');
    s.monthly('MTG 8841 PAYMENT', '2026-11-12', 214500);
    expect(overview(s).everyMonth).toMatchObject([
      { source: 'found', itemId: id, merchant: 'MTG 8841 PAYMENT', name: 'Home mortgage', payee: 'MTG 8841 PAYMENT', amountCents: 214500, href: `${PLACES.bills.href}/${id}` },
    ]);
  });

  it.each([1, 15, 29, 31])('due on day %i, spent and still due add up to the same on every day of every month', (day) => {
    const s = setup();
    const on = (month: string) => `${month}-${String(Math.min(day, Number(monthEnd(month).slice(8)))).padStart(2, '0')}`;
    for (const month of ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12']) s.row({ merchant: 'STREAMBOX', date: on(month), cents: -1899 });
    for (let today = '2027-01-01'; today <= '2027-03-31'; today = addDaysIso(today, 1)) {
      const month = today.slice(0, 7);
      if (today === on(month)) s.row({ merchant: 'STREAMBOX', date: today, cents: -1899 });
      // The bank's news reaches today.
      s.row({ merchant: 'TFR', date: today, cents: -100, transfer: true });
      expect([today, due(s, today)]).toEqual([today, today >= on(month) ? 0 : 1899]);
    }
  });

  it('gives every upcoming row its own id', () => {
    const s = setup();
    for (const date of ['2026-09-10', '2026-10-08', '2026-11-05']) s.row({ merchant: 'CLEANING CREW', date, cents: -8000 });
    const ids = overview(s, '2026-12-01').upcoming.flatMap((block) => block.rows.map((row) => row.id));
    expect(new Set(ids).size).toBe(2);
  });
});

describe('a typed bill', () => {
  it('covers its own charge: one row, at the typed item’s address', () => {
    const s = setup();
    const id = s.item({ name: 'Streambox', cycle: 'monthly', cents: 1899, since: '2025-01-20' });
    s.monthly('STREAMBOX.COM', '2026-11-20', 1899);
    expect(overview(s)).toMatchObject({
      ask: [],
      everyMonth: [{ id: `item:${id}`, source: 'typed', itemId: id, name: 'Streambox', nextDate: '2026-12-20', paid: false, href: `${PLACES.bills.href}/${id}` }],
      everyMonthCents: 1899,
    });
    expect(upcoming(s)).toEqual([['2026-12', 1899, ['Streambox 2026-12-20']]]);
  });

  it('covers a varying charge too, so nothing is asked', () => {
    const s = setup();
    s.item({ name: 'Lake Hydro', kind: 'contract', cycle: 'monthly', cents: 9000, since: '2025-01-20' });
    s.monthly('LAKE HYDRO', '2026-11-20', [9000, 5400, 12100]);
    expect(overview(s)).toMatchObject({ ask: [], everyMonthCents: 9000 });
    expect(overview(s).everyMonth).toHaveLength(1);
  });

  it('is one bill with a steady charge of the same amount the bank calls something else', () => {
    const s = setup();
    s.item({ name: 'Gym', cycle: 'monthly', cents: 5500, since: '2025-01-22' });
    s.monthly('IRONWORKS FITNESS', '2026-11-20', 5500);
    expect(names(overview(s).everyMonth)).toEqual(['Gym']);
    expect(due(s)).toBe(5500);
  });

  it('is that one bill on any day of the month, when nothing else has the amount', () => {
    const s = setup();
    const id = s.item({ name: 'Internet', cycle: 'monthly', cents: 9200, since: '2026-10-18' });
    s.monthly('FASTNET 4417', '2026-11-03', 9200);
    expect(due(s, '2026-12-02')).toBe(9200);
    s.row({ merchant: 'FASTNET 4417', date: '2026-12-03', cents: -9200 });
    expect(due(s)).toBe(0);
    expect(overview(s)).toMatchObject({ everyMonth: [{ id: `item:${id}`, name: 'Internet', paid: true, nextDate: '2027-01-03' }], everyMonthCents: 9200 });
    expect(overview(s).everyMonth).toHaveLength(1);
  });

  it('is that one bill too when its due dates were typed one by one, marked paid or not', () => {
    const s = setup();
    const internet = s.item({ name: 'Internet', kind: 'bill' });
    const [, , december] = ['2026-10-28', '2026-11-28', '2026-12-28', '2027-01-28'].map((date) => s.installment(internet, date, 9200));
    s.monthly('FASTNET 4417', '2026-11-03', 9200);
    expect(due(s, '2026-12-02')).toBe(9200);
    s.row({ merchant: 'FASTNET 4417', date: '2026-12-03', cents: -9200 });
    expect(due(s)).toBe(0);
    expect(overview(s)).toMatchObject({ everyMonth: [{ name: 'Internet', paid: true, nextDate: '2027-01-28' }], everyMonthCents: 9200 });
    s.db.run(`update bill_installments set paid_at = '2026-12-10T15:00:00.000Z' where id = ${december}`);
    expect(billsFor({ today: TODAY, ownerUserId: null, viewer: s.household })).toMatchObject({ dueCents: 0, markedPaidCents: 0 });
  });

  it('stays apart on another day when two bills or two charges have the amount, or the charge varies', () => {
    const twoTyped = setup();
    for (const name of ['Internet', 'Cell plan']) twoTyped.item({ name, cycle: 'monthly', cents: 9200, since: '2026-10-18' });
    twoTyped.monthly('FASTNET 4417', '2026-12-03', 9200);
    expect(overview(twoTyped).everyMonth).toHaveLength(3);
    twoTyped.cleanup();
    const twoCharges = setup();
    twoCharges.item({ name: 'Internet', cycle: 'monthly', cents: 9200, since: '2026-10-18' });
    for (const merchant of ['FASTNET 4417', 'IRONWORKS GYM']) twoCharges.monthly(merchant, '2026-12-03', 9200);
    expect(overview(twoCharges).everyMonth).toHaveLength(3);
    twoCharges.cleanup();
    const varies = setup();
    varies.item({ name: 'Internet', cycle: 'monthly', cents: 9200, since: '2026-10-18' });
    varies.monthly('LAKE HYDRO', '2026-12-03', [4100, 9200, 14000]);
    expect(overview(varies)).toMatchObject({ everyMonth: [{ name: 'Internet' }], ask: [{ merchant: 'LAKE HYDRO' }] });
  });

  it('due dates already paid at one store do not take another store’s charge of the same amount', () => {
    const s = setup();
    const water = s.item({ name: 'Water', kind: 'bill' });
    s.installment(water, '2026-10-20', 5500);
    s.installment(water, '2026-11-20', 5500, { txnId: s.row({ merchant: 'CITY HALL', date: '2026-11-19', cents: -5500 }) });
    s.installment(water, '2026-12-20', 5500);
    s.monthly('IRONWORKS GYM', '2026-12-03', 5500);
    expect(names(overview(s).everyMonth)).toEqual(['IRONWORKS GYM', 'Water']);
    expect(due(s)).toBe(5500 + 5500);
  });

  it.each([1, 3, 31])('typed for the 18th and charged on day %i, spent and still due add up to the same every day', (day) => {
    for (const dated of [false, true]) {
      const s = setup();
      const on = (month: string, wanted: number) => `${month}-${String(Math.min(wanted, Number(monthEnd(month).slice(8)))).padStart(2, '0')}`;
      const months = ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03', '2027-04'];
      if (dated) {
        const internet = s.item({ name: 'Internet', kind: 'bill' });
        for (const month of months) s.installment(internet, on(month, 18), 9200);
      } else s.item({ name: 'Internet', cycle: 'monthly', cents: 9200, since: '2026-08-18' });
      for (const month of months.slice(0, 5)) s.row({ merchant: 'FASTNET 4417', date: on(month, day), cents: -9200 });
      for (let today = '2027-01-01'; today <= '2027-02-28'; today = addDaysIso(today, 1)) {
        const month = today.slice(0, 7);
        if (today === on(month, day)) s.row({ merchant: 'FASTNET 4417', date: today, cents: -9200 });
        s.row({ merchant: 'TFR', date: today, cents: -100, transfer: true });
        expect([dated, today, due(s, today)]).toEqual([dated, today, today >= on(month, day) ? 0 : 9200]);
      }
      s.cleanup();
      f = null;
    }
  });

  it('leaves the charge of a loan typed without a payment to the loan', () => {
    const s = setup();
    const id = s.item({ name: 'Car loan', kind: 'loan', balanceCents: 1_000_000 });
    s.rule(id, 'NORTH AUTO');
    s.monthly('NORTH AUTO FINANCE', '2026-12-03', 30000);
    s.item({ name: 'Music lessons', cycle: 'monthly', cents: 30000, since: '2026-10-18' });
    expect(names(overview(s).everyMonth)).toEqual(['Car loan', 'Music lessons']);
  });

  it('leaves a second charge from the same company its own row', () => {
    const s = setup();
    s.item({ name: 'Phone', vendor: 'Maple Telecom', cycle: 'monthly', cents: 5000, since: '2025-01-20' });
    s.monthly('MAPLE TELECOM MOBILE', '2026-11-20', 5000);
    s.monthly('MAPLE TELECOM HOME', '2026-11-25', 9500);
    expect(overview(s)).toMatchObject({ everyMonth: [{ merchant: 'MAPLE TELECOM HOME' }, { name: 'Phone' }], everyMonthCents: 14500 });
  });

  it('two typed for one store each take their own charge', () => {
    const s = setup();
    s.item({ name: 'Cloud storage', vendor: 'Orchard', cycle: 'monthly', cents: 399, since: '2025-01-04' });
    s.item({ name: 'Orchard Music', vendor: 'Orchard', cycle: 'monthly', cents: 1299, since: '2025-01-18' });
    for (const month of ['2026-09', '2026-10', '2026-11']) {
      s.row({ merchant: 'ORCHARD.COM/BILL', date: `${month}-04`, cents: -399 });
      s.row({ merchant: 'ORCHARD.COM/BILL', date: `${month}-18`, cents: -1299 });
    }
    s.row({ merchant: 'ORCHARD.COM/BILL', date: '2026-12-04', cents: -399 });
    expect(overview(s)).toMatchObject({ ask: [], everyMonth: [{ name: 'Orchard Music', paid: false }, { name: 'Cloud storage', paid: true }] });
    expect(due(s)).toBe(1299);
  });

  it('moves from due to paid when its charge arrives, whatever the store is called', () => {
    const s = setup();
    s.item({ name: 'Internet plan', cycle: 'monthly', cents: 9200, since: '2026-10-09' });
    expect(due(s, '2026-12-08')).toBe(9200);
    s.row({ merchant: 'FASTNET 4417', date: '2026-12-09', cents: -9200 });
    expect(due(s)).toBe(0);
    expect(overview(s).everyMonth).toMatchObject([{ paid: true, nextDate: '2027-01-09' }]);
  });

  it('a yearly one is due in its month only, and counts a twelfth', () => {
    const s = setup();
    s.item({ name: 'Car club', cycle: 'annual', cents: 12000, since: '2024-12-20', ends: '2027-12-20' });
    s.item({ name: 'Domain', cycle: 'annual', cents: 2400, since: '2024-06-20' });
    expect(overview(s)).toMatchObject({
      everyMonth: [
        { name: 'Car club', cadence: 'yearly', amountCents: 12000, nextDate: '2026-12-20', cancelBy: '2027-12-20' },
        { name: 'Domain', cadence: 'yearly', nextDate: '2027-06-20', cancelBy: null },
      ],
      everyMonthCents: 1200,
    });
    expect(due(s)).toBe(12000);
    s.row({ merchant: 'CAR CLUB', date: '2026-12-10', cents: -12000 });
    expect(due(s)).toBe(0);
    expect(overview(s).everyMonth[0]).toMatchObject({ paid: true, nextDate: '2027-12-20' });
  });

  it('that has ended is gone, and one that ends before its next charge owes nothing more', () => {
    const s = setup();
    s.item({ name: 'Old plan', cycle: 'monthly', cents: 900, since: '2025-01-20', ends: '2026-12-01' });
    s.item({ name: 'Ending plan', cycle: 'monthly', cents: 700, since: '2025-01-20', ends: '2026-12-15' });
    expect(names(overview(s).everyMonth)).toEqual(['Ending plan']);
    expect(due(s)).toBe(0);
  });

  it('takes the bank’s steady price over the typed one', () => {
    const s = setup();
    s.item({ name: 'Streambox', cycle: 'monthly', cents: 1599, since: '2025-01-20' });
    s.monthly('STREAMBOX', '2026-11-20', 1899);
    expect(overview(s).everyMonth).toMatchObject([{ amountCents: 1899 }]);
  });

  it('needs an amount above zero and a cycle, and is not a warranty', () => {
    const s = setup();
    s.item({ name: 'Free trial', cycle: 'monthly', cents: 0 });
    s.item({ name: 'No cycle', cents: 900 });
    s.item({ name: 'No amount', cycle: 'monthly' });
    s.item({ name: 'Fridge cover', kind: 'warranty', cycle: 'monthly', cents: 900 });
    expect(due(s)).toBe(0);
    expect(billsOverview({ today: TODAY, viewer: s.household })).toMatchObject({ ask: [], upcoming: [], everyMonth: [] });
  });

  it('a membership at a grocery store is not paid by the groceries', () => {
    const s = setup();
    s.item({ name: 'Warehouse membership', vendor: 'Maple Grocer', cycle: 'annual', cents: 6000, since: '2024-12-20' });
    for (let day = 1; day <= 9; day += 1) s.row({ date: `2026-12-0${day}`, cents: -5800 - day * 13 });
    expect(due(s)).toBe(6000);
  });
});

describe('a loan payment', () => {
  it('is in the list with its loan, once, and is paid by the linked row', () => {
    const s = setup();
    const id = s.item({ name: 'Home mortgage', kind: 'loan', vendor: 'Maple Bank', cycle: 'monthly', cents: 214500, balanceCents: 36_000_000, since: '2024-05-12' });
    s.rule(id, 'MTG 8841');
    const rows = s.monthly('MTG 8841 PAYMENT', '2026-11-12', 214500);
    rows.forEach((txn) => s.linkLoan(txn, id, 214500));
    expect(overview(s)).toMatchObject({ ask: [], everyMonth: [{ name: 'Home mortgage', payee: 'Maple Bank', amountCents: 214500, nextDate: '2026-12-12' }], everyMonthCents: 214500 });
    expect(due(s)).toBe(214500);
    s.linkLoan(s.row({ merchant: 'MTG 8841 PAYMENT', date: '2026-12-10', cents: -214500 }), id, 214500);
    expect(due(s)).toBe(0);
  });

  it('paid in halves owes the other half', () => {
    const s = setup();
    const id = s.item({ name: 'Home mortgage', kind: 'loan', cycle: 'monthly', cents: 200000, balanceCents: 36_000_000, since: '2024-05-12' });
    for (const date of ['2026-10-02', '2026-10-16', '2026-10-30', '2026-11-13', '2026-11-27']) {
      s.linkLoan(s.row({ merchant: 'MTG 8841', date, cents: -100000 }), id, 100000);
    }
    expect(due(s)).toBe(200000);
    s.linkLoan(s.row({ merchant: 'MTG 8841', date: '2026-12-10', cents: -100000 }), id, 100000);
    expect(due(s)).toBe(100000);
  });

  it('a loan paid as a transfer stays in the list and out of what is still due', () => {
    const s = setup();
    const id = s.item({ name: 'Car loan', kind: 'loan', cycle: 'monthly', cents: 41200, balanceCents: 1_100_000, since: '2024-05-12' });
    s.linkLoan(s.row({ merchant: 'TFR LOAN', date: '2026-11-12', cents: -41200, transfer: true }), id, 41200);
    expect(names(overview(s).everyMonth)).toEqual(['Car loan']);
    expect(due(s)).toBe(0);
  });

  it('money lent out and a loan paid off are not bills', () => {
    const s = setup();
    s.item({ name: 'Lent to a cousin', kind: 'loan', cycle: 'monthly', cents: 10000, balanceCents: 50000, direction: 'lent' });
    s.item({ name: 'Paid-off car', kind: 'loan', cycle: 'monthly', cents: 30000, balanceCents: 0 });
    expect(overview(s).everyMonth).toEqual([]);
  });
});

describe('a bill with due dates', () => {
  it('lists each unpaid date in its own month, an overdue one included, and none paid', () => {
    const s = setup();
    const water = s.item({ name: 'Water bill', kind: 'bill', vendor: 'City Hall' });
    s.installment(water, '2026-06-30', 6100); // Longer ago than the list looks.
    s.installment(water, '2026-10-30', 6200, { paidAt: '2026-10-29T15:00:00.000Z' });
    const late = s.installment(water, '2026-11-28', 6300);
    const next = s.installment(water, '2026-12-30', 6400);
    s.installment(water, '2027-02-28', 6500);
    expect(overview(s).upcoming).toMatchObject([
      { month: '2026-11', totalCents: 6300, rows: [{ id: `installment:${late}`, itemId: water, payee: 'City Hall', cadence: 'once' }] },
      { month: '2026-12', totalCents: 6400, rows: [{ id: `installment:${next}`, nextDate: '2026-12-30' }] },
    ]);
    expect(due(s)).toBe(12700);
    expect(overview(s).everyMonth).toEqual([]);
  });

  it('is not due again once the bank shows it paid, and a row a person unlinked does not count', () => {
    const s = setup();
    const water = s.item({ name: 'Water bill', kind: 'bill', vendor: 'City Hall' });
    const id = s.installment(water, '2026-12-12', 6400);
    s.row({ merchant: 'CITY HALL UTILITIES', date: '2026-12-09', cents: -6400 });
    expect(due(s)).toBe(0);
    expect(overview(s).upcoming).toEqual([]);
    s.db.run(`update bill_installments set unlinked_at = '2026-12-10T10:00:00.000Z' where id = ${id}`);
    expect(due(s)).toBe(6400);
  });

  it('with a date every month is an every-month bill, and its charges are not found again', () => {
    const s = setup();
    const daycare = s.item({ name: 'Daycare', kind: 'bill', vendor: 'Little Pines' });
    s.monthly('LITTLE PINES', '2026-12-03', 60000);
    for (const month of ['2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02']) s.installment(daycare, `${month}-03`, 60000);
    const { everyMonth, everyMonthCents, ask } = overview(s);
    expect(everyMonth).toMatchObject([{ name: 'Daycare', cadence: 'monthly', amountCents: 60000, nextDate: '2027-01-03', paid: true }]);
    expect(everyMonthCents).toBe(60000);
    expect(ask).toEqual([]);
    expect(upcoming(s)).toEqual([['2027-01', 60000, ['Daycare 2027-01-03']]]);
  });
});

describe('whose bills', () => {
  it('a person sees their own typed bills and charges; a self viewer never sees more', () => {
    const s = setup();
    s.item({ name: 'Alex plan', cycle: 'monthly', cents: 1000, since: '2025-01-20', owner: s.alex });
    s.item({ name: 'Sam plan', cycle: 'monthly', cents: 2000, since: '2025-01-20', owner: s.sam });
    s.monthly('STREAMBOX', '2026-11-20', 1899, { person: s.sam });
    s.monthly('IRONWORKS GYM', '2026-11-20', 5500);
    expect(due(s)).toBe(1000 + 2000 + 1899 + 5500);
    expect(due(s, TODAY, s.sam)).toBe(3899);
    const own = billsFor({ today: TODAY, ownerUserId: s.alex, viewer: s.selfOnly(s.sam) });
    expect(own.dueCents).toBe(3899);
    expect(names(billsOverview({ today: TODAY, viewer: s.selfOnly(s.sam) }).everyMonth)).toEqual(['Sam plan', 'STREAMBOX']);
  });
});
