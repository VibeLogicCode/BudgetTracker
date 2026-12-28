import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { household, type Household } from '../helpers/ledger';
import type { Viewer } from '@/lib/auth/viewer';
import type { SessionUser } from '@/lib/auth/session';

/**
 * A self-only member can set a category and a note on their own purchases and change nothing else.
 * The menus hide the rest; this is the server. Every server action under src/app/(app) is called as
 * such a member, with a form that works for an adult, and the database has to come out the same.
 *
 * A new action is covered the moment it exists. One that a self-only member may really use belongs
 * in ALLOWED, with a reason.
 */

let currentUser: SessionUser = { id: 1, name: 'Alex', username: 'alex', role: 'admin', visibility: 'household' };

vi.mock('@/lib/auth/session', async (original) => ({
  ...(await original<typeof import('@/lib/auth/session')>()),
  requireUser: async () => currentUser,
  requireAdmin: async () => {
    if (currentUser.role !== 'admin') throw new Error('NEXT_REDIRECT');
    return currentUser;
  },
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' }),
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, revalidateTag: () => undefined }));

let h: Household | null = null;
afterEach(() => {
  h?.t.cleanup();
  h = null;
});

const ROOT = path.resolve(__dirname, '../..');
const APP = 'src/app/(app)';

function actionFiles(): string[] {
  return (fs.readdirSync(path.join(ROOT, APP), { recursive: true }) as string[])
    .map((file) => `${APP}/${file.replaceAll('\\', '/')}`)
    .filter((file) => file.endsWith('.ts') && /^\s*(['"])use server\1/.test(fs.readFileSync(path.join(ROOT, file), 'utf8')))
    .sort();
}

type Action = (...args: unknown[]) => Promise<unknown>;

async function actionsOf(file: string): Promise<[string, Action][]> {
  const loaded = (await import(/* @vite-ignore */ path.join(ROOT, file))) as Record<string, unknown>;
  return Object.entries(loaded).filter((entry): entry is [string, Action] => typeof entry[1] === 'function');
}

/** Their own purchases, and the settings of their own sign-in and messages. */
const ALLOWED: Record<string, string> = {
  setCategoryAction: 'a category on their own purchase',
  bulkCategorizeAction: 'a category on their own purchases',
  saveNoteAction: 'a note on their own purchase',
  bulkNoteAction: 'a note on their own purchases',
};

/** One of everything a form can name, all of it the self-only member's own where it has an owner. */
function seed(house: Household) {
  const { t, account, riley, sam, add, category } = house;
  const groceries = category('Groceries');
  const own = add('SNACK SHACK', -1250, { person: riley.id, categoryId: groceries, source: 'rule' });
  const guessed = add('SNACK SHACK', -1250, { person: riley.id, categoryId: groceries, source: 'bayes' });
  const linked = add('MAPLE AUTO FIN', -2000, { person: riley.id });
  const theirs = add('CORNER BISTRO', -3100, { person: sam.id });
  const one = (sql: string, ...values: unknown[]) => (t.sqlite.prepare(`${sql} returning id`).get(...values) as { id: number }).id;
  const item = (name: string, kind: string) => {
    const type = one("insert into warranty_item_types (name, is_subscription, kind, created_at) values (?, 0, ?, '2026-01-01')", `${name} type`, kind);
    return one(
      `insert into warranty_items (name, purchase_date, is_lifetime, owner_user_id, type_id, created_at, updated_at)
       values (?, '2026-01-01', 0, ?, ?, '2026-01-01', '2026-01-01')`,
      name,
      riley.id,
      type,
    );
  };
  const loan = item('Bike loan', 'loan');
  const bill = item('Club fee', 'bill');
  t.sqlite
    .prepare("insert into loan_payments (txn_id, item_id, amount_cents, applied_cents, source, created_at) values (?, ?, 2000, 0, 'manual', '2026-03-09')")
    .run(linked, loan);
  const installment = one("insert into bill_installments (item_id, due_date, amount_cents, created_at) values (?, '2026-03-12', 1250, '2026-01-01')", bill);
  const goal = one("insert into goals (name, owner_user_id, target_cents, created_at) values ('Skates', ?, 9000, '2026-01-01')", riley.id);
  const contribution = one(
    "insert into goal_contributions (goal_id, user_id, amount_cents, date, created_at) values (?, ?, 500, '2026-03-01', '2026-03-01')",
    goal,
    riley.id,
  );
  return { account, groceries, gifts: category('Gifts'), own, guessed, linked, theirs, loan, bill, installment, goal, contribution };
}

type Seeded = ReturnType<typeof seed>;

/** Fields shared by many actions, then what one action needs differently. */
function formFor(name: string, s: Seeded, viewer: Viewer): FormData {
  const base: Record<string, string> = {
    transactionId: String(s.own),
    txnId: String(s.own),
    ids: `${s.own},${s.guessed}`,
    categoryId: String(s.gifts),
    attributedUserId: '',
    notes: 'from the canteen',
    isTransfer: '1',
    mark: 'recurring',
    itemId: String(s.loan),
    installmentId: String(s.installment),
    goalId: String(s.goal),
    contributionId: String(s.contribution),
    accountId: String(s.account),
    normalizedMerchant: 'SNACK SHACK',
    merchant: 'SNACK SHACK',
    amount: '12.50',
    date: '2026-03-09',
    description: 'SNACK SHACK',
    name: 'Something new',
    month: '2026-03',
  };
  const over: Record<string, Record<string, string>> = {
    setCategoryAction: { teach: '1' },
    bulkCategorizeAction: { createRules: 'on' },
    bulkConfirmGroupAction: { scope: '', groupCategoryId: String(s.groceries) },
    bulkRecategorizeGroupAction: { scope: '', groupCategoryId: String(s.groceries), createRules: 'on' },
    bulkConfirmViewAction: { scope: '' },
    reviewMerchantGroupAction: { scope: 'review=1', decision: 'category', createRules: 'on' },
    renameTransactionAction: { displayName: 'Canteen', scope: 'one' },
    createLoanFromTransactionAction: { loanName: 'Lent out', loanDirection: 'lent' },
    unassignFromLoanAction: { transactionId: String(s.linked) },
    acceptGuessAction: { transactionId: String(s.guessed) },
    acceptAllGuessesAction: { ids: String(s.guessed) },
    dismissInsightAction: { key: `unusual:${s.own}` },
    unlinkLedgerTransactionAction: { txnId: String(s.linked), transactionId: String(s.linked) },
    assignToBillAction: { itemId: String(s.bill) },
    setBillCategoryAction: { itemId: String(s.bill) },
    saveSplitsAction: {
      parts: JSON.stringify([
        { categoryId: s.groceries, amountCents: -1000 },
        { categoryId: s.gifts, amountCents: -250 },
      ]),
    },
    createRulesFromRowAction: { person: '', amountMin: '', amountMax: '' },
    setAlwaysAskAction: { pattern: 'SNACK SHACK', matchType: 'exact' },
    createGoalAction: { owner: String(viewer.id), target: '90.00', targetDate: '' },
    archiveGoalAction: { archived: '1' },
    setLimitAction: { scope: 'personal', userId: String(viewer.id) },
    setRolloverAction: { scope: 'personal', userId: String(viewer.id), enabled: 'on' },
    setSavingsTargetAction: { mode: 'percent', value: '15' },
    saveLoanRuleAction: { merchantContains: 'SNACK SHACK', accountId: '' },
  };
  const form = new FormData();
  for (const [key, value] of Object.entries({ ...base, ...over[name] })) form.set(key, value);
  return form;
}

/** Redirects and refusals throw or return; either way the database is the answer. */
async function call(action: Action, form: FormData): Promise<unknown> {
  try {
    return await (action.length >= 2 ? action({}, form) : action(form));
  } catch (error) {
    return error;
  }
}

function dump(house: Household): Record<string, unknown[]> {
  const tables = house.t.sqlite.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name").all() as { name: string }[];
  return Object.fromEntries(tables.map(({ name }) => [name, house.t.sqlite.prepare(`select * from "${name}"`).all()]));
}

function as(viewer: Viewer, name: string): void {
  currentUser = { ...viewer, name, username: name.toLowerCase() };
}

/** Actions whose form above is proven to work, by running it as somebody who may. */
const PROVEN = [
  'manualEntryAction',
  'setCategoryAction',
  'setRowTransferAction',
  'setAttributionAction',
  'bulkCategorizeAction',
  'bulkTransferAction',
  'setRecurringMarkAction',
  'bulkRecurringMarkAction',
  'saveNoteAction',
  'bulkAssignToLoanAction',
  'bulkNoteAction',
  'bulkConfirmGroupAction',
  'bulkRecategorizeGroupAction',
  'bulkConfirmViewAction',
  'reviewMerchantGroupAction',
  'acceptGuessAction',
  'acceptAllGuessesAction',
  'applyToAllMatchingAction',
  'renameTransactionAction',
  'assignToLoanAction',
  'createLoanFromTransactionAction',
  'unassignFromLoanAction',
  'saveSplitsAction',
  'deleteTransactionAction',
  'assignToBillAction',
  'createRulesFromRowAction',
  'setAlwaysAskAction',
  'recordBillPaymentAction',
  'setBillCategoryAction',
  'dismissInsightAction',
  'createGoalAction',
  'addContributionAction',
  'archiveGoalAction',
  'deleteContributionAction',
  'setLimitAction',
  'setRolloverAction',
  'setSavingsTargetAction',
  'saveLoanRuleAction',
  'deleteWarrantyAction',
];

describe('what a self-only member can write', () => {
  const files = actionFiles();

  it('finds the action files', () => {
    expect(files).toContain(`${APP}/transactions/actions.ts`);
    expect(files.length).toBeGreaterThan(10);
  });

  it.each(files)('%s changes nothing for them', { timeout: 120_000 }, async (file) => {
    const house = (h = household());
    const seeded = seed(house);
    as(house.riley, 'Riley');
    const before = dump(house);
    for (const [name, action] of await actionsOf(file)) {
      if (name in ALLOWED) continue;
      await call(action, formFor(name, seeded, house.riley));
      expect(dump(house), `${name} in ${file} changed something`).toEqual(before);
    }
  });

  it('and the same forms do work for somebody who may', { timeout: 120_000 }, async () => {
    const idle: string[] = [];
    for (const file of files) {
      for (const [name, action] of await actionsOf(file)) {
        if (!PROVEN.includes(name)) continue;
        const house = (h = household());
        const form = formFor(name, seed(house), house.alex);
        as(house.alex, 'Alex');
        const before = JSON.stringify(dump(house));
        const result = await call(action, form);
        if (JSON.stringify(dump(house)) === before) idle.push(`${name}: ${result instanceof Error ? result.message : JSON.stringify(result)}`);
        house.t.cleanup();
        h = null;
      }
    }
    expect(idle).toEqual([]);
  });

  it.each(Object.keys(ALLOWED))('%s changes their own purchase only, and writes no rule', async (name) => {
    const { [name]: action } = (await import('@/app/(app)/transactions/actions')) as unknown as Record<string, Action | undefined>;
    if (action === undefined) return;
    const house = (h = household());
    const seeded = seed(house);
    as(house.riley, 'Riley');
    const before = dump(house);
    expect(await call(action, formFor(name, seeded, house.riley))).toMatchObject({ message: expect.any(String) });
    const after = dump(house);
    expect(house.row(seeded.own)).toMatchObject(name.includes('Note') ? { notes: 'from the canteen' } : { categoryId: seeded.gifts, source: 'manual' });
    // The purchase, what the guess learned from it, and the record that lets them undo it.
    const mine = ['transactions', 'bayes_tokens', 'bayes_category_totals', 'settings', 'changes', 'change_rows'];
    for (const table of Object.keys(before)) if (!mine.includes(table)) expect(after[table], table).toEqual(before[table]);
    const others = (rows: unknown[]) => (rows as { id: number }[]).filter((row) => row.id !== seeded.own && row.id !== seeded.guessed);
    expect(others(after.transactions ?? [])).toEqual(others(before.transactions ?? []));

    // The same form on somebody else's purchase changes nothing at all.
    const form = formFor(name, seeded, house.riley);
    form.set('transactionId', String(seeded.theirs));
    form.set('ids', `${seeded.own},${seeded.theirs}`);
    await call(action, form);
    expect(dump(house)).toEqual(after);
  });
});
