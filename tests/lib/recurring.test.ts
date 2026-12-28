import { describe, it, expect, afterEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { createAccount } from '@/lib/accounts';
import { createUser } from '@/lib/auth/users';
import type { Viewer } from '@/lib/auth/viewer';
import { nowIso } from '@/lib/clock';
import { addDaysIso } from '@/lib/dates';
import { billsOverview } from '@/lib/bills-list';
import { assignTransactionToLoan, saveLoanRule } from '@/lib/loans';
import { listRules, setRecurringMarks, setRuleDisabledFlag } from '@/lib/categorize/rules';
import { RECURRING_LATE_GRACE_DAYS } from '@/lib/predict/constants';
import {
  recurringCharges,
  recurringLoad,
  type RecurringCharges,
} from '@/lib/recurring';
import { createManualTransaction } from '@/lib/transactions';
import { createCategory } from '@/lib/categories';
import { setTransactionSplits } from '@/lib/splits';
import { createTestDb, type TestDb } from '../helpers/db';
import { HOUSEHOLD_VIEWER } from '@/lib/auth/viewer';

/**
 * F-05 (2026-09-02 review, v1.31.0). Every assertion here is about what a person would read on
 * the Recurring charges card and the two figures beside it -- a merchant's name, a cadence, an
 * amount, whether the app already knows about it.
 *
 * The one thing this suite asserts NEGATIVELY, repeatedly, is what the card is allowed to claim:
 * it lists cadences, it does not identify subscriptions. So there is no test here for "correctly
 * identifies Netflix as a subscription" -- there is no such judgement in the code to test.
 */
const TODAY = '2026-08-27';

let current: TestDb | null = null;
afterEach(() => {
  current?.cleanup();
  current = null;
});

interface Ctx {
  adultId: number;
  childId: number;
  accountId: number;
  visaId: number;
  /** One merchant, `count` charges, `gapDays` apart, newest `endsDaysAgo` before TODAY. */
  cadence(input: {
    merchant: string;
    count?: number;
    gapDays?: number;
    endsDaysAgo?: number;
    cents?: number;
    person?: number;
    accountId?: number;
    /** Amounts swing (double, half, `cents` itself last), so the rhythm is only ever asked about. */
    varies?: boolean;
  }): number[];
  spend(input: { merchant: string; date: string; cents: number; person?: number; isTransfer?: boolean; accountId?: number }): number;
  mark(merchant: string, mark: 'recurring' | 'not_recurring' | null): void;
  itemType(name: string, kind: 'subscription' | 'contract' | 'loan' | 'bill' | 'warranty'): number;
  item(input: {
    name: string;
    typeId: number;
    ownerUserId?: number;
    expiryDate?: string | null;
    billingCycle?: 'monthly' | 'annual' | null;
    billingAmountCents?: number | null;
    balanceCents?: number | null;
    vendor?: string | null;
  }): number;
}

async function setup(): Promise<Ctx> {
  current = createTestDb();
  const t = current;
  const adultId = (await createUser({ name: 'Person One', username: 'user-1', password: 'correct horse 9', role: 'admin' })).id;
  const childId = (await createUser({ name: 'Person Two', username: 'user-2', password: 'correct horse 9', role: 'member' })).id;
  const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adultId });
  const visaId = createAccount({ name: 'Travel Visa', type: 'credit', ownerUserId: adultId });

  const spend: Ctx['spend'] = (input) =>
    createManualTransaction({
      accountId: input.accountId ?? accountId,
      date: input.date,
      description: input.merchant,
      amountCents: input.cents,
      categoryId: null,
      attributedUserId: input.person ?? adultId,
      userId: adultId,
      actorRole: 'admin',
    });

  return {
    adultId,
    childId,
    accountId,
    visaId,
    mark: (merchant, mark) => {
      const result = setRecurringMarks({ merchants: [merchant], mark, userId: adultId, actorRole: 'admin' });
      if (!result.ok) throw new Error('unexpected refusal');
    },
    spend: (input) => {
      const id = spend(input);
      if (input.isTransfer) t.db.run(sql`update transactions set is_transfer = 1 where id = ${id}`);
      return id;
    },
    cadence: (input) => {
      const count = input.count ?? 13;
      const gapDays = input.gapDays ?? 30;
      const endsDaysAgo = input.endsDaysAgo ?? 3;
      return Array.from({ length: count }, (_unused, index) =>
        spend({
          merchant: input.merchant,
          date: addDaysIso(TODAY, -endsDaysAgo - (count - 1 - index) * gapDays),
          cents: -Math.round((input.cents ?? 1649) * (input.varies ? [1, 2, 0.5][(count - 1 - index) % 3]! : 1)),
          person: input.person,
          accountId: input.accountId,
        }),
      );
    },
    // The migrations already ship default types called Subscription/Contract/Loan, and the
    // name is UNIQUE -- so every type this suite makes gets its own suffix.
    itemType: (name, kind) =>
      t.db.get<{ id: number }>(sql`
        insert into warranty_item_types (name, is_subscription, kind, created_at)
        values (${`${name} ${Math.random().toString(36).slice(2, 8)}`}, ${kind === 'subscription' ? 1 : 0}, ${kind}, ${nowIso()})
        returning id`).id,
    item: (input) =>
      t.db.get<{ id: number }>(sql`
        insert into warranty_items
          (name, vendor, purchase_date, is_lifetime, warranty_months, expiry_date, owner_user_id, type_id,
           billing_cycle, billing_amount_cents, current_balance_cents, balance_updated_at, created_at, updated_at)
        -- warranty_months and expiry_date are set or NULL together (a table CHECK), so a term
        -- is supplied whenever the fixture asks for an end date.
        values (${input.name}, ${input.vendor ?? null}, '2024-01-01', 0,
                ${input.expiryDate === undefined || input.expiryDate === null ? null : 12},
                ${input.expiryDate ?? null},
                ${input.ownerUserId ?? adultId}, ${input.typeId}, ${input.billingCycle ?? null},
                ${input.billingAmountCents ?? null}, ${input.balanceCents ?? null},
                ${input.balanceCents === undefined || input.balanceCents === null ? null : nowIso()},
                ${nowIso()}, ${nowIso()})
        returning id`).id,
  };
}

const household = (id: number): Viewer => ({ id, role: 'admin', visibility: 'household' });
const selfOnly = (id: number): Viewer => ({ id, role: 'member', visibility: 'self' });
const rowsOf = (result: RecurringCharges) => [...result.known, ...result.looks, ...result.forming];
const read = (ctx: Ctx, over: Partial<Parameters<typeof recurringCharges>[0]> = {}) =>
  recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null, ...over });

describe('recurringCharges: what a person reads on the card', () => {
  it('names the merchant, the cadence, the last charge and how many charges it read', async () => {
    const ctx = await setup();
    const ids = ctx.cadence({ merchant: 'NETFLIX', cents: 1649, varies: true });
    const result = recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null });
    expect(result.known).toEqual([]);
    expect(result.looks).toEqual([
      {
        merchant: 'NETFLIX',
        tier: 'looks',
        knownBy: null,
        cadence: 'monthly',
        chargeCount: 13,
        typicalCents: 1649,
        lastAmountCents: 1649,
        lastDate: addDaysIso(TODAY, -3),
        // What Track prefills from: the NEWEST charge, not the first one found.
        transactionId: ids[ids.length - 1],
        tracked: null,
        accounts: [{ id: ctx.accountId, name: 'Chequing' }],
        // Spec 2026-10-06 §2.3: the last charge plus the median gap.
        nextExpected: addDaysIso(TODAY, 27),
        late: false,
        monthlyCents: 1649,
        priceRise: null,
      },
    ]);
  });

  it('lists a yearly cadence too, which needs more history than the proposal 12 months allowed', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'DOMAIN HOST', count: 3, gapDays: 365, endsDaysAgo: 6, cents: 2200 });
    const rows = rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }));
    expect(rows.map((row) => [row.merchant, row.cadence])).toEqual([['DOMAIN HOST', 'yearly']]);
  });

  it('says nothing about a merchant with no cadence, however often it is used', async () => {
    const ctx = await setup();
    for (let week = 0; week < 30; week += 1) {
      ctx.spend({ merchant: 'GROCERY STORE', date: addDaysIso(TODAY, -week * 7), cents: -8500 });
    }
    expect(rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }))).toEqual([]);
  });

  it('drops a cadence that stopped: a cancelled subscription is not a current commitment', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'OLD GYM', endsDaysAgo: 400 });
    expect(rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }))).toEqual([]);
  });

  it('puts a recorded rhythm under Known, and the rest under Looks by the biggest charge', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'SMALL THING', cents: 500, varies: true });
    ctx.cadence({ merchant: 'BIG THING', cents: 9900, varies: true });
    ctx.cadence({ merchant: 'RECORDED THING', cents: 20000 });
    ctx.item({ name: 'Recorded Thing', typeId: ctx.itemType('Subscription', 'subscription') });
    const result = read(ctx);
    expect(result.known.map((row) => [row.merchant, row.knownBy])).toEqual([['RECORDED THING', 'tracked']]);
    expect(result.looks.map((row) => row.merchant)).toEqual(['BIG THING', 'SMALL THING']);
  });

  /** Spec 2026-10-06 §2.2: the full page lists every row; the Insights card only counts. */
  it('lists every Looks row: there is no cap', async () => {
    const ctx = await setup();
    for (let n = 0; n < 16; n += 1) {
      ctx.cadence({ merchant: `MERCHANT ${String(n).padStart(2, '0')}`, count: 4, cents: 1000 + n, varies: true });
    }
    expect(read(ctx).looks).toHaveLength(16);
    expect(read(ctx).known).toEqual([]);
  });
});

describe('recurringCharges: what counts as a charge (SPEND_ROW_WHERE)', () => {
  it('a transfer between our own accounts is not a recurring charge', async () => {
    const ctx = await setup();
    for (let n = 12; n >= 0; n -= 1) {
      ctx.spend({ merchant: 'SAVINGS SWEEP', date: addDaysIso(TODAY, -3 - n * 30), cents: -50000, isTransfer: true });
    }
    expect(rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }))).toEqual([]);
  });

  it('a loan principal movement is not a recurring charge, however regular it is', async () => {
    const ctx = await setup();
    const typeId = ctx.itemType('Loan', 'loan');
    // 'lent' -- money going OUT to a loan we hold is cash becoming a receivable, never spend
    // (NOT_PRINCIPAL_MOVEMENT, src/lib/spend-where.ts). A standing monthly transfer to a
    // relative is exactly the shape a naive cadence scan would call a subscription.
    const loanId = ctx.item({ name: 'Loan to a relative', typeId, balanceCents: 5_000_000 });
    current!.db.run(sql`update warranty_items set loan_direction = 'lent' where id = ${loanId}`);
    for (const txnId of ctx.cadence({ merchant: 'E TRANSFER', cents: 40000 })) {
      assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: loanId });
    }
    expect(rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }))).toEqual([]);
  });

  it('a car payment IS a recurring charge -- money out on a loan we owe is real consumption', async () => {
    const ctx = await setup();
    const typeId = ctx.itemType('Loan', 'loan');
    const loanId = ctx.item({ name: 'Car loan', typeId, balanceCents: 5_000_000 });
    for (const txnId of ctx.cadence({ merchant: 'CAR LOAN CO', cents: 40000 })) {
      assignTransactionToLoan({ viewer: HOUSEHOLD_VIEWER, txnId, itemId: loanId });
    }
    const rows = rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }));
    expect(rows.map((row) => row.merchant)).toEqual(['CAR LOAN CO']);
  });
});

describe('recurringCharges: ruling R2, a self viewer sees only their own money', () => {
  it('a self-scoped member never receives another member recurring charge', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'ADULT SUBSCRIPTION', person: ctx.adultId });
    ctx.cadence({ merchant: 'CHILD SUBSCRIPTION', person: ctx.childId, cents: 999 });

    expect(
      rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null })).map((row) => row.merchant).sort(),
    ).toEqual(['ADULT SUBSCRIPTION', 'CHILD SUBSCRIPTION']);
    expect(
      rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: selfOnly(ctx.childId), accountId: null })).map((row) => row.merchant),
    ).toEqual(['CHILD SUBSCRIPTION']);
  });

  it('a self viewer own scope wins over the person the URL asks for (the S-01 shape)', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'ADULT SUBSCRIPTION', person: ctx.adultId });
    ctx.cadence({ merchant: 'CHILD SUBSCRIPTION', person: ctx.childId, cents: 999 });

    expect(
      rowsOf(recurringCharges({ today: TODAY, ownerUserId: ctx.adultId, viewer: selfOnly(ctx.childId), accountId: null })).map((row) => row.merchant),
    ).toEqual(['CHILD SUBSCRIPTION']);
  });

  it('a household viewer may still follow the dashboard person pill', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'ADULT SUBSCRIPTION', person: ctx.adultId });
    ctx.cadence({ merchant: 'CHILD SUBSCRIPTION', person: ctx.childId, cents: 999 });

    expect(
      rowsOf(recurringCharges({ today: TODAY, ownerUserId: ctx.childId, viewer: household(ctx.adultId), accountId: null })).map((row) => row.merchant),
    ).toEqual(['CHILD SUBSCRIPTION']);
  });
});

describe('recurringCharges: the tracked badge names what covers the merchant', () => {
  it('an enabled payment-matching rule counts, and names its item', async () => {
    const ctx = await setup();
    const typeId = ctx.itemType('Loan', 'loan');
    const loanId = ctx.item({ name: 'Car loan', typeId, balanceCents: 5_000_000 });
    // Charges first, THEN the rule: createManualTransaction runs applyPaymentMatchers, so a rule
    // that already existed would have linked every one of these to the loan as it was written.
    ctx.cadence({ merchant: 'CAR LOAN CO', cents: 40000 });
    saveLoanRule({ itemId: loanId, merchantContains: 'CAR LOAN', accountId: null, enabled: true });

    const rows = rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }));
    // The item is ALSO called 'Car loan', so its name would match this merchant on its own.
    // A rule wins the tie deliberately: it says what the app will do with the next charge,
    // where a name match only says two strings resemble each other.
    expect(rows[0].tracked).toEqual({ kind: 'rule', itemId: loanId, itemName: 'Car loan' });
  });

  it('a not_recurring mark removes a tracked merchant from every tier, and leaves the item alone', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'HARBOUR INSURANCE', cents: 13400 });
    const itemId = ctx.item({ name: 'Harbour Insurance', typeId: ctx.itemType('Subscription', 'subscription'), billingCycle: 'monthly', billingAmountCents: 13400 });
    expect(read(ctx).known.map((r) => [r.merchant, r.knownBy])).toEqual([['HARBOUR INSURANCE', 'tracked']]);
    ctx.mark('HARBOUR INSURANCE', 'not_recurring');
    expect(rowsOf(read(ctx))).toEqual([]);
    expect(billsOverview({ today: TODAY, viewer: household(ctx.adultId) }).everyMonth.map((bill) => bill.itemId)).toEqual([itemId]);
  });

  it('a DISABLED rule does not: it would never match the charge either', async () => {
    const ctx = await setup();
    const typeId = ctx.itemType('Loan', 'loan');
    // Named 'Civic', not 'Car loan': with the rule disabled, the ONLY thing that could cover
    // this merchant is the rule, so the item's own name must not read as the merchant too.
    const loanId = ctx.item({ name: 'Civic', typeId, balanceCents: 5_000_000 });
    ctx.cadence({ merchant: 'CAR LOAN CO', cents: 40000 });
    saveLoanRule({ itemId: loanId, merchantContains: 'CAR LOAN', accountId: null, enabled: false });

    const rows = rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }));
    expect(rows[0].tracked).toBeNull();
  });

  it('an item whose name or vendor matches the merchant counts, and is named so it can be checked', async () => {
    const ctx = await setup();
    const typeId = ctx.itemType('Subscription', 'subscription');
    const itemId = ctx.item({ name: 'Netflix Premium', typeId });
    ctx.cadence({ merchant: 'NETFLIX' });

    const rows = rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }));
    expect(rows[0].tracked).toEqual({ kind: 'item', itemId, itemName: 'Netflix Premium' });
  });

  it('a short item name does not cover a longer word that merely contains it', async () => {
    const ctx = await setup();
    ctx.item({ name: 'Phone', typeId: ctx.itemType('Subscription', 'subscription') });
    ctx.cadence({ merchant: 'PHONEMART' });

    const rows = rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }));
    expect(rows[0].tracked).toBeNull();
  });

  it('a whole-word prefix still covers: Riverside Water against RIVERSIDE WATER UTIL', async () => {
    const ctx = await setup();
    const itemId = ctx.item({ name: 'Riverside Water', typeId: ctx.itemType('Subscription', 'subscription') });
    ctx.cadence({ merchant: 'RIVERSIDE WATER UTIL' });

    const rows = rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }));
    expect(rows[0].tracked).toEqual({ kind: 'item', itemId, itemName: 'Riverside Water' });
  });

  it('matches through punctuation: vendor Netflix covers NETFLIX.COM', async () => {
    const ctx = await setup();
    const itemId = ctx.item({ name: 'Streaming plan', vendor: 'Netflix', typeId: ctx.itemType('Subscription', 'subscription') });
    ctx.cadence({ merchant: 'NETFLIX.COM' });

    const rows = rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }));
    expect(rows[0].tracked).toEqual({ kind: 'item', itemId, itemName: 'Streaming plan' });
  });

  it('a loan payment rule still matches by plain substring', async () => {
    const ctx = await setup();
    const loanId = ctx.item({ name: 'Civic', typeId: ctx.itemType('Loan', 'loan'), balanceCents: 5_000_000 });
    ctx.cadence({ merchant: 'PHONEMART', cents: 40000 });
    saveLoanRule({ itemId: loanId, merchantContains: 'PHONE', accountId: null, enabled: true });

    const rows = rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }));
    expect(rows[0].tracked).toEqual({ kind: 'rule', itemId: loanId, itemName: 'Civic' });
  });

  it('an item that has already ENDED does not: the charge outliving the contract is the finding', async () => {
    const ctx = await setup();
    const typeId = ctx.itemType('Contract', 'contract');
    ctx.item({ name: 'Netflix Premium', typeId, expiryDate: '2025-01-01' });
    ctx.cadence({ merchant: 'NETFLIX' });

    expect(rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }))[0].tracked).toBeNull();
  });

  it('a warranty on a thing never marks a merchant tracked -- a fridge does not charge monthly', async () => {
    const ctx = await setup();
    const typeId = ctx.itemType('Appliance', 'warranty');
    ctx.item({ name: 'Netflix Premium', typeId });
    ctx.cadence({ merchant: 'NETFLIX' });

    expect(rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId), accountId: null }))[0].tracked).toBeNull();
  });

  it('another member item never marks a self viewer charge tracked', async () => {
    const ctx = await setup();
    const typeId = ctx.itemType('Subscription', 'subscription');
    ctx.item({ name: 'Netflix Premium', typeId, ownerUserId: ctx.adultId });
    ctx.cadence({ merchant: 'NETFLIX', person: ctx.childId });

    expect(rowsOf(recurringCharges({ today: TODAY, ownerUserId: null, viewer: selfOnly(ctx.childId), accountId: null }))[0].tracked).toBeNull();
  });
});

/** Spec 2026-10-05 §2.3. Known is what the household said; Looks is what the dates show. */
describe('recurringCharges: two tiers', () => {
  /** Review Focus 5. */
  it('lists a merchant the household marked under Known, after a single charge', async () => {
    const ctx = await setup();
    const id = ctx.spend({ merchant: 'RIVERSIDE GYM', date: addDaysIso(TODAY, -4), cents: -4500 });
    ctx.mark('RIVERSIDE GYM', 'recurring');
    expect(read(ctx).known).toEqual([
      {
        merchant: 'RIVERSIDE GYM',
        tier: 'known',
        knownBy: 'mark',
        cadence: null,
        chargeCount: 1,
        // One charge has no "usually"; the card prints an em dash.
        typicalCents: null,
        lastAmountCents: 4500,
        lastDate: addDaysIso(TODAY, -4),
        transactionId: id,
        tracked: null,
        accounts: [{ id: ctx.accountId, name: 'Chequing' }],
        // No cadence from one charge: no next expected, never late, no monthly figure.
        nextExpected: null,
        late: false,
        monthlyCents: null,
        priceRise: null,
      },
    ]);
  });

  /** Spec 2026-10-06 §2.1: two charges a month apart are a cadence for a merchant the household marked. */
  it('reads a monthly rhythm from a marked merchant’s two charges, with the median of both', async () => {
    const ctx = await setup();
    ctx.spend({ merchant: 'RIVERSIDE GYM', date: addDaysIso(TODAY, -34), cents: -4000 });
    ctx.spend({ merchant: 'RIVERSIDE GYM', date: addDaysIso(TODAY, -4), cents: -5000 });
    ctx.mark('RIVERSIDE GYM', 'recurring');
    expect(read(ctx).known[0]).toMatchObject({
      chargeCount: 2,
      typicalCents: 4500,
      cadence: 'monthly',
      monthlyCents: 4500,
      nextExpected: addDaysIso(TODAY, 26),
      late: false,
    });
  });

  it('keeps the detected cadence on a marked merchant that also has a rhythm', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'MAPLE STREAMING', cents: 1349 });
    ctx.mark('MAPLE STREAMING', 'recurring');
    const result = read(ctx);
    expect(result.known.map((row) => [row.merchant, row.knownBy, row.cadence])).toEqual([['MAPLE STREAMING', 'mark', 'monthly']]);
    expect(result.looks).toEqual([]);
  });

  /** Review Focus 4. */
  it('drops a not_recurring merchant from every tier', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'CEDAR PHONE CO', cents: 6200, varies: true });
    ctx.cadence({ merchant: 'HARBOUR INSURANCE', count: 2, cents: 13400 });
    ctx.mark('CEDAR PHONE CO', 'not_recurring');
    ctx.mark('HARBOUR INSURANCE', 'not_recurring');
    expect(read(ctx)).toEqual({ known: [], looks: [], forming: [], accounts: [], accountId: null });
    ctx.mark('CEDAR PHONE CO', null);
    expect(read(ctx).looks.map((row) => row.merchant)).toEqual(['CEDAR PHONE CO']);
  });

  it('ignores a disabled mark', async () => {
    const ctx = await setup();
    ctx.spend({ merchant: 'RIVERSIDE GYM', date: addDaysIso(TODAY, -4), cents: -4500 });
    ctx.mark('RIVERSIDE GYM', 'recurring');
    setRuleDisabledFlag(listRules('recurring')[0]!.id, true);
    expect(read(ctx).known).toEqual([]);
  });

  it('a mark is household-wide, but a self viewer sees Known rows only for their own charges', async () => {
    const ctx = await setup();
    ctx.spend({ merchant: 'RIVERSIDE GYM', date: addDaysIso(TODAY, -4), cents: -4500, person: ctx.adultId });
    ctx.mark('RIVERSIDE GYM', 'recurring');
    expect(read(ctx, { viewer: selfOnly(ctx.childId) }).known).toEqual([]);
  });

  it('lists Known by merchant name, so a long list reads like a checklist', async () => {
    const ctx = await setup();
    ctx.spend({ merchant: 'ZED CO', date: addDaysIso(TODAY, -4), cents: -9900 });
    ctx.spend({ merchant: 'ALPHA CO', date: addDaysIso(TODAY, -5), cents: -100 });
    ctx.mark('ZED CO', 'recurring');
    ctx.mark('ALPHA CO', 'recurring');
    expect(read(ctx).known.map((row) => row.merchant)).toEqual(['ALPHA CO', 'ZED CO']);
  });
});

/** Spec 2026-10-05 §2.4. The accounts a merchant charged, and the filter that makes the card-replacement list. */
/** A steady charge counts on its own: the same amount every month, still running, and nobody said no. */
describe('recurringCharges: a steady charge is Known without a mark', () => {
  const amounts = (ctx: Ctx, merchant: string, cents: number[], endsDaysAgo = 3, gapDays = 30) =>
    cents.forEach((amount, index) =>
      ctx.spend({ merchant, date: addDaysIso(TODAY, -endsDaysAgo - (cents.length - 1 - index) * gapDays), cents: -amount }),
    );
  const names = (rows: { merchant: string }[]) => rows.map((row) => row.merchant);

  it('takes three monthly charges, each within 5% or $2 of the middle one', async () => {
    const ctx = await setup();
    amounts(ctx, 'WITHIN TWO DOLLARS', [1000, 1200, 1100]);
    amounts(ctx, 'WITHIN FIVE PERCENT', [100000, 105000, 101000]);
    amounts(ctx, 'JUST OUTSIDE', [1000, 1301, 1100]);
    amounts(ctx, 'TOO FEW', [1500, 1500]);
    const result = read(ctx);
    expect(result.known.map((row) => [row.merchant, row.knownBy, row.tracked])).toEqual([
      ['WITHIN FIVE PERCENT', 'steady', null],
      ['WITHIN TWO DOLLARS', 'steady', null],
    ]);
    expect(names(result.looks)).toEqual(['JUST OUTSIDE']);
    expect(names(result.forming)).toEqual(['TOO FEW']);
  });

  it('is never yearly: a yearly charge is asked about however steady it is', async () => {
    const ctx = await setup();
    amounts(ctx, 'DOMAIN HOST', [2200, 2200, 2200], 6, 365);
    expect(names(read(ctx).looks)).toEqual(['DOMAIN HOST']);
  });

  it('stays counted, at the new price, after a rise', async () => {
    const ctx = await setup();
    amounts(ctx, 'STREAMBOX', [1899, 1899, 1899, 2199]);
    expect(read(ctx).known).toMatchObject([{ merchant: 'STREAMBOX', typicalCents: 2199, priceRise: { fromCents: 1899, toCents: 2199 } }]);
    // Read later, with the next charge not in yet, the price is still the new one.
    expect(read(ctx, { today: addDaysIso(TODAY, 38) }).known).toMatchObject([{ merchant: 'STREAMBOX', typicalCents: 2199, priceRise: null }]);
  });

  it('ends when its account has news past the next charge, not when an import is late', async () => {
    const ctx = await setup();
    amounts(ctx, 'STREAMBOX', [1899, 1899, 1899], 50);
    expect(names(read(ctx).known)).toEqual(['STREAMBOX']);
    ctx.spend({ merchant: 'MAPLE GROCER', date: addDaysIso(TODAY, -2), cents: -2300, accountId: ctx.visaId });
    expect(names(read(ctx).known)).toEqual(['STREAMBOX']);
    ctx.spend({ merchant: 'MAPLE GROCER', date: addDaysIso(TODAY, -2), cents: -2300 });
    expect(read(ctx).known).toEqual([]);
  });

  it('Not recurring removes it, and an item that covers it is named', async () => {
    const ctx = await setup();
    amounts(ctx, 'STREAMBOX', [1899, 1899, 1899]);
    ctx.item({ name: 'Streambox', typeId: ctx.itemType('Subscription', 'subscription') });
    expect(read(ctx).known).toMatchObject([{ merchant: 'STREAMBOX', knownBy: 'tracked' }]);
    ctx.mark('STREAMBOX', 'not_recurring');
    expect(rowsOf(read(ctx))).toEqual([]);
  });
});

describe('recurringCharges: accounts and the account filter', () => {
  const movedCard = (ctx: Ctx) => {
    // Three charges on Chequing, then the newest on Travel Visa -- still 30 days apart.
    ctx.cadence({ merchant: 'MAPLE STREAMING', count: 3, endsDaysAgo: 33, cents: 1349, varies: true });
    ctx.spend({ merchant: 'MAPLE STREAMING', date: addDaysIso(TODAY, -3), cents: -1349, accountId: ctx.visaId });
  };

  it('names every account the merchant charged, newest charge first', async () => {
    const ctx = await setup();
    movedCard(ctx);
    expect(read(ctx).looks[0]!.accounts).toEqual([
      { id: ctx.visaId, name: 'Travel Visa' },
      { id: ctx.accountId, name: 'Chequing' },
    ]);
  });

  /** Review Focus 1. */
  it('keeps a row whose older charges were on the chosen account', async () => {
    const ctx = await setup();
    movedCard(ctx);
    expect(read(ctx, { accountId: ctx.accountId }).looks.map((row) => row.merchant)).toEqual(['MAPLE STREAMING']);
  });

  it('keeps only rows that charged the chosen account, in both tiers', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'CEDAR PHONE CO', cents: 6200 });
    ctx.spend({ merchant: 'RIVERSIDE GYM', date: addDaysIso(TODAY, -4), cents: -4500, accountId: ctx.visaId });
    ctx.mark('RIVERSIDE GYM', 'recurring');
    const visa = read(ctx, { accountId: ctx.visaId });
    expect(visa.known.map((row) => row.merchant)).toEqual(['RIVERSIDE GYM']);
    expect(visa.looks).toEqual([]);
  });

  it('offers every account a listed row charged, in both tiers, by name, whatever the filter', async () => {
    const ctx = await setup();
    movedCard(ctx);
    ctx.spend({ merchant: 'RIVERSIDE GYM', date: addDaysIso(TODAY, -4), cents: -4500, accountId: ctx.visaId });
    ctx.mark('RIVERSIDE GYM', 'recurring');
    const everyAccount = [
      { id: ctx.accountId, name: 'Chequing' },
      { id: ctx.visaId, name: 'Travel Visa' },
    ];
    expect(read(ctx).accounts).toEqual(everyAccount);
    expect(read(ctx, { accountId: ctx.visaId }).accounts).toEqual(everyAccount);
  });

  it('reads an account no listed row charged as every account', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'CEDAR PHONE CO', cents: 6200, varies: true });
    for (const asked of [ctx.visaId, 99999]) {
      const result = read(ctx, { accountId: asked });
      expect(result.accountId).toBeNull();
      expect(result.looks.map((row) => row.merchant)).toEqual(['CEDAR PHONE CO']);
    }
    expect(read(ctx, { accountId: ctx.accountId }).accountId).toBe(ctx.accountId);
  });

  it('offers an account named only on a Forming row, and filters Forming by it', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'CEDAR PHONE CO', count: 2, cents: 6200, accountId: ctx.visaId });
    ctx.cadence({ merchant: 'MAPLE STREAMING', cents: 1349 });
    expect(read(ctx).accounts.map((account) => account.name)).toEqual(['Chequing', 'Travel Visa']);
    const visa = read(ctx, { accountId: ctx.visaId });
    expect(visa.accountId).toBe(ctx.visaId);
    expect(visa.forming.map((row) => row.merchant)).toEqual(['CEDAR PHONE CO']);
    expect(visa.looks).toEqual([]);
  });

  it('a self viewer is offered an account their own charges landed on, though they do not own it', async () => {
    const ctx = await setup();
    // Travel Visa belongs to the adult; the child's own charges landed on it (a joint card).
    ctx.cadence({ merchant: 'MAPLE STREAMING', cents: 1349, person: ctx.childId, accountId: ctx.visaId, varies: true });
    ctx.cadence({ merchant: 'CEDAR PHONE CO', cents: 6200, person: ctx.adultId });
    const result = read(ctx, { viewer: selfOnly(ctx.childId), accountId: ctx.visaId });
    expect(result.accounts).toEqual([{ id: ctx.visaId, name: 'Travel Visa' }]);
    expect(result.accountId).toBe(ctx.visaId);
    expect(result.looks.map((row) => row.merchant)).toEqual(['MAPLE STREAMING']);
  });
});

/** Spec 2026-10-06 §2.2: the merchants v1.54.0 only counted are listed as Forming rows. */
describe('recurringCharges: Forming, one charge short of a rhythm', () => {
  it('lists merchants with two charges a band apart, the newest recent, by merchant', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'HARBOUR INSURANCE', count: 2, cents: 13400 });
    ctx.cadence({ merchant: 'CEDAR PHONE CO', count: 2, cents: 6200 });
    ctx.cadence({ merchant: 'LAKESIDE DOMAIN', count: 2, gapDays: 365, endsDaysAgo: 6, cents: 2400 });
    const result = read(ctx);
    expect(result.known).toEqual([]);
    expect(result.looks).toEqual([]);
    expect(result.forming.map((row) => [row.merchant, row.tier, row.cadence, row.nextExpected, row.monthlyCents, row.late])).toEqual([
      ['CEDAR PHONE CO', 'forming', 'monthly', addDaysIso(TODAY, 27), 6200, false],
      ['HARBOUR INSURANCE', 'forming', 'monthly', addDaysIso(TODAY, 27), 13400, false],
      ['LAKESIDE DOMAIN', 'forming', 'yearly', addDaysIso(TODAY, 359), 200, false],
    ]);
  });

  it('does not list a merchant whose second charge is stale or off-band', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'HARBOUR INSURANCE', count: 2, endsDaysAgo: 200, cents: 13400 });
    ctx.cadence({ merchant: 'CEDAR PHONE CO', count: 2, gapDays: 60, cents: 6200 });
    expect(read(ctx).forming).toEqual([]);
  });

  it('lists a marked merchant under Known, not Forming, with the band its two charges show', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'HARBOUR INSURANCE', count: 2, cents: 13400 });
    ctx.mark('HARBOUR INSURANCE', 'recurring');
    const result = read(ctx);
    expect(result.forming).toEqual([]);
    expect(result.known.map((row) => [row.merchant, row.cadence])).toEqual([['HARBOUR INSURANCE', 'monthly']]);
  });

  it('keeps a covered two-charge merchant under Forming, naming its record', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'MAPLE STREAMING', count: 2, cents: 1349 });
    const itemId = ctx.item({ name: 'Maple Streaming', typeId: ctx.itemType('Subscription', 'subscription') });
    const result = read(ctx);
    expect(result.known).toEqual([]);
    expect(result.forming.map((row) => [row.merchant, row.tier, row.tracked?.itemId])).toEqual([['MAPLE STREAMING', 'forming', itemId]]);
  });
});

/** Spec 2026-10-06 §2.3. */
describe('recurringCharges: next expected and late', () => {
  it('turns a marked merchant late once today is more than RECURRING_LATE_GRACE_DAYS past next expected', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'CEDAR PHONE CO', count: 4, endsDaysAgo: 30 + RECURRING_LATE_GRACE_DAYS, cents: 6200 });
    ctx.cadence({ merchant: 'RIVERSIDE GYM', count: 4, endsDaysAgo: 31 + RECURRING_LATE_GRACE_DAYS, cents: 4500 });
    ctx.mark('CEDAR PHONE CO', 'recurring');
    ctx.mark('RIVERSIDE GYM', 'recurring');
    expect(read(ctx).known.map((row) => [row.merchant, row.nextExpected, row.late])).toEqual([
      ['CEDAR PHONE CO', addDaysIso(TODAY, -RECURRING_LATE_GRACE_DAYS), false],
      ['RIVERSIDE GYM', addDaysIso(TODAY, -RECURRING_LATE_GRACE_DAYS - 1), true],
    ]);
  });

  /** Review Focus 1: the merchant that never billed the new card. */
  it('keeps a marked merchant listed, with its rhythm, long after its charges stop', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'CEDAR PHONE CO', count: 4, endsDaysAgo: 200, cents: 6200, accountId: ctx.visaId });
    ctx.mark('CEDAR PHONE CO', 'recurring');
    expect(read(ctx, { accountId: ctx.visaId }).known).toMatchObject([
      { merchant: 'CEDAR PHONE CO', cadence: 'monthly', nextExpected: addDaysIso(TODAY, -170), late: true },
    ]);
  });

  it('keeps a tracked merchant Known, and late, after its rhythm goes quiet', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'HARBOUR INSURANCE', count: 6, endsDaysAgo: 100, cents: 13400 });
    ctx.item({ name: 'Harbour Insurance', typeId: ctx.itemType('Subscription', 'subscription') });
    const result = read(ctx);
    expect(result.known).toMatchObject([
      { merchant: 'HARBOUR INSURANCE', knownBy: 'tracked', cadence: 'monthly', nextExpected: addDaysIso(TODAY, -70), late: true },
    ]);
    expect(result.looks).toEqual([]);
  });

  it('never calls a Looks or Forming row late', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'MAPLE STREAMING', endsDaysAgo: 40, cents: 1349, varies: true });
    ctx.cadence({ merchant: 'HARBOUR INSURANCE', count: 2, endsDaysAgo: 40, cents: 13400 });
    const result = read(ctx);
    expect(result.looks.map((row) => [row.merchant, row.nextExpected, row.late])).toEqual([['MAPLE STREAMING', addDaysIso(TODAY, -10), false]]);
    expect(result.forming.map((row) => [row.merchant, row.nextExpected, row.late])).toEqual([['HARBOUR INSURANCE', addDaysIso(TODAY, -10), false]]);
  });

  /** Checkpoint 1 ruling: one old off-band gap must not hide a late charge. */
  it('reads a marked merchant’s rhythm from its recent run, so one old off-band gap does not hide a late charge', async () => {
    const ctx = await setup();
    // Monthly, one 60-day gap a while back, monthly again, then quiet for 50 days.
    for (const daysAgo of [290, 260, 230, 170, 140, 110, 80, 50]) {
      ctx.spend({ merchant: 'RIVERSIDE GYM', date: addDaysIso(TODAY, -daysAgo), cents: -4500 });
    }
    ctx.mark('RIVERSIDE GYM', 'recurring');
    expect(read(ctx).known).toMatchObject([
      { merchant: 'RIVERSIDE GYM', cadence: 'monthly', nextExpected: addDaysIso(TODAY, -20), late: true, monthlyCents: 4500 },
    ]);
  });

  it('lists the same history on no list when nothing marks or covers it', async () => {
    const ctx = await setup();
    for (const daysAgo of [290, 260, 230, 170, 140, 110, 80, 50]) {
      ctx.spend({ merchant: 'RIVERSIDE GYM', date: addDaysIso(TODAY, -daysAgo), cents: -4500 });
    }
    // The account's own news runs to yesterday, so the silence is real.
    ctx.spend({ merchant: 'MAPLE GROCER', date: addDaysIso(TODAY, -1), cents: -2300 });
    const result = read(ctx);
    expect([...result.known, ...result.looks, ...result.forming]).toEqual([]);
  });
});

/** Spec 2026-10-06 §2.1 and §2.4. */
describe('recurringCharges: the monthly figure and the price rise', () => {
  it('states a monthly equivalent: the typical charge, or a twelfth of a yearly one', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'MAPLE STREAMING', cents: 1349, varies: true });
    ctx.cadence({ merchant: 'LAKESIDE DOMAIN', count: 3, gapDays: 365, endsDaysAgo: 6, cents: 2500 });
    expect(read(ctx).looks.map((row) => [row.merchant, row.monthlyCents])).toEqual([
      ['LAKESIDE DOMAIN', 208],
      ['MAPLE STREAMING', 1349],
    ]);
  });

  it('carries the price rise Needs a look finds, as from and to', async () => {
    const ctx = await setup();
    for (const [daysAgo, cents] of [[93, 1349], [63, 1349], [33, 1349], [3, 1599]] as const) {
      ctx.spend({ merchant: 'MAPLE STREAMING', date: addDaysIso(TODAY, -daysAgo), cents: -cents });
    }
    ctx.cadence({ merchant: 'CEDAR PHONE CO', cents: 6200 });
    const result = read(ctx);
    expect(result.known.find((row) => row.merchant === 'MAPLE STREAMING')?.priceRise).toEqual({ fromCents: 1349, toCents: 1599 });
    expect(result.known.find((row) => row.merchant === 'CEDAR PHONE CO')?.priceRise).toBeNull();
  });

  it('uses the new price once a rise is found: typical and monthly', async () => {
    const ctx = await setup();
    for (const [daysAgo, cents] of [[93, 1349], [63, 1349], [33, 1349], [3, 1599]] as const) {
      ctx.spend({ merchant: 'MAPLE STREAMING', date: addDaysIso(TODAY, -daysAgo), cents: -cents });
    }
    ctx.mark('MAPLE STREAMING', 'recurring');
    const row = read(ctx).known.find((r) => r.merchant === 'MAPLE STREAMING');
    expect(row?.typicalCents).toBe(1599);
    expect(row?.monthlyCents).toBe(1599);
    expect(row?.priceRise).toEqual({ fromCents: 1349, toCents: 1599 });
  });

  it('reads the median of the last three charges when no rise is found', async () => {
    const ctx = await setup();
    // Eleven monthly charges, the newest three at 4500 after eight at 4000; the newest is 40 days old,
    // outside the creep lookback, so no rise is found.
    for (let k = 0; k < 11; k += 1) {
      ctx.spend({ merchant: 'RIVERSIDE GYM', date: addDaysIso(TODAY, -40 - k * 30), cents: k < 3 ? -4500 : -4000 });
    }
    ctx.mark('RIVERSIDE GYM', 'recurring');
    const row = read(ctx).known.find((r) => r.merchant === 'RIVERSIDE GYM');
    expect(row?.priceRise).toBeNull();
    expect(row?.typicalCents).toBe(4500);
    expect(row?.monthlyCents).toBe(4500);
  });
});

describe('recurringLoad: the figure on the header line and the dashboard tile', () => {
  it('totals the monthly and the annual cycles separately, and counts the items behind them', async () => {
    const ctx = await setup();
    const subs = ctx.itemType('Subscription', 'subscription');
    ctx.item({ name: 'Streaming', typeId: subs, billingCycle: 'monthly', billingAmountCents: 1649 });
    ctx.item({ name: 'Music', typeId: subs, billingCycle: 'monthly', billingAmountCents: 1099 });
    ctx.item({ name: 'Cloud storage', typeId: subs, billingCycle: 'annual', billingAmountCents: 11999 });

    expect(recurringLoad({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId) })).toEqual({
      monthlyCents: 2748,
      annualCents: 11999,
      itemCount: 3,
    });
  });

  it('ignores an item with only half of the billing pair -- the same rule the Billing column uses', async () => {
    const ctx = await setup();
    const subs = ctx.itemType('Subscription', 'subscription');
    ctx.item({ name: 'Cycle but no amount', typeId: subs, billingCycle: 'monthly', billingAmountCents: null });
    ctx.item({ name: 'Amount but no cycle', typeId: subs, billingCycle: null, billingAmountCents: 4999 });

    expect(recurringLoad({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId) })).toEqual({
      monthlyCents: 0,
      annualCents: 0,
      itemCount: 0,
    });
  });

  it('leaves out an item that has already ended', async () => {
    const ctx = await setup();
    const subs = ctx.itemType('Subscription', 'subscription');
    ctx.item({ name: 'Cancelled', typeId: subs, billingCycle: 'monthly', billingAmountCents: 5000, expiryDate: '2025-01-01' });
    ctx.item({ name: 'Live', typeId: subs, billingCycle: 'monthly', billingAmountCents: 1649 });

    expect(recurringLoad({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId) })).toMatchObject({
      monthlyCents: 1649,
      itemCount: 1,
    });
  });

  it('scopes to a self viewer own items', async () => {
    const ctx = await setup();
    const subs = ctx.itemType('Subscription', 'subscription');
    ctx.item({ name: 'Adult streaming', typeId: subs, billingCycle: 'monthly', billingAmountCents: 5000, ownerUserId: ctx.adultId });
    ctx.item({ name: 'Child music', typeId: subs, billingCycle: 'monthly', billingAmountCents: 599, ownerUserId: ctx.childId });

    expect(recurringLoad({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId) }).monthlyCents).toBe(5599);
    expect(recurringLoad({ today: TODAY, ownerUserId: null, viewer: selfOnly(ctx.childId) }).monthlyCents).toBe(599);
  });

  it('is all zeroes on a household that has recorded nothing, rather than an invented estimate', async () => {
    const ctx = await setup();
    ctx.cadence({ merchant: 'NETFLIX' });
    expect(recurringLoad({ today: TODAY, ownerUserId: null, viewer: household(ctx.adultId) })).toEqual({
      monthlyCents: 0,
      annualCents: 0,
      itemCount: 0,
    });
  });
});

/**
 * v1.63.0 (plan 2026-11-12, Lane A, A5). A recurring charge is a whole charge: a person's read keeps
 * it only when it is theirs and no part of it is set to someone else. A shared charge stays in the
 * household read, whole.
 */
describe('recurringCharges: a charge with a part set to someone else (v1.63.0)', () => {
  async function sharedCadence(partToChild: boolean) {
    const ctx = await setup();
    const groceries = createCategory({ name: 'Groceries', parentId: null });
    const dining = createCategory({ name: 'Dining', parentId: null });
    for (const id of ctx.cadence({ merchant: 'MAPLE GROCER', person: ctx.adultId, cents: 15000 })) {
      setTransactionSplits({
        txnId: id,
        userId: ctx.adultId,
        parts: [
          { categoryId: groceries, amountCents: -11000 },
          { categoryId: dining, amountCents: -4000, person: partToChild ? ctx.childId : 'follow' },
        ],
      });
    }
    ctx.cadence({ merchant: 'FUEL STOP 12', person: ctx.adultId, cents: 6130 });
    return ctx;
  }
  const merchants = (result: RecurringCharges) => rowsOf(result).map((row) => row.merchant).sort();

  it('the household read keeps the shared charge; Alex personal read and own view leave it out', async () => {
    const ctx = await sharedCadence(true);
    expect(merchants(read(ctx))).toEqual(['FUEL STOP 12', 'MAPLE GROCER']);
    expect(merchants(read(ctx, { ownerUserId: ctx.adultId }))).toEqual(['FUEL STOP 12']);
    expect(merchants(read(ctx, { viewer: selfOnly(ctx.adultId) }))).toEqual(['FUEL STOP 12']);
    // Splitting a baseline per person is not in this release: the child is not handed the charge either.
    expect(merchants(read(ctx, { viewer: selfOnly(ctx.childId) }))).toEqual([]);
  });

  it('with every part following, the personal read is exactly what v1.62.0 gave', async () => {
    const ctx = await sharedCadence(false);
    expect(merchants(read(ctx, { ownerUserId: ctx.adultId }))).toEqual(['FUEL STOP 12', 'MAPLE GROCER']);
    expect(merchants(read(ctx, { viewer: selfOnly(ctx.adultId) }))).toEqual(['FUEL STOP 12', 'MAPLE GROCER']);
  });
});
