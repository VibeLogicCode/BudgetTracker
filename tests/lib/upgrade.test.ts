import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSeededTestDb } from '../helpers/db';
import { household, type Household } from '../helpers/ledger';
import { archiveCategory } from '@/lib/categories';
import { keepFiling, storeMemory, switchedStores } from '@/lib/categorize/next-time';
import { openMonths } from '@/lib/month-close';
import { reviewStores } from '@/lib/review';
import { getSavingsTarget, saveSavingsTarget, savingsProgress, savingsTargetsFor } from '@/lib/savings-target';
import { getSetting } from '@/lib/settings';
import { runUpgradeSteps, UPGRADE_STEPS } from '@/lib/upgrade';

let h: Household | null = null;
afterEach(() => {
  vi.restoreAllMocks();
  h?.t.cleanup();
  h = null;
});
const start = () => (h = household());
const NOW = new Date('2026-03-15T09:00:00.000Z');
const LATER = new Date('2026-04-20T09:00:00.000Z');

const closures = (house: Household) =>
  house.t.sqlite.prepare('select month, closed_by as by, closed_at as at, summary_sent_at as sent from month_closures order by month').all() as {
    month: string;
    by: number | null;
    at: string;
    sent: string | null;
  }[];

function personalLimit(house: Household, userId: number, category: string, amount: number | null, month: string): void {
  house.t.sqlite
    .prepare("insert into budgets (scope, user_id, category_id, amount_cents, effective_month, created_at) values ('personal', ?, ?, ?, ?, '2026-01-01')")
    .run(userId, house.category(category), amount, month);
}

/** Months of history, filed by hand the way a household does it, with nothing the new version added. */
function oldHousehold(): Household {
  const house = start();
  const { add, rule, category, alex, sam } = house;
  const manual = (merchant: string, name: string, times: number, date: string, amount = -2500) => {
    for (let i = 0; i < times; i += 1) add(merchant, amount - i, { date, categoryId: category(name), source: 'manual' });
  };
  // Its own rule files it under Shopping, though Gifts came up more often.
  rule('LAKE OUTFITTERS', 'exact', 'category', { categoryId: category('Shopping'), by: sam });
  manual('LAKE OUTFITTERS', 'Shopping', 2, '2025-11-04');
  manual('LAKE OUTFITTERS', 'Gifts', 3, '2025-12-04');
  // Two spellings of one store, one category each, and no rule on the store itself.
  rule('NORTH KIOSK DOWNTOWN', 'exact', 'rename', { renameTo: 'North Kiosk' });
  manual('NORTH KIOSK', 'Coffee', 3, '2026-01-10');
  manual('NORTH KIOSK DOWNTOWN', 'Groceries', 1, '2026-02-10');
  // One category however often, a store that already asks, and one on the mixed list.
  manual('CORNER BISTRO', 'Restaurants', 6, '2026-02-11');
  rule('FARM STAND', 'exact', 'always_ask');
  manual('FARM STAND', 'Groceries', 1, '2026-02-12');
  manual('FARM STAND', 'Gifts', 1, '2026-02-13');
  manual('COSTCO', 'Groceries', 2, '2026-02-14');
  manual('COSTCO', 'Shopping', 2, '2026-02-15');
  personalLimit(house, alex.id, 'Coffee', 4000, '2026-01');
  return house;
}

describe('runUpgradeSteps', () => {
  it('makes the stores filed under two categories ask, and says where each filed before', () => {
    const house = oldHousehold();
    const { alex, sam, rows, memories, category } = house;
    const before = rows();
    runUpgradeSteps(NOW);

    const asking = switchedStores(alex);
    expect(asking).toEqual([
      { key: 'LAKE OUTFITTERS', name: 'LAKE OUTFITTERS', fromCategoryId: category('Shopping') },
      { key: 'NORTH KIOSK', name: 'North Kiosk', fromCategoryId: category('Coffee') },
    ]);
    // Whoever wrote the store's rule can still change it.
    expect(memories().find((one) => one.pattern === 'LAKE OUTFITTERS')).toMatchObject({ kind: 'always_ask', by: sam.id });
    const memory = storeMemory(['NORTH KIOSK DOWNTOWN', 'CORNER BISTRO', 'COSTCO', 'FARM STAND']);
    expect([...memory.values()].map((one) => [one.nextTime.mode, one.switchedFrom])).toEqual([
      ['ask', category('Coffee')],
      ['unset', null],
      ['ask', null],
      ['ask', null],
    ]);
    // Nothing already filed moved, and nothing filed came back to Review.
    expect(rows()).toEqual(before);
    expect(reviewStores(alex).waiting).toBe(0);
    expect(keepFiling({ viewer: alex, storeKey: 'LAKE OUTFITTERS', at: NOW }).ok).toBe(true);
  });

  it("a store on the list that the household's own broad rule files asks only when it was filed two ways", () => {
    const { alex, add, rule, category } = start();
    const [shopping, gifts, groceries] = [category('Shopping'), category('Gifts'), category('Groceries')];
    rule('AMZN', 'contains', 'rename', { renameTo: 'Amazon' });
    rule('AMZN', 'contains', 'category', { categoryId: shopping });
    rule('WALMART', 'contains', 'category', { categoryId: groceries });
    // More often Gifts than what the rule says, and the rule is still where it filed until now.
    for (const categoryId of [gifts, gifts, shopping]) add('AMZN MKTP CA', -900, { categoryId, source: 'manual' });
    for (let i = 0; i < 3; i += 1) add('WALMART.CA', -900, { categoryId: groceries, source: 'manual' });
    runUpgradeSteps(NOW);
    expect(switchedStores(alex)).toEqual([{ key: 'AMAZON', name: 'Amazon', fromCategoryId: shopping }]);
    const memory = storeMemory(['AMZN MKTP CA', 'WALMART.CA']);
    expect(memory.get('AMZN MKTP CA')?.nextTime).toEqual({ mode: 'ask' });
    expect(memory.get('WALMART.CA')?.nextTime).toEqual({ mode: 'file', categoryId: groceries });
  });

  it('does not count a purchase an amount rule files, a transfer, a split, a guess or an archived category', () => {
    const { t, alex, add, rule, category } = start();
    const [groceries, gifts, utilities, coffee] = ['Groceries', 'Gifts', 'Utilities', 'Coffee'].map((name) => category(name)) as [number, number, number, number];
    rule('MAPLE MUTUAL', 'exact', 'category', { categoryId: utilities, min: 12000, max: 15000 });
    add('MAPLE MUTUAL', -13000, { categoryId: utilities, source: 'manual' });
    add('MAPLE MUTUAL', -500, { categoryId: gifts, source: 'manual' });
    add('CORNER BISTRO', -900, { categoryId: groceries, source: 'manual' });
    add('CORNER BISTRO', -900, { categoryId: gifts, source: 'manual', isTransfer: true });
    add('CORNER BISTRO', -900, { categoryId: gifts, source: 'bayes' });
    add('CORNER BISTRO', -900, { categoryId: coffee, source: 'manual' });
    const split = add('CORNER BISTRO', -900, { categoryId: gifts, source: 'manual' });
    t.sqlite
      .prepare("insert into transaction_splits (txn_id, category_id, amount_cents, created_at) values (?, ?, -400, '2026-03-10'), (?, ?, -500, '2026-03-10')")
      .run(split, groceries, split, gifts);
    add('', -100, { categoryId: groceries, source: 'manual' });
    add('', -100, { categoryId: gifts, source: 'manual' });
    archiveCategory(coffee, true);
    runUpgradeSteps(NOW);
    expect(switchedStores(alex)).toEqual([]);
  });

  it('closes every month that has ended, with its summary marked sent, and nothing else', () => {
    const house = oldHousehold();
    house.t.sqlite
      .prepare("insert into month_closures (month, closed_by, closed_at, summary_sent_at) values ('2025-12', ?, '2026-01-04T12:00:00.000Z', null)")
      .run(house.alex.id);
    expect(openMonths(NOW)).toHaveLength(3);
    runUpgradeSteps(NOW);
    const at = NOW.toISOString();
    expect(closures(house)).toEqual([
      { month: '2025-11', by: null, at, sent: at },
      { month: '2025-12', by: house.alex.id, at: '2026-01-04T12:00:00.000Z', sent: at },
      { month: '2026-01', by: null, at, sent: at },
      { month: '2026-02', by: null, at, sent: at },
    ]);
    expect(openMonths(NOW)).toEqual([]);
    expect(house.t.sqlite.prepare('select count(*) as n from notification_outbox').get()).toEqual({ n: 0 });
  });

  it('turns personal budgets on only where somebody has a limit now', () => {
    for (const [amounts, value] of [
      [[4000], 'on'],
      [[4000, null], 'off'],
      [[], 'off'],
    ] as const) {
      const house = start();
      amounts.forEach((amount, n) => personalLimit(house, house.alex.id, 'Coffee', amount, `2026-0${n + 1}`));
      runUpgradeSteps(NOW);
      expect(getSetting('personal_budgets')).toBe(value);
      house.t.cleanup();
    }
  });

  describe('savings targets that counted for one month each', () => {
    const month = (n: number) => `2025-${String(n).padStart(2, '0')}`;
    /** What the household sees after the upgrade in March 2026, month by month. */
    const inForce = (set: string[], months: string[]) => {
      const house = start();
      for (const one of set) saveSavingsTarget({ month: one, mode: 'amount', value: 90000 });
      runUpgradeSteps(NOW);
      // Home and Reports read a run of months, the monthly summary one month at a time.
      const run = savingsTargetsFor(months.map((one) => ({ month: one, incomeCents: 500000 })));
      for (const one of months) expect(savingsProgress(one, house.alex).targetCents, one).toBe(run.get(one));
      house.t.cleanup();
      return months.filter((one) => run.get(one) !== null);
    };

    it('ends one that was only for its month', () => {
      expect(inForce(['2025-05'], [month(4), month(5), month(6), month(12), '2026-03', '2026-04'])).toEqual(['2025-05']);
    });

    it('keeps the months in between that had one, and those that had none', () => {
      expect(inForce([month(5), month(6), month(9)], [5, 6, 7, 8, 9, 10].map(month))).toEqual([month(5), month(6), month(9)]);
    });

    it('lets the last carry on for a household that set one every month', () => {
      expect(inForce(['2026-01', '2026-02', '2026-03'], ['2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-12'])).toEqual(['2026-01', '2026-02', '2026-03', '2026-04', '2026-12']);
    });

    it('lets last month’s carry on when this month has none yet, and no older one', () => {
      expect(inForce(['2025-12', '2026-01', '2026-02'], ['2026-02', '2026-03', '2026-12'])).toEqual(['2026-02', '2026-03', '2026-12']);
      expect(inForce(['2025-12', '2026-01'], ['2025-12', '2026-01', '2026-02', '2026-03'])).toEqual(['2025-12', '2026-01']);
    });

    it('one set ahead carries on from its month, and this month’s stops before it', () => {
      expect(inForce(['2026-03', '2026-05'], ['2026-03', '2026-04', '2026-05', '2026-06'])).toEqual(['2026-03', '2026-05', '2026-06']);
    });

    it('happens once: a target set afterwards carries on', () => {
      start();
      runUpgradeSteps(NOW);
      saveSavingsTarget({ month: '2026-03', mode: 'percent', value: 10 });
      runUpgradeSteps(LATER);
      expect(getSavingsTarget('2026-08')).toMatchObject({ month: '2026-03', value: 10 });
    });
  });

  it('runs once: a later start changes nothing, whatever happened since', () => {
    const house = oldHousehold();
    runUpgradeSteps(NOW);
    // The household answers, files two more ways and lets another month pass.
    keepFiling({ viewer: house.alex, storeKey: 'LAKE OUTFITTERS', at: NOW });
    house.t.sqlite.prepare("update settings set value = 'off' where key = 'personal_budgets'").run();
    house.add('CORNER BISTRO', -900, { date: '2026-04-02', categoryId: house.category('Gifts'), source: 'manual' });
    const dump = () => ({ ...house.state(), closures: closures(house), settings: house.t.sqlite.prepare('select * from settings order by key').all() });
    const before = dump();
    runUpgradeSteps(LATER);
    expect(dump()).toEqual(before);
  });

  it('finishes at the next start when it stopped after the first step', () => {
    const house = oldHousehold();
    const { sqlite } = house.t;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    sqlite.exec("create trigger stop_here before insert on month_closures begin select raise(abort, 'stopped'); end");
    runUpgradeSteps(NOW);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(UPGRADE_STEPS.map((step) => getSetting(step.key) !== null)).toEqual([true, false, true, true]);
    expect(closures(house)).toEqual([]);
    const { rules } = house.state();

    sqlite.exec('drop trigger stop_here');
    runUpgradeSteps(LATER);
    expect(UPGRADE_STEPS.every((step) => getSetting(step.key) !== null)).toBe(true);
    expect(closures(house).map((row) => row.month)).toEqual(['2025-11', '2025-12', '2026-01', '2026-02', '2026-03']);
    expect(house.state().rules).toEqual(rules);
  });

  it('leaves no half of a step behind', () => {
    const house = oldHousehold();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = house.state();
    house.t.sqlite.exec(
      "create trigger stop_here before insert on merchant_rules when new.pattern = 'NORTH KIOSK' begin select raise(abort, 'stopped'); end",
    );
    runUpgradeSteps(NOW);
    expect(house.state()).toEqual(before);
    expect(getSetting('upgrade_stores_ask')).toBeNull();
  });

  it('marks a new install done and does nothing in it, now or once people start filing', () => {
    const t = createSeededTestDb();
    try {
      const dump = () => ({
        rules: t.sqlite.prepare('select * from merchant_rules').all(),
        settings: t.sqlite.prepare("select key from settings where key like 'upgrade%' or key = 'personal_budgets' order by key").all(),
        closures: t.sqlite.prepare('select * from month_closures').all(),
      });
      runUpgradeSteps(NOW);
      expect(dump()).toEqual({ rules: [], settings: UPGRADE_STEPS.map((step) => ({ key: step.key })).sort((a, b) => a.key.localeCompare(b.key)), closures: [] });
    } finally {
      t.cleanup();
    }
  });
});
