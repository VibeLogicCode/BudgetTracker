import { afterEach, describe, expect, it } from 'vitest';
import { household, type Household } from '../helpers/ledger';
import { groupsFrom, type Group } from '@/app/(app)/budgets/lines';
import { budgetProgress, saveBudgetRow } from '@/lib/budgets';

const MONTH = '2026-03';

let h: Household | null = null;
afterEach(() => {
  h?.t.cleanup();
  h = null;
});

function setup() {
  h = household();
  const { add, category, sam } = h;
  const spend = (name: string, cents: number) => add('CORNER SHOP', -cents, { categoryId: category(name), person: sam.id, date: `${MONTH}-10`, source: 'manual' });
  const save = (name: string, amountCents: number | null) =>
    saveBudgetRow({ scope: 'household', userId: null, categoryId: category(name), month: MONTH, amountCents });
  const read = (over: Partial<Parameters<typeof groupsFrom>[1]> = {}) =>
    groupsFrom(budgetProgress(MONTH), { today: `${MONTH}-18`, suggested: new Map(), rollsOver: () => false, savingFor: new Map(), ...over });
  const group = (groups: Group[], name: string) => groups.find((one) => one.name === name) as Group;
  return { ...h, spend, save, read, group };
}

describe('groupsFrom', () => {
  it('puts the categories under their group, and "Everything else" last', () => {
    const { spend, save, read, group, category } = setup();
    spend('Groceries', 42000);
    spend('Food', 1500);
    save('Groceries', 60000);

    const food = group(read(), 'Food');
    expect(food).toMatchObject({ spentCents: 43500, limitCents: 60000, own: null, idle: false });
    expect(food.lines[0]).toMatchObject({ categoryId: category('Groceries'), spentCents: 42000, limitCents: 60000 });
    // Filed under Food itself: no budget of its own, so only its own spending.
    expect(food.lines.at(-1)).toMatchObject({
      categoryId: category('Food'),
      name: 'Everything else in Food',
      spentCents: 1500,
      limitCents: null,
      listIds: [category('Food')],
      idle: false,
    });
  });

  it('lets a budgeted "Everything else" answer for the categories that have none', () => {
    const { spend, save, read, group, category } = setup();
    spend('Restaurants', 9000);
    spend('Food', 1500);
    save('Groceries', 60000);
    save('Food', 20000);

    const rest = group(read(), 'Food').lines.at(-1)!;
    expect(rest).toMatchObject({ spentCents: 10500, limitCents: 20000 });
    expect(rest.listIds).toEqual(expect.arrayContaining([category('Food'), category('Restaurants')]));
    expect(rest.listIds).not.toContain(category('Groceries'));
  });

  it('marks what has no budget and no spending, so the page can leave it out until editing', () => {
    const { spend, read, group } = setup();
    spend('Groceries', 42000);
    const groups = read();
    const food = group(groups, 'Food');
    expect(food.lines.filter((line) => !line.idle).map((line) => line.name)).toEqual(['Groceries']);
    expect(group(groups, 'Housing').idle).toBe(true);
  });

  it('a category with nothing under it is its own row', () => {
    const { spend, save, read, category, t } = setup();
    t.sqlite.prepare('update categories set parent_id = null where id = ?').run(category('Gifts'));
    spend('Gifts', 2500);
    save('Gifts', 5000);
    const gifts = read().find((one) => one.name === 'Gifts')!;
    expect(gifts.lines).toEqual([]);
    expect(gifts.own).toMatchObject({ categoryId: category('Gifts'), spentCents: 2500, baseCents: 5000 });
  });

  it('carries the suggestion, the rollover and what it saves for, by category', () => {
    const { save, read, group, category } = setup();
    save('Property Tax', 30000);
    const id = category('Property Tax');
    const line = group(
      read({
        suggested: new Map([[id, 31000]]),
        rollsOver: (one) => one === id,
        savingFor: new Map([
          [id, { categoryId: id, itemId: 1, itemName: 'City tax', dueDate: '2026-06-30', targetCents: 180000, carriedCents: 45000 }],
        ]),
      }),
      'Housing',
    ).lines.find((one) => one.categoryId === id);
    expect(line).toMatchObject({ suggestedCents: 31000, rollsOver: true, savingFor: { name: 'City tax', by: 'Jun 30', targetCents: 180000 } });
  });

  it('never suggests a budget for an archived category', () => {
    const { spend, read, group, category, t } = setup();
    spend('Groceries', 42000);
    const id = category('Groceries');
    t.sqlite.prepare('update categories set is_archived = 1 where id = ?').run(id);
    const line = group(read({ suggested: new Map([[id, 40000]]) }), 'Food').lines.find((one) => one.categoryId === id);
    expect(line).toMatchObject({ archived: true, suggestedCents: null });
  });
});
