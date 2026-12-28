// @vitest-environment jsdom
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, screen, within } from '@testing-library/react';
import { sql } from 'drizzle-orm';
import { createAccount } from '@/lib/accounts';
import { createUser } from '@/lib/auth/users';
import { createCategory } from '@/lib/categories';
import { upsertBudget } from '@/lib/budgets';
import { nowIso } from '@/lib/clock';
import { recordBalanceSnapshot } from '@/lib/networth';
import { createManualTransaction } from '@/lib/transactions';
import { setRecurringMarks } from '@/lib/categorize/rules';
import { COMING_UP_EXPECTED_NOTE } from '@/components/ComingUpCard';
import { createWarrantyItem } from '@/lib/warranty/items';
import { createItemType } from '@/lib/warranty/types';
import { addDaysIso, addMonths, currentMonth, monthEnd, monthLabel, monthStart, todayIso } from '@/lib/dates';
// Lane 1 (src/lib/savings-target.ts): not mocked, real DB, same as every other lib import here.
import { saveSavingsTarget, savingsProgress } from '@/lib/savings-target';
import { formatCents } from '@/lib/money';
import { cashflowTrend } from '@/lib/reports';
import { cashRunway } from '@/lib/runway';
import { setTransactionSplits } from '@/lib/splits';
import { createTestDb, type TestDb } from '../helpers/db';
import fs from 'node:fs';
import path from 'node:path';
import { CROSS_ORIGIN_ERROR } from '@/lib/auth/csrf';
import { saveEmailTarget, saveSmtp } from '@/lib/notify/config';
import { resetNotifyRateLimitsForTests } from '@/lib/notify/ratelimit';
import { resetOutboxPumpForTests } from '@/lib/notify/outbox';
import { resetNotifySenderForTests, setNotifySenderForTests } from '@/lib/notify/send';

// v1.26.0 Lane 3b's own describe block near the end of this file exercises
// dismissRuleImportAction directly (a real 'use server' function, same reasoning
// tests/app/import-actions.test.ts gives for mocking these two rather than letting the real
// ones run under jsdom) -- same origin/host pair that file uses, so isSameOrigin accepts it.
let requestHeaders = new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' });
vi.mock('next/headers', () => ({
  headers: async () => requestHeaders,
}));
vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));
import { revalidatePath } from 'next/cache';

/**
 * v1.13.0 ruling R2: a self viewer's dashboard shows only the cards that survive (own
 * transactions, own personal budgets, own goals, own items/bills, own Coming-up) -- NO
 * balances, NO net worth, NO household totals. A household/admin viewer's dashboard is
 * byte-identical to v1.12.1.
 *
 * No dashboard.test.tsx existed before this task (confirmed: neither in the working tree nor
 * anywhere in git history), despite the brief's file list calling this a "Modify" -- this is a
 * new file, following the render-the-real-page-with-a-seeded-db pattern already established by
 * tests/app/settings-page-notifications.test.tsx (mock only auth/session, everything else is a
 * real createTestDb()).
 */

// recharts' ResponsiveContainer requires ResizeObserver to mount, which jsdom does not provide --
// same test-environment shim as tests/app/reports-client.test.tsx. Item 1 (2026-08-30 plan)
// mocks SavingsChart itself below (the dashboard's own 12-month card, formerly CashflowChart), so
// nothing in this file actually exercises recharts any more -- the shim is kept anyway, on the
// same "harmless and cheap" reasoning as every other global test shim in this repo, rather than
// leaving a future card that DOES mount a real chart to rediscover the missing polyfill.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub;

const currentUser = vi.hoisted(() => ({
  value: {
    id: 0,
    name: '',
    username: '',
    role: 'admin' as 'admin' | 'member',
    visibility: 'household' as 'household' | 'self',
  },
}));

vi.mock('@/lib/auth/session', () => ({
  requireUser: async () => currentUser.value,
}));

// v1.13.0 whole-branch review, item I2. DashboardPage used to pass `people` (straight off
// listAttributablePeople(), a full UserRecord -- id, name, username, role, totpEnabled,
// isActive, mustChangePassword, createdAt, visibility, canSignIn, lastAccountId) into
// QuickAddTransaction, whose own declared prop type is just `{ id, name }[]`. Structural typing
// let every extra field ride along into the RSC payload anyway. QuickAddTransaction is stubbed
// here to capture exactly the `people` value DashboardPage handed it, so the test below can
// assert on the ACTUAL serialized shape rather than on whether the extra fields happen to be
// rendered anywhere in the DOM (they never were, even before the fix -- the leak is in the
// payload, not the render).
const capturedQuickAddProps = vi.hoisted(() => ({ people: null as unknown, collapsible: null as unknown }));
vi.mock('@/components/QuickAddTransaction', () => ({
  // v1.16.0 Lane C item 1: also captures `collapsible` now, so the test below can prove the
  // dashboard actually asks for the folded-away card rather than merely rendering SOME props.
  QuickAddTransaction: (props: { people: unknown; collapsible?: unknown }) => {
    capturedQuickAddProps.people = props.people;
    capturedQuickAddProps.collapsible = props.collapsible;
    return null;
  },
  // Item 6 (2026-08-30 plan): DashboardPage now also renders QuickAddTrigger (the header's own
  // "Add a transaction" button) alongside QuickAddTransaction -- stubbed the same way so the real
  // component's `useEffect`/hash wiring (irrelevant to every test in this file) never runs.
  QuickAddTrigger: () => null,
}));

// Item 1 (2026-08-30 plan): the dashboard's 12-month card now renders SavingsChart (the same
// component Reports uses) instead of the plain CashflowChart. Stubbed the same way as
// QuickAddTransaction above, to capture the exact `data` array DashboardPage builds rather than
// trying to read it back out of recharts' own DOM -- jsdom's ResponsiveContainer measures 0x0 and
// renders none of its children (see reports-client.test.tsx and reports.test.tsx, which hit the
// same limitation), so asserting on chart internals is not an option here either.
const capturedSavingsChartProps = vi.hoisted(() => ({ data: null as unknown }));
vi.mock('@/components/charts/SavingsChart', () => ({
  SavingsChart: (props: { data: unknown }) => {
    capturedSavingsChartProps.data = props.data;
    return null;
  },
}));

afterEach(cleanup);

// Pin Date (only) so a run that crosses local midnight or a month end cannot disagree with itself.
vi.useFakeTimers({ now: new Date('2026-03-18T16:00:00.000Z'), toFake: ['Date'] });
afterAll(() => vi.useRealTimers());

describe('DashboardPage (ruling R2)', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });

  const today = todayIso();

  async function setup() {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const child = await createUser({ name: 'Kid', username: 'kid', password: 'correct horse battery', role: 'member' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
    recordBalanceSnapshot({ accountId, date: today, balanceCents: 500_000, source: 'manual' });
    createManualTransaction({
      accountId,
      date: today,
      description: 'BIG STORE',
      amountCents: -5000,
      categoryId: null,
      attributedUserId: adult.id,
      userId: adult.id,
      actorRole: 'admin',
    });
    createManualTransaction({
      accountId,
      date: today,
      description: 'KID SHOP',
      amountCents: -1200,
      categoryId: null,
      attributedUserId: child.id,
      userId: adult.id,
      actorRole: 'admin',
    });
    return { adultId: adult.id, childId: child.id };
  }

  /** v1.14.0 (spec BU): a loan item of the given direction, owned by `ownerUserId`, with a
   *  tracked balance -- following tests/app/transactions-actions.test.ts's seedLoanItem shape. */
  function seedLoan(over: { name: string; ownerUserId: number; direction: 'owed' | 'lent'; balanceCents: number }): void {
    const loanType = createItemType(`Loan type for ${over.name}`, 'loan');
    createWarrantyItem({
      name: over.name,
      vendor: null,
      model: null,
      serial: null,
      purchaseDate: '2026-01-01',
      warrantyMonths: null,
      isLifetime: false,
      priceCents: null,
      ownerUserId: over.ownerUserId,
      transactionId: null,
      typeId: loanType.id,
      notes: null,
      principalCents: over.balanceCents,
      interestRateBps: null, interestRateBasis: null,
      currentBalanceCents: over.balanceCents,
      balanceUpdatedAt: today,
      loanDirection: over.direction,
    });
  }

  /**
   * F-05 (2026-09-02 review, v1.31.0): a subscription/contract item carrying a billing pair --
   * what the "Recorded billing" tile totals. Same createWarrantyItem shape as seedLoan above.
   */
  function seedBilledItem(over: {
    name: string;
    ownerUserId: number;
    cycle: 'monthly' | 'annual';
    amountCents: number;
  }): void {
    const type = createItemType(`Subscription type for ${over.name}`, 'subscription');
    createWarrantyItem({
      name: over.name,
      vendor: null,
      model: null,
      serial: null,
      purchaseDate: '2026-01-01',
      warrantyMonths: null,
      isLifetime: true,
      priceCents: null,
      ownerUserId: over.ownerUserId,
      transactionId: null,
      typeId: type.id,
      notes: null,
      billingCycle: over.cycle,
      billingAmountCents: over.amountCents,
    });
  }

  /** The tile's own text. Amounts on this page repeat across cards, so every assertion about
   *  this tile is scoped to it rather than to the whole document. */
  function recordedTileText(container: HTMLElement): string | null {
    const label = [...container.querySelectorAll('span.eyebrow')].find((node) => node.textContent === 'Recorded billing');
    return label?.parentElement?.textContent ?? null;
  }

  describe('Recorded billing tile (F-05)', () => {
    it('shows the monthly total, and reports the annual cycle separately rather than blending it', async () => {
      const { adultId } = await setup();
      seedBilledItem({ name: 'Streaming', ownerUserId: adultId, cycle: 'monthly', amountCents: 1649 });
      seedBilledItem({ name: 'Music', ownerUserId: adultId, cycle: 'monthly', amountCents: 1099 });
      seedBilledItem({ name: 'Cloud storage', ownerUserId: adultId, cycle: 'annual', amountCents: 11999 });
      currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
      const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
      const { container } = render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      const tile = recordedTileText(container);
      expect(tile).toContain('$27.48');
      expect(tile).toContain('A month, across 3 recorded items, plus $119.99 a year billed annually.');
      // $119.99 a year is never divided into the monthly figure: $27.48 + $10.00 is a payment
      // nobody makes, and it would double-count the same dollar against the annual line.
      expect(tile).not.toContain('$37.48');
    });

    it('says "Recorded", never a claim about what the household actually pays', async () => {
      const { adultId } = await setup();
      seedBilledItem({ name: 'Streaming', ownerUserId: adultId, cycle: 'monthly', amountCents: 1649 });
      currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
      const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
      const { container } = render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(recordedTileText(container)).toContain('A month, across 1 recorded item.');
      // The tile totals items somebody typed in; it does not detect subscriptions and must not
      // imply that it has. The detected-rhythm list lives on Contracts & Coverage, where its
      // caveat sits beside it.
      expect(container.textContent).not.toMatch(/your subscriptions|total recurring spend/i);
    });

    it('is absent, not zero, on a household that has recorded no billing amounts', async () => {
      const { adultId } = await setup();
      currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
      const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
      const { container } = render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(recordedTileText(container)).toBeNull();
    });

    it('ruling R2: a self viewer sees only their own recorded billing', async () => {
      const { adultId, childId } = await setup();
      seedBilledItem({ name: 'Adult streaming', ownerUserId: adultId, cycle: 'monthly', amountCents: 5000 });
      seedBilledItem({ name: 'Child music', ownerUserId: childId, cycle: 'monthly', amountCents: 599 });
      currentUser.value = { id: childId, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
      const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
      const { container } = render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      const tile = recordedTileText(container);
      expect(tile).toContain('$5.99');
      expect(tile).toContain('1 recorded item');
      // Neither the household total nor the other member's own figure reaches this viewer.
      expect(tile).not.toContain('$55.99');
      expect(tile).not.toContain('$50.00');
    });

    it('ruling R2: the person a self viewer URL asks for does not widen the figure (the S-01 shape)', async () => {
      const { adultId, childId } = await setup();
      seedBilledItem({ name: 'Adult streaming', ownerUserId: adultId, cycle: 'monthly', amountCents: 5000 });
      seedBilledItem({ name: 'Child music', ownerUserId: childId, cycle: 'monthly', amountCents: 599 });
      currentUser.value = { id: childId, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
      const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
      const { container } = render(await DashboardPage({ searchParams: Promise.resolve({ person: String(adultId) }) }));

      const tile = recordedTileText(container);
      expect(tile).toContain('$5.99');
      expect(tile).not.toContain('$50.00');
    });
  });

  it('partitions loans: owed to the Loans card, lent to the "Who owes us" card', async () => {
    const { adultId } = await setup();
    seedLoan({ name: 'Civic', ownerUserId: adultId, direction: 'owed', balanceCents: 200_000 });
    seedLoan({ name: 'Loan to a friend', ownerUserId: adultId, direction: 'lent', balanceCents: 50_000 });
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText('What we owe')).toBeTruthy();
    expect(screen.getByText('Who owes us')).toBeTruthy();
    expect(screen.getByText('Civic')).toBeTruthy();
    expect(screen.getByText('Loan to a friend')).toBeTruthy();
    // Each card's own total is exactly its own loan's balance -- the owed total does not
    // include the lent loan's balance, and vice versa.
    expect(screen.getByLabelText('Total owed today $2,000.00')).toBeTruthy();
    expect(screen.getByLabelText('Total $500.00')).toBeTruthy();
  });

  it('a self viewer sees "Owed to you" but never the Loans card (ruling R2 + P11)', async () => {
    const { adultId, childId } = await setup();
    seedLoan({ name: 'Adult owed loan', ownerUserId: adultId, direction: 'owed', balanceCents: 200_000 });
    seedLoan({ name: 'Loan to a friend', ownerUserId: childId, direction: 'lent', balanceCents: 50_000 });
    currentUser.value = { id: childId, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText('Owed to you')).toBeTruthy();
    expect(screen.queryByText('Who owes us')).toBeNull();
    expect(screen.queryByText('What we owe')).toBeNull();
    expect(screen.getByText('Loan to a friend')).toBeTruthy();
    // The other household member's owed loan is never in this viewer's rows at all.
    expect(screen.queryByText('Adult owed loan')).toBeNull();
  });

  it('a self viewer sees no net worth, no top merchants, and no person switcher', async () => {
    const { childId } = await setup();
    currentUser.value = { id: childId, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.queryByText('Net worth')).toBeNull();
    expect(screen.queryByText('Top merchants')).toBeNull();
    // v1.25.0 backlog item 15: the person-scope pills' wrapper is now PillNav's own
    // a labelled `<nav>` landmark (src/components/ui/PillNav.tsx), the implicit navigation
    // landmark -- see that component's own docblock for why the shared control settled on the
    // same explicit role the transactions transfer-view control (v1.24.0) already used.
    expect(screen.queryByRole('navigation', { name: 'Whose money to show' })).toBeNull();
    expect(screen.getByText('Your month.')).toBeTruthy();
    // The self viewer's own spending still shows up -- this is their own transaction ($12.00,
    // uncategorized). Item 4 (2026-08-30 plan) means it now appears in BOTH "Spent this month"
    // (which counts uncategorized spend since this fix) and "Net this month" (which always did),
    // so this asserts at least one match rather than the single match it used to be.
    expect(screen.getAllByText(/\$12\.00/).length).toBeGreaterThanOrEqual(1);
  });

  it('v1.58.1: the household needs-review callout is shown to a household viewer and not to a self viewer', async () => {
    const { adultId, childId } = await setup();
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');

    currentUser.value = { id: childId, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(screen.queryByText(/transactions need review/)).toBeNull();
    cleanup();

    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText(/2 transactions need review/)).toBeTruthy();
  });

  /**
   * v1.61.0 item 4b. Needs review also holds the rows an import or the bank sync held as possible
   * duplicates, so the callout counts both -- the same sum as the nav badge and the transactions
   * chip. A self viewer still sees no callout.
   */
  it('v1.61.0: 3 queue rows and 2 held rows read 5 in the callout, and a self viewer sees none', async () => {
    const { adultId, childId } = await setup();
    const accountId = t!.db.get<{ id: number }>(sql`select id from accounts limit 1`).id;
    createManualTransaction({
      accountId,
      date: today,
      description: 'CORNER BAKERY',
      amountCents: -850,
      categoryId: null,
      attributedUserId: adultId,
      userId: adultId,
      actorRole: 'admin',
    });
    for (const externalId of ['sf-held-1', 'sf-held-2']) {
      t!.db.run(
        sql`insert into set_aside_rows
              (account_id, state, reason, origin, date, amount_cents, raw_description, external_id, created_at)
            values (${accountId}, 'waiting', 'possible_duplicate', 'simplefin', ${today}, -4217, 'MAPLE GROCER', ${externalId},
                    '2026-03-18T13:15:00.000Z')`,
      );
    }
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');

    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText(/5 transactions need review/)).toBeTruthy();
    cleanup();

    currentUser.value = { id: childId, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(screen.queryByText(/transactions need review/)).toBeNull();
  });

  it('v1.60.0: the backup line is shown to an admin and to no member', async () => {
    const { adultId, childId } = await setup();
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');

    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const admin = render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(admin.container.querySelector('[data-testid="backup-health-line"]')).not.toBeNull();
    cleanup();

    currentUser.value = { id: childId, name: 'Kid', username: 'kid', role: 'member', visibility: 'household' };
    const member = render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(member.container.querySelector('[data-testid="backup-health-line"]')).toBeNull();
    cleanup();

    currentUser.value = { id: childId, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    const self = render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(self.container.querySelector('[data-testid="backup-health-line"]')).toBeNull();
  });

  it('a household viewer keeps the full card set, including net worth, top merchants and the person switcher', async () => {
    const { adultId } = await setup();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText('Net worth')).toBeTruthy();
    expect(screen.getByText('Top merchants')).toBeTruthy();
    // v1.25.0 backlog item 15: same role change as the self-viewer test above.
    expect(screen.getByRole('navigation', { name: 'Whose money to show' })).toBeTruthy();
  });

  /**
   * F-01 (v1.31.0). The Top merchants card is scoped to the month being viewed AND to the person
   * pill, so its link has to carry both: a bare `?q=<merchant>` opens the household's whole
   * history at that merchant, which is not the figure the card just stated.
   *
   * The seeded description is 'BIG STORE' but the row reads 'BIG', and that is the point of
   * asserting on this merchant rather than a name that survives untouched: `topMerchants` groups
   * by transactions.normalized_merchant, and normalizeMerchant() drops the bare token 'STORE' as
   * a store-number marker (src/lib/categorize/normalize.ts). So the link has to carry the
   * NORMALIZED name -- which is what `?q=` matches against on the receiving page
   * (transactions.ts's `upper(normalizedMerchant) like`) -- and a future edit that "helpfully"
   * passed the raw bank description instead would fail here rather than ship a link that lands
   * on a filter matching nothing.
   */
  it('links each top merchant to that merchant within the month the card is showing', async () => {
    const { adultId } = await setup();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByRole('link', { name: 'BIG' }).getAttribute('href')).toBe(
      `/transactions?range=custom&from=${monthStart(currentMonth())}&to=${monthEnd(currentMonth())}&q=BIG`,
    );
  });

  it('carries the person pill into the merchant link, so the list answers the question the card answered', async () => {
    const { adultId, childId } = await setup();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({ person: String(childId) }) }));

    expect(screen.getByRole('link', { name: 'KID SHOP' }).getAttribute('href')).toContain(`&person=${childId}&`);
  });

  // v1.13.0 whole-branch review, item I2.
  it("passes QuickAddTransaction only { id, name } per person -- no username, no totpEnabled, no other UserRecord field", async () => {
    const { adultId } = await setup();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const people = capturedQuickAddProps.people as Array<Record<string, unknown>>;
    expect(people.length).toBeGreaterThan(0);
    for (const person of people) {
      expect(Object.keys(person).sort()).toEqual(['id', 'name']);
    }
  });

  // Review fix-round: the page guide's "Loans, net worth ... stay household-wide" clause (and
  // the new Loans-vs-"Who owes us" sentence) is household-viewer copy -- a self viewer has no
  // Loans card and no person pills, so that whole clause is gated on !selfScoped and replaced
  // with one short sentence about their own "Owed to you" card (the BM/P11 defect class).
  it('a self viewer\'s page guide never claims anything is household-wide', async () => {
    const { childId } = await setup();
    currentUser.value = { id: childId, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const guide = screen.getByText('What is this page for?').closest('details');
    expect(guide).not.toBeNull();
    expect(guide!.textContent).not.toMatch(/household/i);
    expect(guide!.textContent).not.toMatch(/Who owes us/);
    expect(guide!.textContent).toMatch(/Owed to you/);
  });

  it('a household viewer\'s page guide still explains Loans vs "Who owes us"', async () => {
    const { adultId } = await setup();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const guide = screen.getByText('What is this page for?').closest('details');
    expect(guide).not.toBeNull();
    expect(guide!.textContent).toMatch(/household-wide/);
    expect(guide!.textContent).toMatch(/Who owes us/);
  });

  // v1.13.1 review A: DashboardPage passed listAttributablePeople() into QuickAddTransaction
  // without the selfScoped gate the rest of the file uses -- a self viewer's RSC payload
  // carried the whole household roster even though nothing on the page renders it.
  it('does not hand a self viewer the household roster via QuickAddTransaction', async () => {
    const { childId } = await setup();
    currentUser.value = { id: childId, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const people = capturedQuickAddProps.people as Array<Record<string, unknown>>;
    expect(people).toEqual([]);
  });

  // v1.16.0 Lane C item 1: the dashboard's Quick add now folds away behind an "Add a
  // transaction" button, exactly like Transactions' own copy (ruling S6) -- the global rule
  // behind this plan is that a form which CREATES something sits behind a button, and this was
  // the largest block on the dashboard's card while being the least-used control on it.
  it('passes collapsible to QuickAddTransaction, so the dashboard card starts folded away', async () => {
    const { adultId } = await setup();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(capturedQuickAddProps.collapsible).toBe(true);
  });

  // v1.15.0 (responsive rows, ruling S3): the category is what tells one budget row from
  // another on this widget, so it must carry cell-stack-headline.
  it('the budgets table\'s Category cell carries cell-stack-headline', async () => {
    const { adultId } = await setup();
    const categoryId = createCategory({ name: 'Groceries', parentId: null });
    createManualTransaction({
      accountId: createAccount({ name: 'Cash', type: 'cash', ownerUserId: adultId }),
      date: today,
      description: 'SUPERMARKET',
      amountCents: -3000,
      categoryId,
      attributedUserId: adultId,
      userId: adultId,
      actorRole: 'admin',
    });
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const table = screen.getByText('Groceries').closest('table');
    const headlineCell = table?.querySelector('tbody tr td:first-child');
    expect(headlineCell?.className).toContain('cell-stack-headline');
  });
});

/**
 * Lane 1 of the 2026-08-30 plan (ruling U1): v1.17.0 stated the month three times in this
 * header -- an `AUGUST 2026` eyebrow above the greeting, the MonthNav pill, and a second visible
 * `<input type="month">` beside it, two of the three interactive. This block proves the eyebrow
 * and the second input are both gone, the subtitle no longer claims anything is "this month" (a
 * sentence that goes wrong the instant MonthNav is used to look at any other month), and
 * prev/next print short month names rather than the raw ISO keys they used to.
 */
describe('DashboardPage — ruling U1 (the month is stated once, by the control that changes it)', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });

  async function setupBasic() {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    return { adultId: adult.id };
  }

  it('has no eyebrow above the greeting, and exactly one <input type="month"> on the whole page', async () => {
    const { adultId } = await setupBasic();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    const { container } = render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    // `.eyebrow` is a shared style class other widgets legitimately use too (StatTile's own
    // "Spent this month" label, for one) -- what proves THIS defect fixed is that the <h1> has
    // no eyebrow sibling of its own any more, so its previous sibling within PageHeader's wrapper
    // is gone outright rather than merely renamed.
    const heading = screen.getByRole('heading', { level: 1, name: /Hello, Adult/ });
    expect(heading.previousElementSibling).toBeNull();
    // v1.17.0 rendered a second, visible <input type="month"> beside the pill -- ruling U1
    // collapses it behind the pill (still in the DOM for keyboards/mobile) rather than adding a
    // third statement of the month.
    expect(container.querySelectorAll('input[type="month"]').length).toBe(1);
    // The pill is now the only place the month is named.
    expect(screen.getByText(monthLabel(currentMonth()))).toBeTruthy();
  });

  it('the subtitle no longer says "this month"', async () => {
    const { adultId } = await setupBasic();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText('Everything the household spent and brought in.')).toBeTruthy();
    expect(screen.queryByText('Everything the household spent and brought in this month.')).toBeNull();
  });

  it('MonthNav prev/next print three-letter month names, never raw ISO', async () => {
    const { adultId } = await setupBasic();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    const { container } = render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const monthLinks = Array.from(container.querySelectorAll('nav[aria-label="Change month"] a')) as HTMLAnchorElement[];
    const expectedPrev = monthLabel(addMonths(currentMonth(), -1)).slice(0, 3);
    const expectedNext = monthLabel(addMonths(currentMonth(), 1)).slice(0, 3);
    expect(monthLinks.map((a) => a.textContent)).toEqual([`← ${expectedPrev}`, `${expectedNext} →`]);
  });
});

/**
 * Lane 3 item 2 (MonthNav on the dashboard) and item 3 (ruling T7: the dashboard follows
 * `?month=`, and every section that does not gets an "as of today" note or is hidden outright).
 * A separate describe block, own seeded db, so a past month's data does not have to share
 * fixtures with the "today" scenarios the block above already covers.
 */
describe('DashboardPage — ruling T7 (month filter)', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });

  const today = todayIso();
  const prevMonth = addMonths(currentMonth(), -1);

  async function setupMonths() {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
    recordBalanceSnapshot({ accountId, date: today, balanceCents: 500_000, source: 'manual' });
    // Categorised, though it no longer has to be: before item 8a (2026-08-30 plan), "Spent this
    // month" read budgetTotals(budgetProgress(month)), which attributes spend by category id and
    // never saw an uncategorised (categoryId: null) transaction at all -- unlike cashflowTrend
    // (Money in/Net/savingsProgress), which counted every uncategorised row as spend. Item 4
    // moved "Spent this month" onto cashflowTrend too, so both would now follow the chosen month
    // regardless of category; this fixture is kept categorised anyway so this test still proves
    // the ORIGINAL claim (budgetProgress itself honours `month`) rather than only the newer one.
    const categoryId = createCategory({ name: 'Old Month Category', parentId: null });
    createManualTransaction({
      accountId,
      date: `${prevMonth}-05`,
      description: 'OLD MONTH SPEND',
      amountCents: -4000,
      categoryId,
      attributedUserId: adult.id,
      userId: adult.id,
      actorRole: 'admin',
    });
    return { adultId: adult.id };
  }

  it('a malformed ?month= falls back to the current month instead of throwing', async () => {
    const { adultId } = await setupMonths();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    await expect(DashboardPage({ searchParams: Promise.resolve({ month: 'not-a-month' }) })).resolves.toBeTruthy();
  });

  it('a past month shows the Viewing banner and follows spend into "Spent this month"', async () => {
    const { adultId } = await setupMonths();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({ month: prevMonth }) }));

    expect(screen.getByText(new RegExp(`Viewing ${monthLabel(prevMonth)}`))).toBeTruthy();
    // Ruling T7: "Spent this month" follows the chosen month, so the OLD MONTH SPEND transaction
    // (dated in prevMonth, not today) shows up in this tile's own figure.
    const spentTile = screen.getByText('Spent this month').closest('div');
    expect(spentTile?.textContent).toContain('$40.00');
  });

  it('ruling T7: "Safe to spend" (the Coming up card) is hidden entirely for a past month', async () => {
    const { adultId } = await setupMonths();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({ month: prevMonth }) }));
    expect(screen.queryByText('Coming up')).toBeNull();
  });

  it('the current month shows neither the Viewing banner nor any "as of today" note, and Coming up is present', async () => {
    const { adultId } = await setupMonths();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.queryByText(/^Viewing /)).toBeNull();
    expect(screen.queryByText(/As of today, not/)).toBeNull();
  });

  it('MonthNav prev/next and the person pills both carry the other\'s param, so switching one never resets the other', async () => {
    const { adultId } = await setupMonths();
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    const { container } = render(await DashboardPage({ searchParams: Promise.resolve({ month: prevMonth }) }));

    const householdPill = screen.getByText('Household').closest('a') as HTMLAnchorElement;
    expect(householdPill.getAttribute('href')).toBe(`/dashboard?month=${prevMonth}`);

    const monthLinks = Array.from(container.querySelectorAll('nav[aria-label="Change month"] a')) as HTMLAnchorElement[];
    expect(monthLinks.map((a) => a.getAttribute('href'))).toEqual([
      `/dashboard?month=${addMonths(prevMonth, -1)}`,
      `/dashboard?month=${addMonths(prevMonth, 1)}`,
    ]);
  });

  // Lane 3 item 4. Ruling T1a: the household has NO savings-type account in this fixture, so
  // the tile must name that setup rather than silently showing a low or zero figure -- exactly
  // the trap ruling T1 case 3 describes (an unflagged transfer to an outside bank understates
  // the month).
  it('Saved this month names the no-savings-account setup; Cash runway shows a figure from the recorded balance', async () => {
    const { adultId } = await setupMonths();
    saveSavingsTarget({ month: currentMonth(), mode: 'percent', value: 20 });
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const savedTile = screen.getByText('Saved this month').closest('div');
    expect(savedTile?.textContent).toContain("doesn't track counts as spending unless the transaction is marked a transfer");

    const runwayTile = screen.getByText('Cash runway').closest('div');
    expect(runwayTile?.textContent).toContain('As of today');
    // This fixture's only spend is a single $40 transaction in the previous month, so exactly one
    // of the six trailing months the runway asks for has any data. The tile says so, and still
    // shows the figure: the average is $40 over 1 month, never $40 spread across 6 (the leading
    // five months predate this household entirely -- see cashRunway's own trim, src/lib/runway.ts).
    expect(runwayTile?.textContent).toContain('$40.00 average monthly spend');
    expect(runwayTile?.textContent).toContain('based on 1 month of history');
    expect(runwayTile?.textContent).not.toContain('1 months');
    expect(runwayTile?.textContent).toContain('months covered');
  });

  // Ruling T3: household scope only -- a self viewer gets neither tile, the same gate net worth
  // already uses.
  it('a self viewer sees neither Saved this month nor Cash runway', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const child = await createUser({ name: 'Kid', username: 'kid', password: 'correct horse battery', role: 'member' });
    void adult;
    currentUser.value = { id: child.id, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.queryByText('Saved this month')).toBeNull();
    expect(screen.queryByText('Cash runway')).toBeNull();
  });

  // Item 1 (2026-08-30 plan): the dashboard's 12-month card renders SavingsChart, the same
  // component Reports uses, in place of the plain CashflowChart -- fed a target resolved per
  // month via savingsProgress() (ruling T1). Only the current month gets a target here, so this
  // also proves the other 11 months in the trailing window carry `targetCents: null` rather than
  // a fallback 0 (SavingsChart.tsx's own docblock: a null-vs-0 mixup would draw a dashed target
  // line reading "your target was nothing" for a month that in fact had no target at all).
  it('renders the savings chart trimmed to the months with real history, and a month with no target carries targetCents: null, never 0', async () => {
    const { adultId } = await setupMonths();
    saveSavingsTarget({ month: currentMonth(), mode: 'amount', value: 20000 });
    currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const data = capturedSavingsChartProps.data as Array<{ month: string; targetCents: number | null }>;
    // Item 5 (2026-08-30 plan): setupMonths' only transaction is dated prevMonth, so every one
    // of the 10 months before it is a leading month with no history and is trimmed -- only
    // prevMonth and currentMonth (the two REAL months in this fixture) survive, not all 12.
    expect(data.map((row) => row.month)).toEqual([prevMonth, currentMonth()]);
    expect(data.find((row) => row.month === currentMonth())?.targetCents).toBe(20000);
    // prevMonth (set up by setupMonths' own fixture) never got a target -- it must read `null`,
    // not `0`.
    expect(data.find((row) => row.month === prevMonth)?.targetCents).toBeNull();
  });

  // Ruling T3: the savings target is household-scope only, the same gate the "Saved this month"
  // tile above already uses -- a self-scoped viewer must never receive a resolved target on the
  // chart either, even when the household has one on file for the current month.
  it('a self-scoped viewer never receives a resolved savings target on the chart, even when one is set', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const child = await createUser({ name: 'Kid', username: 'kid', password: 'correct horse battery', role: 'member' });
    void adult;
    // Item 5: with no history at all for this child, the trim below would leave the chart with
    // nothing to show -- one of their own transactions, dated today, is what this test needs to
    // exercise the target-nulling behavior on a non-empty chart.
    const accountId = createAccount({ name: 'Kid Chequing', type: 'chequing', ownerUserId: child.id });
    createManualTransaction({
      accountId,
      date: today,
      description: 'KID SNACK',
      amountCents: -500,
      categoryId: null,
      attributedUserId: child.id,
      userId: adult.id,
      actorRole: 'admin',
    });
    saveSavingsTarget({ month: currentMonth(), mode: 'amount', value: 20000 });
    currentUser.value = { id: child.id, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const data = capturedSavingsChartProps.data as Array<{ targetCents: number | null }>;
    expect(data.length).toBeGreaterThan(0);
    expect(data.every((row) => row.targetCents === null)).toBe(true);
  });

  /**
   * v1.21.0 plan, item 5, defect 1. This is a real reported shape: a household a few
   * weeks old, whose only real history is the last couple of months, used to see all 12 trailing
   * months plotted (ten of them at a flat 0,0) and a card confidently titled "12-month cashflow".
   */
  describe('item 5: the 12-month cashflow card names how much history it actually has', () => {
    it('with two real months, the title and description say 2, not 12', async () => {
      const { adultId } = await setupMonths();
      currentUser.value = { id: adultId, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
      const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
      // Viewing prevMonth (not the current month) so the "Always the trailing..." clause, which
      // only appears once the viewed month differs from today, is on screen to assert against.
      const { container } = render(await DashboardPage({ searchParams: Promise.resolve({ month: prevMonth }) }));

      expect(screen.getByText('2-month cashflow')).toBeTruthy();
      expect(screen.queryByText('12-month cashflow')).toBeNull();
      expect(container.textContent).toContain(`Always the trailing 2 months to today, not ${monthLabel(prevMonth)}.`);
    });

    it('with only the current month of history, the title reads as one month, not "1-month"', async () => {
      t = createTestDb();
      const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
      const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
      createManualTransaction({
        accountId,
        date: today,
        description: 'FIRST EVER PURCHASE',
        amountCents: -1000,
        categoryId: null,
        attributedUserId: adult.id,
        userId: adult.id,
        actorRole: 'admin',
      });
      currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
      const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(screen.getByText("This month's cashflow")).toBeTruthy();
      expect(capturedSavingsChartProps.data).toEqual([expect.objectContaining({ month: currentMonth() })]);
    });

    it('with no transactions at all, shows an empty state instead of an empty chart', async () => {
      t = createTestDb();
      const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
      createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
      currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
      const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(screen.getByText('Cashflow')).toBeTruthy();
      expect(screen.getByText('No transactions yet to chart.')).toBeTruthy();

      // Item 14, checked from the same fixture: a household this new has zero complete months
      // to average, and the runway tile must say so honestly rather than the old, actively false
      // "no spending history yet to average" (this page shows nothing BUT this household's own
      // lack of history, so there is nothing on screen that sentence was ever true against).
      const runwayTile = screen.getByText('Cash runway').closest('div');
      expect(runwayTile?.textContent).not.toContain('no spending history');
      expect(runwayTile?.textContent).toContain('one complete month');
    });
  });
});

/**
 * Item 4 (2026-08-30 plan): "Spent this month" now counts EVERYTHING cashflowTrend counts
 * (uncategorized rows included), so it reconciles with "Money in" and "Net this month" on the
 * face of the card, and names the uncategorized share with a link to the review queue.
 */
describe('DashboardPage — item 4 (Spent tile counts everything)', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });

  const today = todayIso();

  it('Spent this month includes uncategorized spend, reconciles Money in - Spent = Net, and names the uncategorized share with a link', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
    const salary = createCategory({ name: 'Salary', parentId: null, isIncome: true });
    const groceries = createCategory({ name: 'Groceries', parentId: null });
    createManualTransaction({
      accountId,
      date: today,
      description: 'PAYCHEQUE',
      amountCents: 500_000,
      categoryId: salary,
      attributedUserId: adult.id,
      userId: adult.id,
      actorRole: 'admin',
    });
    createManualTransaction({
      accountId,
      date: today,
      description: 'SUPERMARKET',
      amountCents: -100_000,
      categoryId: groceries,
      attributedUserId: adult.id,
      userId: adult.id,
      actorRole: 'admin',
    });
    createManualTransaction({
      accountId,
      date: today,
      description: 'UNKNOWN SHOP',
      amountCents: -25_000,
      categoryId: null,
      attributedUserId: adult.id,
      userId: adult.id,
      actorRole: 'admin',
    });
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    // $1,000.00 (Groceries) + $250.00 (uncategorized) = $1,250.00 -- before item 4 this tile
    // would have shown only $1,000.00 (budgetProgress never sees the uncategorized row at all).
    const spentTile = screen.getByText('Spent this month').closest('div');
    expect(spentTile?.textContent).toContain('$1,250.00');

    // The uncategorized share is named on the tile, linking to the review queue.
    const uncategorizedLink = screen.getByText('$250.00 not categorized yet');
    expect(uncategorizedLink.closest('a')?.getAttribute('href')).toBe('/transactions?review=1');

    // Money in ($5,000.00) - Spent ($1,250.00) = Net (+$3,750.00) -- the reconciliation item 4
    // exists to restore.
    const moneyInTile = screen.getByText('Money in').closest('div');
    expect(moneyInTile?.textContent).toContain('$5,000.00');
    const netTile = screen.getByText('Net this month').closest('div');
    expect(netTile?.textContent).toContain('+$3,750.00');
  });

  it('says nothing about uncategorized spend when there is none', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
    const groceries = createCategory({ name: 'Groceries', parentId: null });
    createManualTransaction({
      accountId,
      date: today,
      description: 'SUPERMARKET',
      amountCents: -100_000,
      categoryId: groceries,
      attributedUserId: adult.id,
      userId: adult.id,
      actorRole: 'admin',
    });
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const spentTile = screen.getByText('Spent this month').closest('div');
    expect(spentTile?.textContent).toContain('$1,000.00');
    expect(screen.queryByText(/not categorized yet/)).toBeNull();
  });
});

/**
 * Item 7 (2026-08-30 plan): when an active account has no balance snapshot at all, the Net worth
 * tile stops asserting a sign (accountsMissing > 0 means the sign is not established), marks the
 * figure "(partial)", and offers a route to fix it -- rather than rendering a confident green or
 * red figure that excludes the very accounts that could flip it.
 */
describe('DashboardPage — item 7 (Net worth stops asserting when accounts are missing)', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });

  const today = todayIso();

  it('marks the figure partial, drops the positive/negative tone, drops the delta, and links to Settings > Accounts', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const hasSnapshot = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
    createAccount({ name: 'Never snapshotted', type: 'credit', ownerUserId: adult.id });
    recordBalanceSnapshot({ accountId: hasSnapshot, date: today, balanceCents: 500_000, source: 'manual' });
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    const { container } = render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const netWorthTile = screen.getByText('Net worth').closest('div') as HTMLElement;
    expect(netWorthTile.textContent).toContain('(partial)');
    expect(netWorthTile.textContent).toContain('1 account has no balance yet');
    // No colored tone -- the sign is not established with an account excluded.
    const valueSpan = netWorthTile.querySelector('.money-lg') as HTMLElement;
    expect(valueSpan.className).not.toMatch(/money-pos|money-neg/);
    // No "vs last month" delta compounding the same unsupported claim a second way.
    expect(netWorthTile.textContent).not.toMatch(/vs last month/);

    const accountsLink = screen.getByText('Update in Settings and Accounts').closest('a');
    expect(accountsLink?.getAttribute('href')).toBe('/settings/accounts');
    void container;
  });

  it('keeps the positive/negative tone and the delta when no account is missing a balance', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
    // addMonths takes a MONTH KEY ('YYYY-MM'), not a full date -- monthEnd back to a real date.
    recordBalanceSnapshot({ accountId, date: monthEnd(addMonths(currentMonth(), -1)), balanceCents: 400_000, source: 'manual' });
    recordBalanceSnapshot({ accountId, date: today, balanceCents: 500_000, source: 'manual' });
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const netWorthTile = screen.getByText('Net worth').closest('div') as HTMLElement;
    expect(netWorthTile.textContent).not.toContain('(partial)');
    const valueSpan = netWorthTile.querySelector('.money-lg') as HTMLElement;
    expect(valueSpan.className).toMatch(/money-pos/);
    expect(netWorthTile.textContent).toMatch(/vs last month/);
    expect(screen.queryByText('Update in Settings and Accounts')).toBeNull();
  });
});

/**
 * v1.26.0 Lane 3b. RuleReviewCard (src/components/RuleReviewCard.tsx) is the standing notice
 * for "rules did this, nobody has looked" -- unreviewedRuleImports() (src/lib/import/commit.ts)
 * is deliberately not viewer-scoped, so these fixtures build imports/transactions rows with raw
 * SQL exactly the way tests/lib/import/rules-audit.test.ts's own setup() does (that file is
 * owned by a concurrent lane and is not touched here), rather than driving a real CSV through
 * commitStagedImport just to get a categorization_source of 'rule' onto a row.
 */
describe('DashboardPage — Lane 3b: the unreviewed-rule-imports card', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });

  function addImport(accountId: number, userId: number, filename: string): number {
    const row = t!.db.get<{ id: number }>(sql`
      insert into imports (account_id, profile_id, filename, imported_by, rows_added, rows_duplicate, rows_error, created_at)
      values (${accountId}, null, ${filename}, ${userId}, 0, 0, 0, ${nowIso()})
      returning id`);
    return row.id;
  }

  function addRuleRow(accountId: number, importId: number, userId: number, description = 'CORNER MARKET'): number {
    const row = t!.db.get<{ id: number }>(sql`
      insert into transactions (account_id, import_id, date, raw_description, normalized_merchant, amount_cents,
                                category_id, categorization_source, is_transfer, hash_version, created_by, created_at, updated_at)
      values (${accountId}, ${importId}, '2026-03-04', ${description}, ${description}, -2500,
              null, 'rule', 0, 1, ${userId}, ${nowIso()}, ${nowIso()})
      returning id`);
    return row.id;
  }

  it('renders nothing at all when no import is unreviewed', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.queryByText('Rules categorized these on import')).toBeNull();
  });

  it('lists an unreviewed import with account, filename and count, linking to the fixed audit contract URL', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Joint Chequing', type: 'chequing', ownerUserId: adult.id });
    const importId = addImport(accountId, adult.id, 'march.csv');
    addRuleRow(accountId, importId, adult.id, 'CORNER MARKET');
    addRuleRow(accountId, importId, adult.id, 'FUEL DEPOT');
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText('Rules categorized these on import')).toBeTruthy();
    expect(screen.getByText('Joint Chequing')).toBeTruthy();
    expect(screen.getByText(/march\.csv/)).toBeTruthy();
    expect(screen.getByText(/2 transactions categorized by a rule/)).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Check' });
    // The URL contract is fixed (v1.26.0 Lane 3a/3b) -- never a param this lane invents.
    expect(link.getAttribute('href')).toBe(`/transactions?import=${importId}&source=rule&group=category`);
  });

  it('shows five rows and holds the rest in an in-place disclosure', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Joint Chequing', type: 'chequing', ownerUserId: adult.id });
    for (let i = 0; i < 7; i += 1) {
      const importId = addImport(accountId, adult.id, `statement-${i}.csv`);
      addRuleRow(accountId, importId, adult.id, `MERCHANT ${i}`);
    }
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    // RULE_REVIEW_ROW_LIMIT (RuleReviewCard.tsx) is 5 -- 7 unreviewed imports means 5 rows and
    // a disclosure holding the other 2 -- every unreviewed import is on the card, none truncated.
    const summary = screen.getByText('+2 more to check');
    const details = summary.closest('details') as HTMLElement;
    expect(summary.tagName).toBe('SUMMARY');
    expect(within(details).getAllByRole('link', { name: 'Check', hidden: true })).toHaveLength(2);
    const allChecks = screen.getAllByRole('link', { name: 'Check', hidden: true });
    expect(allChecks.filter((a) => !details.contains(a))).toHaveLength(5);
    const overflowLinks = Array.from(document.querySelectorAll('a')).filter((a) => /more to check/.test(a.textContent ?? ''));
    expect(overflowLinks).toEqual([]);
  });

  it('a self viewer never sees the card, even with an unreviewed import on the books', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const kid = await createUser({ name: 'Kid', username: 'kid', password: 'correct horse battery', role: 'member' });
    const accountId = createAccount({ name: 'Joint Chequing', type: 'chequing', ownerUserId: adult.id });
    const importId = addImport(accountId, adult.id, 'march.csv');
    addRuleRow(accountId, importId, adult.id);
    currentUser.value = { id: kid.id, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.queryByText('Rules categorized these on import')).toBeNull();
  });

  it('dismiss calls markImportRulesReviewed, and the entry disappears from the card', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Joint Chequing', type: 'chequing', ownerUserId: adult.id });
    const importId = addImport(accountId, adult.id, 'march.csv');
    addRuleRow(accountId, importId, adult.id);
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };

    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText('Rules categorized these on import')).toBeTruthy();

    // dismissRuleImportAction (src/app/(app)/dashboard/actions.ts) is the real 'use server'
    // function -- invoked directly with a FormData rather than through the rendered
    // DismissImportForm, the same reasoning tests/app/import-actions.test.ts and
    // tests/app/bills-actions.test.ts give for calling their own actions directly against a
    // real DB instead of simulating a click through jsdom.
    const { dismissRuleImportAction } = await import('@/app/(app)/dashboard/actions');
    const fd = new FormData();
    fd.set('importId', String(importId));
    const result = await dismissRuleImportAction({}, fd);
    expect(result.error).toBeUndefined();

    cleanup();
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(screen.queryByText('Rules categorized these on import')).toBeNull();
  });
});

/**
 * The card's "Dismiss all" (src/components/DismissAllImportsForm.tsx). Same guards, same
 * revalidation and same state shape as the single dismiss above, and it acts only on the ids the
 * form posts -- the ones the card listed -- never on "every unreviewed import in the database".
 */
describe('dismissAllRuleImportsAction', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });

  function addImport(accountId: number, userId: number, filename: string): number {
    return t!.db.get<{ id: number }>(sql`
      insert into imports (account_id, profile_id, filename, imported_by, rows_added, rows_duplicate, rows_error, created_at)
      values (${accountId}, null, ${filename}, ${userId}, 0, 0, 0, ${nowIso()})
      returning id`).id;
  }

  function addRuleRow(accountId: number, importId: number, userId: number): void {
    t!.db.run(sql`
      insert into transactions (account_id, import_id, date, raw_description, normalized_merchant, amount_cents,
                                category_id, categorization_source, is_transfer, hash_version, created_by, created_at, updated_at)
      values (${accountId}, ${importId}, '2026-03-04', 'PANTRY PLUS', 'PANTRY PLUS', -1800,
              null, 'rule', 0, 1, ${userId}, ${nowIso()}, ${nowIso()})`);
  }

  async function seed(count: number) {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Everyday Spending', type: 'chequing', ownerUserId: adult.id });
    const ids: number[] = [];
    for (let i = 0; i < count; i += 1) {
      const importId = addImport(accountId, adult.id, `batch-${i}.csv`);
      addRuleRow(accountId, importId, adult.id);
      ids.push(importId);
    }
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    return { ids };
  }

  function form(ids: Array<number | string>): FormData {
    const fd = new FormData();
    for (const id of ids) fd.append('importId', String(id));
    return fd;
  }

  async function unreviewedIds(): Promise<number[]> {
    const { unreviewedRuleImports } = await import('@/lib/import/commit');
    return unreviewedRuleImports()
      .map((row) => row.importId)
      .sort((a, b) => a - b);
  }

  it('marks exactly the posted imports reviewed and leaves an unlisted one on the card', async () => {
    const { ids } = await seed(3);
    const { dismissAllRuleImportsAction } = await import('@/app/(app)/dashboard/actions');

    // The third import stands in for one that arrived after the page loaded: not on the form.
    const result = await dismissAllRuleImportsAction({}, form([ids[0], ids[1]]));
    expect(result).toEqual({});
    expect(await unreviewedIds()).toEqual([ids[2]]);
  });

  it('revalidates exactly what the single dismiss revalidates', async () => {
    const { ids } = await seed(3);
    const { dismissAllRuleImportsAction, dismissRuleImportAction } = await import('@/app/(app)/dashboard/actions');

    vi.mocked(revalidatePath).mockClear();
    const single = new FormData();
    single.set('importId', String(ids[0]));
    await dismissRuleImportAction({}, single);
    const singlePaths = vi.mocked(revalidatePath).mock.calls.map((call) => call[0]);

    vi.mocked(revalidatePath).mockClear();
    await dismissAllRuleImportsAction({}, form([ids[1], ids[2]]));
    const allPaths = vi.mocked(revalidatePath).mock.calls.map((call) => call[0]);

    expect(singlePaths).toEqual(['/dashboard']);
    expect(allPaths).toEqual(singlePaths);
  });

  it('refuses a self-scoped viewer, as the single dismiss does, and writes nothing', async () => {
    const { ids } = await seed(2);
    const kid = await createUser({ name: 'Kid', username: 'kid', password: 'correct horse battery', role: 'member' });
    currentUser.value = { id: kid.id, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    const { dismissAllRuleImportsAction, dismissRuleImportAction } = await import('@/app/(app)/dashboard/actions');

    const single = new FormData();
    single.set('importId', String(ids[0]));
    const singleResult = await dismissRuleImportAction({}, single);
    const allResult = await dismissAllRuleImportsAction({}, form(ids));
    expect(singleResult.error).toBe('Not available on this account.');
    expect(allResult).toEqual(singleResult);
    expect(await unreviewedIds()).toEqual(ids);
  });

  it('refuses a cross-origin post and writes nothing', async () => {
    const { ids } = await seed(2);
    const { dismissAllRuleImportsAction } = await import('@/app/(app)/dashboard/actions');
    const saved = requestHeaders;
    requestHeaders = new Headers({ origin: 'http://evil.example', host: 'nas.local:3000' });
    try {
      expect(await dismissAllRuleImportsAction({}, form(ids))).toEqual({ error: CROSS_ORIGIN_ERROR });
    } finally {
      requestHeaders = saved;
    }
    expect(await unreviewedIds()).toEqual(ids);
  });

  it('rejects the whole request when any id is malformed, or when none is posted', async () => {
    const { ids } = await seed(2);
    const { dismissAllRuleImportsAction } = await import('@/app/(app)/dashboard/actions');

    expect(await dismissAllRuleImportsAction({}, form([ids[0], 'abc']))).toEqual({ error: 'Invalid request.' });
    expect(await dismissAllRuleImportsAction({}, form([ids[0], -3]))).toEqual({ error: 'Invalid request.' });
    expect(await dismissAllRuleImportsAction({}, form([]))).toEqual({ error: 'Invalid request.' });
    const withFile = form([ids[0]]);
    withFile.append('importId', new File(['1'], 'not-an-id.txt'));
    expect(await dismissAllRuleImportsAction({}, withFile)).toEqual({ error: 'Invalid request.' });
    expect(await dismissAllRuleImportsAction({}, form(Array.from({ length: 1001 }, () => ids[0])))).toEqual({
      error: 'Invalid request.',
    });
    expect(await unreviewedIds()).toEqual(ids);
  });

  it('accepts a repeated id and marks it once', async () => {
    const { ids } = await seed(2);
    const { dismissAllRuleImportsAction } = await import('@/app/(app)/dashboard/actions');
    expect(await dismissAllRuleImportsAction({}, form([ids[0], ids[0]]))).toEqual({});
    expect(await unreviewedIds()).toEqual([ids[1]]);
  });

  it('checks in the single dismiss order: origin, then viewer, then the ids', async () => {
    await seed(2);
    const kid = await createUser({ name: 'Kid', username: 'kid', password: 'correct horse battery', role: 'member' });
    currentUser.value = { id: kid.id, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    const { dismissAllRuleImportsAction } = await import('@/app/(app)/dashboard/actions');

    // A self viewer posting junk is refused as a self viewer, not as a bad request.
    expect(await dismissAllRuleImportsAction({}, form(['abc']))).toEqual({ error: 'Not available on this account.' });

    // A cross-origin post is refused as cross-origin before the viewer is looked at.
    const saved = requestHeaders;
    requestHeaders = new Headers({ origin: 'http://evil.example', host: 'nas.local:3000' });
    try {
      expect(await dismissAllRuleImportsAction({}, form(['abc']))).toEqual({ error: CROSS_ORIGIN_ERROR });
    } finally {
      requestHeaders = saved;
    }
  });

  it('the dashboard offers Dismiss all with two imports and not with one', async () => {
    const { ids } = await seed(2);
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByRole('button', { name: 'Dismiss all' })).toBeTruthy();

    const single = new FormData();
    single.set('importId', String(ids[0]));
    const { dismissRuleImportAction } = await import('@/app/(app)/dashboard/actions');
    await dismissRuleImportAction({}, single);

    cleanup();
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText('Rules categorized these on import')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Dismiss all' })).toBeNull();
  });
});

/**
 * Reported 2026-09-20: the Needs-a-look card had no way to clear a finding that had been looked at
 * and judged fine. The action behind the new per-row button, invoked directly against a real DB --
 * the same approach the dismiss test above takes.
 */
describe('dismissInsightAction (2026-09-20)', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });

  it('refuses a key that is not one of the three shapes a detector produces', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };

    const { dismissInsightAction } = await import('@/app/(app)/dashboard/actions');
    const fd = new FormData();
    fd.set('key', 'merchant:GROCERY STORE');
    expect((await dismissInsightAction({}, fd)).error).toBe('Invalid request.');
  });

  /**
   * R2. The card is viewer-scoped, so a self-scoped member never sees somebody else's charge here
   * -- but this route is reachable directly, and the action must not take the card's word for it.
   */
  it('refuses a self-scoped member clearing a finding about somebody else', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const member = await createUser({ name: 'Member', username: 'member', password: 'correct horse battery', role: 'member' });
    const accountId = createAccount({ name: 'Joint Chequing', type: 'chequing', ownerUserId: adult.id });
    const theirs = createManualTransaction({
      accountId,
      date: todayIso(),
      description: 'GROCERY STORE',
      amountCents: -92000,
      categoryId: null,
      attributedUserId: adult.id,
      userId: adult.id,
      actorRole: 'admin',
    });
    currentUser.value = { id: member.id, name: 'Member', username: 'member', role: 'member', visibility: 'self' };

    const { dismissInsightAction } = await import('@/app/(app)/dashboard/actions');
    const fd = new FormData();
    fd.set('key', `unusual:${theirs}`);
    expect((await dismissInsightAction({}, fd)).error).toBe('Not available on this account.');
  });

  it('clears a finding about the viewer own charge', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Joint Chequing', type: 'chequing', ownerUserId: adult.id });
    const mine = createManualTransaction({
      accountId,
      date: todayIso(),
      description: 'GROCERY STORE',
      amountCents: -92000,
      categoryId: null,
      attributedUserId: adult.id,
      userId: adult.id,
      actorRole: 'admin',
    });
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };

    const { dismissInsightAction } = await import('@/app/(app)/dashboard/actions');
    const { listDismissedKeys } = await import('@/lib/insight-dismissals');
    const fd = new FormData();
    fd.set('key', `unusual:${mine}`);
    vi.mocked(revalidatePath).mockClear();
    expect((await dismissInsightAction({}, fd)).error).toBeUndefined();
    expect([...listDismissedKeys()]).toEqual([`unusual:${mine}`]);
    // Spec 2026-10-05 §2.1: the same finding is on Insights too.
    expect(vi.mocked(revalidatePath).mock.calls.map((call) => call[0])).toEqual(expect.arrayContaining(['/dashboard', '/insights']));
  });
});

/**
 * 2026-09-08, docs/superpowers/specs/2026-09-08-manual-digest-send-design.md. The dashboard's
 * "Send me a summary now" control and the action behind it. Same direct-invocation approach as the
 * dismiss test above: the real 'use server' function against a real DB, not a simulated click.
 */
describe('sending a spending summary on demand', () => {
  let t: TestDb | null = null;
  beforeEach(() => {
    // kickOutbox() now actually drains, so the sender must be stubbed or these tests would try to
    // reach a real SMTP relay.
    setNotifySenderForTests(async () => {});
    resetOutboxPumpForTests();
  });
  afterEach(() => {
    // The rate bucket is module-level and in-memory (src/lib/notify/ratelimit.ts), so it survives
    // a fresh database -- without this reset the three-per-hour cap would leak between the tests
    // below and whichever ran fourth would fail for the wrong reason.
    resetNotifyRateLimitsForTests();
    resetNotifySenderForTests();
    resetOutboxPumpForTests();
    t?.cleanup();
    t = null;
  });

  /**
   * Reported, 2026-09-08. This helper used to stop at creating the user, and every test below
   * still passed -- because the action reported success without checking whether anything had
   * actually been enqueued. A user with NO configured channel has nowhere to deliver to, which is
   * the state these tests were silently asserting was a successful send. Configuring a real email
   * target is what makes "sent" mean sent.
   */
  async function adminOnDashboard(withChannel = true): Promise<number> {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };
    if (withChannel) {
      saveSmtp({
        preset: 'brevo',
        host: 'smtp-relay.brevo.com',
        port: 587,
        security: 'starttls',
        username: 'me@example.invalid',
        password: 'pw',
        fromEmail: 'me@example.invalid',
        fromName: 'Budget Tracker',
        enabled: true,
      });
      saveEmailTarget({ userId: adult.id, destination: 'adult@example.invalid', enabled: true });
      // Deliberately NOT setPref(): the weekly_digest toggle stays OFF, which is the state a
      // household that has routed the digest to its family channel is in -- and the state in which
      // the button did nothing at all. A manual send must work anyway (ignoreEventPreference).
    }
    return adult.id;
  }

  it('sends even though the scheduled weekly_digest toggle is off', async () => {
    await adminOnDashboard();
    const { sendDigestNowAction } = await import('@/app/(app)/dashboard/actions');
    const fd = new FormData();
    fd.set('scope', 'self');
    // The reported actual configuration: digest routed to the family channel, so their personal
    // toggle is off. Refusing here is what made the button a no-op for them.
    expect(await sendDigestNowAction({}, fd)).toEqual({ sent: 'self' });
  });

  it('says so plainly when there is no channel to deliver on, instead of claiming success', async () => {
    await adminOnDashboard(false);
    const { sendDigestNowAction } = await import('@/app/(app)/dashboard/actions');
    const fd = new FormData();
    fd.set('scope', 'self');
    const result = await sendDigestNowAction({}, fd);
    expect(result.sent).toBeUndefined();
    expect(result.error).toMatch(/Nothing was sent/i);
  });

  it('drains the outbox rather than leaving the message for the five-minute tick', async () => {
    // The defect the report hit: the messages arrived with a real delay. enqueue() only writes a pending
    // row; without kickOutbox() delivery waits for the scheduler. A source assertion, because the
    // drain is fire-and-forget by design and has no return value to await.
    const source = fs.readFileSync(path.join(process.cwd(), 'src/app/(app)/dashboard/actions.ts'), 'utf8');
    expect(source).toContain('kickOutbox(');
    const enqueueAt = source.indexOf('evaluateWeeklyDigest({');
    const kickAt = source.indexOf('kickOutbox(');
    expect(enqueueAt).toBeGreaterThan(-1);
    expect(kickAt).toBeGreaterThan(enqueueAt);
  });

  it('offers the control in the dashboard header', async () => {
    await adminOnDashboard();
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByRole('button', { name: 'Send me a summary…' })).toBeTruthy();
  });

  it('reports which scope it sent to, so the person knows whether anyone else was notified', async () => {
    await adminOnDashboard();
    const { sendDigestNowAction } = await import('@/app/(app)/dashboard/actions');
    const fd = new FormData();
    fd.set('scope', 'self');
    const result = await sendDigestNowAction({}, fd);
    expect(result.error).toBeUndefined();
    expect(result.sent).toBe('self');
  });

  it('refuses a scope it does not recognise, before spending a rate-limit token on it', async () => {
    await adminOnDashboard();
    const { sendDigestNowAction } = await import('@/app/(app)/dashboard/actions');
    const fd = new FormData();
    fd.set('scope', 'everyone-on-the-internet');
    expect((await sendDigestNowAction({}, fd)).error).toBe('Invalid request.');
    // The token was NOT consumed: three real sends still succeed afterwards. Validation before the
    // limiter is what makes a malformed press free rather than costly.
    for (const _ of [1, 2, 3]) {
      const ok = new FormData();
      ok.set('scope', 'self');
      expect((await sendDigestNowAction({}, ok)).error).toBeUndefined();
    }
  });

  it('refuses the household scope for a self-scoped member, and only that scope', async () => {
    t = createTestDb();
    const kid = await createUser({ name: 'Kid', username: 'kid', password: 'correct horse battery', role: 'member' });
    currentUser.value = { id: kid.id, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    // A channel of their own, so the 'self' half below tests the REFUSAL rule rather than
    // accidentally testing "this account has nowhere to deliver".
    saveSmtp({
      preset: 'brevo',
      host: 'smtp-relay.brevo.com',
      port: 587,
      security: 'starttls',
      username: 'me@example.invalid',
      password: 'pw',
      fromEmail: 'me@example.invalid',
      fromName: 'Budget Tracker',
      enabled: true,
    });
    saveEmailTarget({ userId: kid.id, destination: 'kid@example.invalid', enabled: true });

    const { sendDigestNowAction } = await import('@/app/(app)/dashboard/actions');
    const household = new FormData();
    household.set('scope', 'household');
    expect((await sendDigestNowAction({}, household)).error).toBe('Not available on this account.');

    // Their own summary is untouched -- the refusal is about who else gets notified, not about
    // whether this person may have their own digest.
    const own = new FormData();
    own.set('scope', 'self');
    expect((await sendDigestNowAction({}, own)).sent).toBe('self');
  });

  it('does not offer the household option to a self-scoped member at all', async () => {
    t = createTestDb();
    const kid = await createUser({ name: 'Kid', username: 'kid', password: 'correct horse battery', role: 'member' });
    currentUser.value = { id: kid.id, name: 'Kid', username: 'kid', role: 'member', visibility: 'self' };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    // The trigger is there; what is absent is the choice the action would refuse. A control that
    // exists only to say no explains less than its absence does.
    expect(screen.getByRole('button', { name: 'Send me a summary…' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Everyone in the household' })).toBeNull();
  });

  it('rate-limits repeated presses, naming when to try again', async () => {
    await adminOnDashboard();
    const { sendDigestNowAction } = await import('@/app/(app)/dashboard/actions');
    const send = async () => {
      const fd = new FormData();
      fd.set('scope', 'self');
      return sendDigestNowAction({}, fd);
    };
    for (const _ of [1, 2, 3]) expect((await send()).error).toBeUndefined();
    const refused = await send();
    expect(refused.sent).toBeUndefined();
    expect(refused.error).toMatch(/Too many summaries sent just now\. Try again in \d+ minutes?\./);
  });

  it('refuses a cross-origin post before doing anything at all', async () => {
    await adminOnDashboard();
    const saved = requestHeaders;
    requestHeaders = new Headers({ origin: 'http://evil.example', host: 'nas.local:3000' });
    try {
      const { sendDigestNowAction } = await import('@/app/(app)/dashboard/actions');
      const fd = new FormData();
      fd.set('scope', 'household');
      expect((await sendDigestNowAction({}, fd)).error).toBe(CROSS_ORIGIN_ERROR);
    } finally {
      requestHeaders = saved;
    }
  });
});

/**
 * 2026-09-15, `$impeccable critique` P0, the remaining half: "the dashboard has no hierarchy -- it
 * is thirteen equal cards in one column." v1.40.0 gave the headline figure a ground; this splits
 * the BODY, so the column a card sits in is itself the priority signal.
 *
 *   left  (2/3) -- cards that ask for something: Needs a look, rules to review, bills coming up,
 *                  the month's budgets.
 *   right (1/3) -- reference the household reads rather than acts on: contracts expiring, what we
 *                  owe, who owes us.
 *
 * Not a cosmetic reshuffle: a person opening the app has one question, "is this month okay", and a
 * single column of identical rectangles refuses to rank anything for them.
 */
describe('DashboardPage — the body splits into act-on-this and read-this', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });
  const today = todayIso();

  async function household() {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
    recordBalanceSnapshot({ accountId, date: today, balanceCents: 500_000, source: 'manual' });
    return { adult, accountId };
  }

  it('renders both columns, and the aside sits inside the split', async () => {
    await household();
    const { container } = render(await (await import('@/app/(app)/dashboard/page')).default({ searchParams: Promise.resolve({}) }));
    const split = container.querySelector('[data-dash-split]');
    expect(split).toBeTruthy();
    expect(split?.querySelector('[data-dash-main]')).toBeTruthy();
    expect(split?.querySelector('[data-dash-aside]')).toBeTruthy();
  });

  /**
   * THE FAILURE MODE THIS GUARDS. Every card in the aside self-hides when it has nothing to show,
   * and each does it behind its OWN filter (a lent loan with a null balance still counts; one
   * repaid to zero does not). The page cannot predict that without copying three filters, so the
   * collapse is done in CSS off `:empty` -- which only works if the aside really is empty rather
   * than holding a stray whitespace node or a wrapper.
   */
  it('leaves the aside genuinely empty when a household has nothing to read, so the CSS can collapse it', async () => {
    await household();
    const { container } = render(await (await import('@/app/(app)/dashboard/page')).default({ searchParams: Promise.resolve({}) }));
    const aside = container.querySelector('[data-dash-aside]') as HTMLElement;
    expect(aside.children.length).toBe(0);
    expect(aside.textContent).toBe('');
  });

  it('puts a loan in the aside, not the main column', async () => {
    const { adult } = await household();
    const loanType = createItemType('Car loan type', 'loan');
    createWarrantyItem({
      name: 'Civic', vendor: null, model: null, serial: null, purchaseDate: '2026-01-01',
      warrantyMonths: null, isLifetime: false, priceCents: null, ownerUserId: adult.id,
      transactionId: null, typeId: loanType.id, notes: null, principalCents: 100_000,
      interestRateBps: null, currentBalanceCents: 100_000, balanceUpdatedAt: today,
      loanDirection: 'owed',
    });
    const { container } = render(await (await import('@/app/(app)/dashboard/page')).default({ searchParams: Promise.resolve({}) }));
    const aside = container.querySelector('[data-dash-aside]') as HTMLElement;
    expect(aside.textContent).toContain('Civic');
    expect((container.querySelector('[data-dash-main]') as HTMLElement).textContent).not.toContain('Civic');
  });

  /** The budgets card is the month's main act-on-this surface; it belongs on the left. */
  it('keeps the budgets card in the main column', async () => {
    await household();
    const { container } = render(await (await import('@/app/(app)/dashboard/page')).default({ searchParams: Promise.resolve({}) }));
    const main = container.querySelector('[data-dash-main]') as HTMLElement;
    expect(main.textContent).toContain('budgets');
  });

  /** The stat band and the charts stay full width -- the split is the BODY only. */
  it('leaves the headline band and the charts outside the split', async () => {
    await household();
    const { container } = render(await (await import('@/app/(app)/dashboard/page')).default({ searchParams: Promise.resolve({}) }));
    const split = container.querySelector('[data-dash-split]') as HTMLElement;
    expect(split.textContent).not.toContain('Spent this month');
  });
});

/**
 * 2026-09-15, the `$impeccable critique` finding I weighted highest: "on the worst money day of
 * the month this app goes red in six places at once and says nothing."
 *
 * A negative month lights up the Net tile, the budget bars, the review callout, Needs a look,
 * Contracts expiring and What we owe — all formally identical, none subordinated, nothing calm to
 * land on and nothing framing the month as ONE month. The app handles bad news with grace in
 * exactly one place today (NeedsALookCard: "Nothing here is a problem on its own").
 *
 * The answer is one line, and it is deliberately NOT reassurance. It is the household's own
 * history: how many of the recent months they finished in the black. That is a fact they can check
 * and act on, where "don't worry" is neither.
 *
 * THE HARD PART IS WHEN TO SAY NOTHING. A first-run household has no history, so the sentence
 * would either be a platitude or a lie. This app's whole discipline is refusing to state figures
 * it cannot stand behind — so with fewer than two months of history, it says nothing at all.
 */
describe('DashboardPage — a negative month is framed, not just reddened', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });
  const today = todayIso();

  async function household() {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
    return { adult, accountId };
  }

  function spend(accountId: number, adultId: number, date: string, amountCents: number) {
    createManualTransaction({
      accountId, date, description: 'BIG STORE', amountCents, categoryId: null,
      attributedUserId: adultId, userId: adultId, actorRole: 'admin',
    });
  }

  const dash = async () =>
    render(await (await import('@/app/(app)/dashboard/page')).default({ searchParams: Promise.resolve({}) }));

  it('says nothing when the month is positive', async () => {
    const { adult, accountId } = await household();
    spend(accountId, adult.id, today, 400_000);
    const { container } = await dash();
    expect(container.textContent).not.toMatch(/months? of the last/i);
  });

  /** No history means no honest sentence, so there is none. */
  it('says nothing on a first run, where there is no history to frame anything with', async () => {
    const { adult, accountId } = await household();
    spend(accountId, adult.id, today, -5_000);
    const { container } = await dash();
    expect(container.textContent).not.toMatch(/months? of the last/i);
  });

  it('frames a negative month with how many recent months ended in the black', async () => {
    const { adult, accountId } = await household();
    // Three earlier months finishing positive, then this one deep in the red.
    for (const back of [1, 2, 3]) {
      spend(accountId, adult.id, `${addMonths(currentMonth(), -back)}-05`, 300_000);
    }
    spend(accountId, adult.id, today, -80_000);

    const { container } = await dash();
    const note = container.querySelector('[data-month-framing]') as HTMLElement;
    expect(note).toBeTruthy();
    expect(note.textContent).toMatch(/3 of the last 4 months/i);
  });

  /** It must not claim a good run that did not happen. */
  it('tells the truth when the recent months were mostly negative too', async () => {
    const { adult, accountId } = await household();
    for (const back of [1, 2, 3]) {
      spend(accountId, adult.id, `${addMonths(currentMonth(), -back)}-05`, -20_000);
    }
    spend(accountId, adult.id, today, -80_000);

    const { container } = await dash();
    const note = container.querySelector('[data-month-framing]') as HTMLElement;
    expect(note.textContent).toMatch(/0 of the last 4 months/i);
    // No false comfort: the sentence changes when the history does not support one.
    expect(note.textContent).not.toMatch(/one month/i);
  });
});

/**
 * 2026-09-15, from a real dashboard. Three things that a screenshot made obvious and no
 * test had ever asked about.
 */
describe('DashboardPage — the stat tiles say one thing each', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });
  const today = todayIso();

  async function household() {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
    createManualTransaction({
      accountId, date: today, description: 'BIG STORE', amountCents: -5_000, categoryId: null,
      attributedUserId: adult.id, userId: adult.id, actorRole: 'admin',
    });
    return { adult, accountId };
  }

  const dash = async () =>
    render(await (await import('@/app/(app)/dashboard/page')).default({ searchParams: Promise.resolve({}) }));

  /**
   * "Net this month" and "Saved this month" rendered the SAME figure as two peer tiles, and the
   * second admitted in its own hint that nothing had moved to savings. Two cards, one fact.
   *
   * Saved earns its place only when a target exists — then it is about progress toward something
   * Net knows nothing about. With no target it is Net wearing a different label.
   */
  it('does not repeat the net figure as a second tile when no savings target is set', async () => {
    await household();
    const { container } = await dash();
    expect(container.textContent).toContain('Net this month');
    expect(container.textContent).not.toContain('Saved this month');
  });

  /**
   * The warning that made the old tile worth keeping is a caveat about the NET figure — money sent
   * to an untracked bank counts as spending — so it belongs on the tile it qualifies, not on one
   * that may not render.
   */
  it('keeps the untracked-savings warning, on the figure it is about', async () => {
    await household();
    const { container } = await dash();
    expect(container.textContent).toMatch(/No savings-type account is set up/i);
  });

  /**
   * A percentage against a near-zero prior month reads "-1109.4% vs last month", which is correct
   * and useless. src/lib/delta.ts owns the rule; this is the page actually using it.
   */
  it('never prints an unreadable percentage', async () => {
    await household();
    const { container } = await dash();
    // v1.60.0 item 4: the comparison names its window ("vs Feb 1-18"), so any "vs" counts.
    const absurd = [...(container.textContent ?? '').matchAll(/([-+]?\d+(?:\.\d+)?)%\s+vs /g)]
      .map((m) => Math.abs(Number(m[1])))
      .filter((pct) => pct > 300);
    expect(absurd).toEqual([]);
  });
});

/**
 * 2026-09-15, read off a real dashboard rather than a test fixture.
 *
 * The supporting-numbers grid was `sm:grid-cols-2 lg:grid-cols-3` over a run of tiles that
 * self-hide independently — Net worth, Recorded billing, Saved, Cash runway are each conditional,
 * so the count is anywhere from two to six. At five the last row held two tiles and one dead cell,
 * and the eye reads that gap as a tile that failed to load.
 *
 * A fixed column count cannot be right for a variable child count. The grid is a 6-track one now
 * and the CSS picks the spans from how many children there actually are, so every row is full at
 * every count. That decision lives in globals.css, which is why half of this block reads the
 * stylesheet: a Tailwind class list in the page cannot express "it depends how many".
 */
describe('DashboardPage — the stat grid never leaves a dead cell', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });

  const CSS = fs.readFileSync(path.join(process.cwd(), 'src/app/globals.css'), 'utf8');

  async function household() {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
    createManualTransaction({
      accountId, date: todayIso(), description: 'BIG STORE', amountCents: -5_000, categoryId: null,
      attributedUserId: adult.id, userId: adult.id, actorRole: 'admin',
    });
    return { adult, accountId };
  }

  it('hands the column count to CSS instead of pinning it in the markup', async () => {
    await household();
    const { container } = await render(
      await (await import('@/app/(app)/dashboard/page')).default({ searchParams: Promise.resolve({}) }),
    );
    const grid = container.querySelector('.stat-grid');
    expect(grid).not.toBeNull();
    expect(grid!.className).not.toMatch(/grid-cols-\d/);
  });

  it('defines a span for every count the tiles can produce', () => {
    // Two (Money in + Net, the only unconditional pair) through six (all four optionals present).
    for (const count of [2, 4, 5]) {
      expect(CSS).toContain(`:first-child:nth-last-child(${count})`);
    }
  });

  it('lays the odd counts out on a track grid that divides by both two and three', () => {
    const block = CSS.slice(CSS.indexOf('.stat-grid'));
    expect(block).toContain('repeat(6, minmax(0, 1fr))');
  });
});

/**
 * The month's spend was stated three times on one page: the headline band ("Spent this month"),
 * that band's own hint ("$A of $B budgeted"), and the budgets card header, which repeated the
 * budgeted pair AND added "$C spent in total".
 *
 * Worse than repetition: $C is the CATEGORIZED total (budgetTotals' own totalSpentCents) while the
 * band's figure is all spend, so the page printed two different numbers under two readings of the
 * same words. A reader who notices the gap has no way to learn what it is from the page.
 *
 * The band keeps both statements — it is the figure and its budget position. The budgets card says
 * what only it can say: how the categories below are doing against their limits.
 */
describe('DashboardPage — the month total is stated once', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });

  async function householdWithALimit() {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: adult.id });
    const categoryId = createCategory({ name: 'Groceries', parentId: null });
    upsertBudget({ scope: 'household', userId: null, categoryId, month: currentMonth(), amountCents: 20_000 });
    createManualTransaction({
      accountId, date: todayIso(), description: 'BIG STORE', amountCents: -25_000, categoryId,
      attributedUserId: adult.id, userId: adult.id, actorRole: 'admin',
    });
    return { adult, categoryId };
  }

  const dash = async () =>
    render(await (await import('@/app/(app)/dashboard/page')).default({ searchParams: Promise.resolve({}) }));

  it('drops the budgets card\u2019s restatement of a figure the band already carries', async () => {
    await householdWithALimit();
    const { container } = await dash();
    expect(container.textContent).not.toContain('spent in total');
  });

  it('says "of $X budgeted" exactly once', async () => {
    await householdWithALimit();
    const { container } = await dash();
    const stated = [...(container.textContent ?? '').matchAll(/of \$[\d,]+\.\d\d budgeted/g)];
    expect(stated).toHaveLength(1);
  });

  /** What the card replaces it with has to be worth the line: the state of the list below it. */
  it('tells the reader instead how the categories are doing', async () => {
    await householdWithALimit();
    const { container } = await dash();
    expect(container.textContent).toMatch(/1 over its limit/);
  });
});

/** Spec 2026-10-05 §2.1. The Dashboard keeps its short Needs a look, and links to the rest. */
describe('DashboardPage — Needs a look links to Insights', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });

  it('links the card to every insight, carrying the person pill', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Everyday Chequing', type: 'chequing', ownerUserId: adult.id });
    const today = todayIso();
    const spend = (date: string, description: string, cents: number) =>
      createManualTransaction({ accountId, date, description, amountCents: -cents, categoryId: null, attributedUserId: adult.id, userId: adult.id, actorRole: 'admin' });
    // History first, or there is no baseline and the card hides itself.
    spend(addDaysIso(today, -90), 'CEDAR PHONE CO', 6200);
    spend(today, 'HARBOUR INSURANCE', 13400);
    spend(today, 'HARBOUR INSURANCE', 13400);
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };

    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({ person: String(adult.id) }) }));
    expect(screen.getByRole('link', { name: 'All insights' }).getAttribute('href')).toBe(`/insights?person=${adult.id}`);
  });
});

/** Spec 2026-10-06 §2.6. Review Focus 2. */
describe('DashboardPage — Coming up lists expected recurring charges', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
  });

  it('lists a marked merchant’s next charge, tagged Expected, and keeps it out of every total', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Everyday Chequing', type: 'chequing', ownerUserId: adult.id });
    const today = todayIso();
    // Thirty days apart, the newer thirty days ago: next expected is today, inside this month whatever the day.
    for (const daysAgo of [60, 30]) {
      createManualTransaction({
        accountId,
        date: addDaysIso(today, -daysAgo),
        description: 'CEDAR PHONE CO',
        amountCents: -6200,
        categoryId: null,
        attributedUserId: adult.id,
        userId: adult.id,
        actorRole: 'admin',
      });
    }
    setRecurringMarks({ merchants: ['CEDAR PHONE CO'], mark: 'recurring', userId: adult.id, actorRole: 'admin' });
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };

    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    const card = screen.getByRole('heading', { name: 'Coming up' }).closest('section') as HTMLElement;
    const inCard = within(card);
    expect(inCard.getByText('CEDAR PHONE CO')).toBeTruthy();
    expect(inCard.getByText('Expected')).toBeTruthy();
    expect(inCard.getByText('about $62.00')).toBeTruthy();
    expect(inCard.getByText(COMING_UP_EXPECTED_NOTE)).toBeTruthy();
    // No bill: no header total, and safeToSpend's billsDueCents stays at nothing.
    expect(card.querySelector('[aria-label^="Total due"]')).toBeNull();
    expect(card.textContent).toMatch(/nothing more due before/);
  });

  it('still lists a marked merchant whose covering item has no billing amount', async () => {
    t = createTestDb();
    const adult = await createUser({ name: 'Adult', username: 'adult', password: 'correct horse battery', role: 'admin' });
    const accountId = createAccount({ name: 'Everyday Chequing', type: 'chequing', ownerUserId: adult.id });
    const today = todayIso();
    for (const daysAgo of [60, 30]) {
      createManualTransaction({
        accountId,
        date: addDaysIso(today, -daysAgo),
        description: 'MAPLE STREAMING',
        amountCents: -1349,
        categoryId: null,
        attributedUserId: adult.id,
        userId: adult.id,
        actorRole: 'admin',
      });
    }
    setRecurringMarks({ merchants: ['MAPLE STREAMING'], mark: 'recurring', userId: adult.id, actorRole: 'admin' });
    const type = createItemType('Subscription type', 'subscription');
    createWarrantyItem({
      name: 'Maple Streaming',
      vendor: null,
      model: null,
      serial: null,
      purchaseDate: '2026-01-01',
      warrantyMonths: null,
      isLifetime: true,
      priceCents: null,
      ownerUserId: adult.id,
      transactionId: null,
      typeId: type.id,
      notes: null,
    });
    currentUser.value = { id: adult.id, name: 'Adult', username: 'adult', role: 'admin', visibility: 'household' };

    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    const card = screen.getByRole('heading', { name: 'Coming up' }).closest('section') as HTMLElement;
    const inCard = within(card);
    expect(inCard.getByText('MAPLE STREAMING')).toBeTruthy();
    expect(inCard.getByText('Expected')).toBeTruthy();
  });
});

/**
 * v1.60.0 (trust the numbers), Lane B. The headline figures: uncategorized money in (item 2), a
 * like-for-like "vs" window (item 4), no link that bounces the viewer (item 8), and each cashflow
 * read done once (item 13c) with every figure unchanged. Date is pinned to 2026-03-18 for the
 * whole file; the March 31 case moves it and puts it back.
 */
describe('DashboardPage — v1.60.0: the money figures', () => {
  let t: TestDb | null = null;
  const PINNED = new Date('2026-03-18T16:00:00.000Z');
  afterEach(() => {
    t?.cleanup();
    t = null;
    vi.setSystemTime(PINNED);
  });

  async function household() {
    t = createTestDb();
    const alex = await createUser({ name: 'Alex', username: 'alex', password: 'correct horse battery', role: 'admin' });
    const sam = await createUser({ name: 'Sam', username: 'sam', password: 'correct horse battery', role: 'member' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: alex.id });
    const salary = createCategory({ name: 'Salary', parentId: null, isIncome: true });
    const groceries = createCategory({ name: 'Groceries', parentId: null });
    const gas = createCategory({ name: 'Gas', parentId: null });
    const add = (date: string, amountCents: number, categoryId: number | null, person: number = alex.id, description = 'MAPLE GROCER') =>
      createManualTransaction({ accountId, date, description, amountCents, categoryId, attributedUserId: person, userId: alex.id, actorRole: 'admin' });
    return { alex, sam, accountId, salary, groceries, gas, add };
  }

  const signIn = (user: { id: number; name: string; username: string }, role: 'admin' | 'member', visibility: 'household' | 'self') => {
    currentUser.value = { id: user.id, name: user.name, username: user.username, role, visibility };
  };
  const dash = async (params: Record<string, string> = {}) =>
    render(await (await import('@/app/(app)/dashboard/page')).default({ searchParams: Promise.resolve(params) }));
  const tile = (label: string) => screen.getByText(label).closest('div') as HTMLElement;

  describe('item 2: uncategorized money in never lowers Spent', () => {
    it('names it under Money in, and Money in, Spent and Net still add up', async () => {
      const { alex, salary, groceries, add } = await household();
      add('2026-03-01', 100_000, salary, alex.id, 'PAYROLL');
      add('2026-03-04', -8_000, null);
      add('2026-03-06', 2_500, null);
      add('2026-03-08', -4_000, groceries);
      add('2026-03-09', 1_000, groceries);
      signIn(alex, 'admin', 'household');
      await dash();

      // 80.00 uncategorized out + 40.00 groceries - 10.00 refund. The 25.00 credit no longer nets.
      expect(tile('Spent this month').textContent).toContain('$110.00');
      expect(screen.getByText('$80.00 not categorized yet').closest('a')?.getAttribute('href')).toBe('/transactions?review=1');
      const moneyIn = tile('Money in');
      expect(moneyIn.textContent).toContain('$1,000.00');
      expect(within(moneyIn).getByText('plus $25.00 not categorized yet')).toBeTruthy();
      // 1,000.00 + 25.00 - 110.00, the same Net v1.59.1 showed.
      expect(tile('Net this month').textContent).toContain('+$915.00');
    });

    it('adds no line when no uncategorized money came in', async () => {
      const { alex, salary, groceries, add } = await household();
      add('2026-03-01', 100_000, salary, alex.id, 'PAYROLL');
      add('2026-03-08', -4_000, groceries);
      signIn(alex, 'admin', 'household');
      await dash();
      expect(tile('Money in').textContent).not.toMatch(/not categorized yet/);
    });
  });

  describe('item 4: "vs" compares like with like', () => {
    it('on March 18 compares March 1-18 with Feb 1-18, and says so', async () => {
      const { alex, salary, groceries, add } = await household();
      add('2026-02-10', -10_000, groceries);
      add('2026-02-12', 50_000, salary, alex.id, 'PAYROLL');
      // After Feb 18: outside the window, so a whole February cannot swamp eighteen days of March.
      add('2026-02-25', -90_000, groceries);
      add('2026-02-26', 200_000, salary, alex.id, 'PAYROLL');
      add('2026-03-05', -11_000, groceries);
      add('2026-03-12', 55_000, salary, alex.id, 'PAYROLL');
      signIn(alex, 'admin', 'household');
      await dash();

      for (const label of ['Spent this month', 'Money in', 'Net this month']) {
        expect(tile(label).textContent).toContain('+10.0% vs Feb 1-18');
        expect(tile(label).textContent).not.toContain('vs last month');
      }
    });

    it('on March 31 the window is the whole of February, Feb 1-28', async () => {
      vi.setSystemTime(new Date('2026-03-31T16:00:00.000Z'));
      const { alex, groceries, add } = await household();
      add('2026-02-10', -10_000, groceries);
      add('2026-02-27', -10_000, groceries);
      add('2026-03-30', -22_000, groceries);
      signIn(alex, 'admin', 'household');
      await dash();
      expect(tile('Spent this month').textContent).toContain('+10.0% vs Feb 1-28');
    });

    /** v1.60.0 item 3: the tiles stop at today, as the "vs" window does. */
    it('a row dated after today is in no tile and no "not categorized yet" line until its day', async () => {
      const { alex, salary, groceries, add } = await household();
      add('2026-02-10', -10_000, groceries);
      add('2026-03-05', -11_000, groceries);
      add('2026-03-12', 50_000, salary, alex.id, 'PAYROLL');
      // After March 18: dated ahead, so not spent, and not in, yet.
      add('2026-03-25', -90_000, groceries);
      add('2026-03-26', -7_000, null);
      add('2026-03-27', 3_000, null, alex.id, 'E-TRANSFER');
      add('2026-03-28', 40_000, salary, alex.id, 'PAYROLL');
      signIn(alex, 'admin', 'household');
      await dash();

      expect(tile('Spent this month').textContent).toContain('$110.00');
      expect(tile('Spent this month').textContent).toContain('+10.0% vs Feb 1-18');
      expect(tile('Money in').textContent).toContain('$500.00');
      expect(tile('Net this month').textContent).toContain('+$390.00');
      expect(screen.queryByText(/not categorized yet/)).toBeNull();
    });

    it('a viewed past month is complete, so it keeps the whole month before and "last month"', async () => {
      const { alex, groceries, add } = await household();
      add('2026-01-25', -10_000, groceries);
      add('2026-02-25', -11_000, groceries);
      signIn(alex, 'admin', 'household');
      await dash({ month: '2026-02' });
      expect(tile('Spent this month').textContent).toContain('+10.0% vs last month');
    });
  });

  describe('item 13c: each cashflow read once, every figure unchanged', () => {
    /** Transfers, a split, refunds, uncategorized rows both ways and two people, Dec-Mar. */
    async function mixed() {
      const ctx = await household();
      const { alex, sam, salary, groceries, gas, add } = ctx;
      for (const month of ['2025-12', '2026-01', '2026-02', '2026-03']) {
        add(`${month}-01`, 400_000, salary, alex.id, 'PAYROLL');
        add(`${month}-04`, -95_000, groceries, sam.id);
        add(`${month}-06`, 4_000, groceries, sam.id);
        add(`${month}-09`, -21_000, null, alex.id, 'FUEL STOP 12');
        add(`${month}-11`, 6_500, null, sam.id, 'E-TRANSFER');
        const transfer = add(`${month}-13`, -150_000, null, alex.id, 'TO SAVINGS');
        t!.db.run(sql`update transactions set is_transfer = 1 where id = ${transfer}`);
        const split = add(`${month}-15`, -30_000, groceries, alex.id);
        setTransactionSplits({
          txnId: split,
          parts: [
            { categoryId: groceries, amountCents: -18_000 },
            { categoryId: gas, amountCents: -12_000 },
          ],
          userId: alex.id,
        });
      }
      recordBalanceSnapshot({ accountId: ctx.accountId, date: '2026-03-18', balanceCents: 900_000, source: 'manual' });
      saveSavingsTarget({ month: '2026-03', mode: 'amount', value: 200_000 });
      return ctx;
    }

    /** Cashflow queries prepared during `run` -- the grouped month-by-income read, old shape or new. */
    async function cashflowReads(run: () => Promise<unknown>): Promise<number> {
      const sqlite = t!.sqlite;
      const original = sqlite.prepare.bind(sqlite);
      let count = 0;
      const spy = vi.spyOn(sqlite, 'prepare').mockImplementation(((text: string) => {
        if (/group by substr\("transactions"\."date", 1, 7\), (?:case\s+when )?"categories"\."is_income"/.test(text)) count += 1;
        return original(text);
      }) as TestDb['sqlite']['prepare']);
      try {
        await run();
      } finally {
        spy.mockRestore();
      }
      return count;
    }

    it('on the Household pill reads the trend, the month to date and the comparison window only (v1.59.1 read five)', async () => {
      const { alex } = await mixed();
      signIn(alex, 'admin', 'household');
      // Trend, month, last month, savingsProgress and cashRunway each read their own before. Item 3
      // reads the current month to today on its own, so its tiles stop where the "vs" window does.
      expect(await cashflowReads(() => dash())).toBe(3);
    });

    it('shows the figures savingsProgress, cashRunway and a one-month cashflowTrend give on their own', async () => {
      const { alex } = await mixed();
      const viewer = { id: alex.id, role: 'admin' as const, visibility: 'household' as const };
      signIn(alex, 'admin', 'household');
      await dash();

      const month = cashflowTrend(1, { endMonth: '2026-03' }, viewer)[0];
      expect(tile('Spent this month').textContent).toContain(formatCents(month.spendCents));
      expect(tile('Money in').textContent).toContain(formatCents(month.incomeCents));
      expect(tile('Net this month').textContent).toContain(formatCents(month.netCents, { showSign: true }));
      const progress = savingsProgress('2026-03', viewer);
      expect(tile('Saved this month').textContent).toContain(`${formatCents(progress.netCents)} of ${formatCents(progress.targetCents!)} target`);
      const runway = cashRunway({ today: '2026-03-18' }, viewer);
      expect(runway.avgMonthlySpendCents).toBeGreaterThan(0);
      expect(tile('Cash runway').textContent).toContain(`${formatCents(runway.avgMonthlySpendCents)} average monthly spend`);
      expect(tile('Cash runway').textContent).toContain(`${runway.months!.toFixed(1)} months covered`);
    });

    it("a person pill shows that person's month and still the household's savings and runway", async () => {
      const { alex, sam } = await mixed();
      const viewer = { id: alex.id, role: 'admin' as const, visibility: 'household' as const };
      signIn(alex, 'admin', 'household');
      await dash({ person: String(sam.id) });

      const month = cashflowTrend(1, { endMonth: '2026-03', attributedUserId: sam.id }, viewer)[0];
      expect(tile('Spent this month').textContent).toContain(formatCents(month.spendCents));
      expect(tile('Net this month').textContent).toContain(formatCents(month.netCents, { showSign: true }));
      const progress = savingsProgress('2026-03', viewer);
      expect(tile('Saved this month').textContent).toContain(`${formatCents(progress.netCents)} of ${formatCents(progress.targetCents!)} target`);
      expect(tile('Cash runway').textContent).toContain(`${formatCents(cashRunway({ today: '2026-03-18' }, viewer).avgMonthlySpendCents)} average monthly spend`);
    });

    it('a self viewer sees their own month, whatever the URL asks for, and no household tile', async () => {
      const { alex, sam } = await mixed();
      const samSelf = { id: sam.id, role: 'member' as const, visibility: 'self' as const };
      signIn(sam, 'member', 'self');
      await dash({ person: String(alex.id) });

      const month = cashflowTrend(1, { endMonth: '2026-03' }, samSelf)[0];
      expect(tile('Spent this month').textContent).toContain(formatCents(month.spendCents));
      expect(tile('Money in').textContent).toContain(`plus ${formatCents(month.uncategorizedInCents)} not categorized yet`);
      expect(tile('Net this month').textContent).toContain(formatCents(month.netCents, { showSign: true }));
      expect(screen.queryByText('Saved this month')).toBeNull();
      expect(screen.queryByText('Cash runway')).toBeNull();
    });
  });

  describe('item 8: no link to a page that bounces the viewer', () => {
    const hrefs = (container: HTMLElement) => [...container.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '');

    it('a self viewer is offered Add a transaction, never Import or Settings', async () => {
      const { sam } = await household();
      createAccount({ name: 'Sam cash', type: 'cash', ownerUserId: sam.id });
      signIn(sam, 'member', 'self');
      const { container } = await dash();

      expect(hrefs(container).filter((href) => href.startsWith('/import') || href.startsWith('/settings'))).toEqual([]);
      // The budgets card and the cashflow card, both empty.
      const adds = screen.getAllByRole('link', { name: 'Add a transaction' });
      expect(adds.map((link) => link.getAttribute('href'))).toEqual(['/transactions#quick-add', '/transactions#quick-add']);
      expect(screen.getByText('Nothing spent yet this month. Add a transaction and the categories will fill in here.')).toBeTruthy();
    });

    it('a member who is not an admin is told who records a missing balance, with no Settings link', async () => {
      const { alex, sam, accountId } = await household();
      recordBalanceSnapshot({ accountId, date: '2026-03-18', balanceCents: 500_000, source: 'manual' });
      createAccount({ name: 'Travel Visa', type: 'credit', ownerUserId: alex.id });
      signIn(sam, 'member', 'household');
      const { container } = await dash();

      expect(tile('Net worth').textContent).toContain('an admin can record it in Settings');
      expect(hrefs(container).filter((href) => href.startsWith('/settings'))).toEqual([]);
      // A household member can import, so those stay.
      expect(hrefs(container)).toContain('/import');
    });

    it('an admin keeps every link', async () => {
      const { alex, accountId } = await household();
      recordBalanceSnapshot({ accountId, date: '2026-03-18', balanceCents: 500_000, source: 'manual' });
      createAccount({ name: 'Travel Visa', type: 'credit', ownerUserId: alex.id });
      signIn(alex, 'admin', 'household');
      const { container } = await dash();
      expect(hrefs(container)).toContain('/settings/accounts');
      expect(hrefs(container)).toContain('/import');
      expect(screen.queryByRole('link', { name: 'Add a transaction' })).toBeNull();
    });
  });
});

/**
 * v1.62.0, the month check-in on the Spent tile and the keep line on the Net tile. Today is
 * 2026-03-07 (the clock is moved inside these tests and put back afterwards). The oldest row sits
 * in a partial November, so the check-in reads December to February, and typical income reads the
 * same three complete months.
 *
 * Alex pays rent of $2,000.00 on the 1st of every month and is paid $5,000.00 on the 15th. Sam
 * buys $300.00 of groceries on the 20th of each past month and $100.00 so far in March. Alex also
 * has a $15.00 subscription due on March 20th.
 */
describe('DashboardPage — v1.62.0: where the month is heading, and what it keeps', () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.cleanup();
    t = null;
    vi.setSystemTime(new Date('2026-03-18T16:00:00.000Z'));
  });

  async function setup(opts: { firstRow?: string; marchPay?: number; marchMoneyIn?: number; varyingBill?: boolean } = {}) {
    vi.setSystemTime(new Date('2026-03-07T16:00:00.000Z'));
    t = createTestDb();
    const alex = await createUser({ name: 'Alex', username: 'alex', password: 'correct horse battery', role: 'admin' });
    const sam = await createUser({ name: 'Sam', username: 'sam', password: 'correct horse battery', role: 'member' });
    const accountId = createAccount({ name: 'Chequing', type: 'chequing', ownerUserId: alex.id });
    const rent = createCategory({ name: 'Rent', parentId: null });
    const groceries = createCategory({ name: 'Groceries', parentId: null });
    const pay = createCategory({ name: 'Pay', parentId: null, isIncome: true });
    const add = (date: string, description: string, amountCents: number, categoryId: number | null, person: number) =>
      createManualTransaction({
        accountId,
        date,
        description,
        amountCents,
        categoryId,
        attributedUserId: person,
        userId: alex.id,
        actorRole: 'admin',
      });
    add(opts.firstRow ?? '2025-11-20', 'CORNER CAFE', -1234, groceries, alex.id);
    for (const month of ['2025-12', '2026-01', '2026-02']) {
      if (`${month}-01` > (opts.firstRow ?? '')) add(`${month}-01`, 'CEDAR PROPERTY MGMT', -200000, rent, alex.id);
      if (`${month}-15` > (opts.firstRow ?? '')) add(`${month}-15`, 'PAYROLL', 500000, pay, alex.id);
      if (`${month}-20` > (opts.firstRow ?? '')) add(`${month}-20`, 'MAPLE GROCER', -30000, groceries, sam.id);
    }
    add('2026-03-01', 'CEDAR PROPERTY MGMT', -200000, rent, alex.id);
    add('2026-03-03', 'MAPLE GROCER', -10000, groceries, sam.id);
    if (opts.varyingBill) {
      for (const [date, cents] of [['2025-12-10', -9000], ['2026-01-10', -2200], ['2026-02-10', -4500]] as const) {
        add(date, 'LAKE HYDRO', cents, rent, alex.id);
      }
    }
    if (opts.marchPay !== undefined) add('2026-03-03', 'PAYROLL', opts.marchPay, pay, alex.id);
    if (opts.marchMoneyIn !== undefined) add('2026-03-05', 'E-TRANSFER 4417', opts.marchMoneyIn, null, alex.id);
    const typeId = t.db.get<{ id: number }>(sql`
      insert into warranty_item_types (name, kind, is_subscription, created_at)
      values ('Streaming plan', 'subscription', 1, ${nowIso()}) returning id`).id;
    t.db.run(sql`
      insert into warranty_items (name, purchase_date, is_lifetime, owner_user_id, type_id, billing_cycle, billing_amount_cents, created_at, updated_at)
      values ('Alex streaming', '2026-01-20', 0, ${alex.id}, ${typeId}, 'monthly', 1500, ${nowIso()}, ${nowIso()})`);
    return { alexId: alex.id, samId: sam.id };
  }

  async function renderAs(viewer: { id: number; name: string; role: 'admin' | 'member'; visibility: 'household' | 'self' }, params: Record<string, string> = {}) {
    currentUser.value = { ...viewer, username: viewer.name.toLowerCase() };
    const { default: DashboardPage } = await import('@/app/(app)/dashboard/page');
    return render(await DashboardPage({ searchParams: Promise.resolve(params) }));
  }

  const text = (container: HTMLElement, selector: string) => container.querySelector(selector)?.textContent ?? null;

  it('the household: spent, plus the bill still due, plus the usual rest of the month', async () => {
    const { alexId } = await setup();
    const { container } = await renderAs({ id: alexId, name: 'Alex', role: 'admin', visibility: 'household' });
    // $2,100.00 spent + $15.00 due + $300.00 (the median stretch after the 7th: Sam's groceries).
    // Rent lands on the 1st, so it is counted once, not projected again.
    expect(text(container, '[data-check-in]')).toBe('Heading for $2,415.00 by Mar 31.');
    const spentTile = screen.getByText('Spent this month').closest('div');
    expect(spentTile?.textContent).toContain(
      'Spent so far, plus bills and recurring charges still due, plus your usual spending for the rest of the month.',
    );
  });

  it('the keep line with no income in yet: typical income less where spend is heading, and no "outran" verdict', async () => {
    const { alexId } = await setup();
    const { container } = await renderAs({ id: alexId, name: 'Alex', role: 'admin', visibility: 'household' });
    expect(text(container, '[data-keep-line]')).toBe('On track to keep about $2,585.00. Typical income $5,000.00, $0.00 in so far.');
    const netTile = screen.getByText('Net this month').closest('div');
    // Net is -$2,100.00 on the 7th, before the pay lands; the month is still on track to keep money.
    expect(netTile?.textContent).toContain('-$2,100.00');
    expect(netTile?.textContent).not.toContain('Spending outran income');
    expect(container.querySelector('[data-month-framing]')).toBeNull();
  });

  it('the keep line with more in than typical uses what came in', async () => {
    const { alexId } = await setup({ marchPay: 600000 });
    const { container } = await renderAs({ id: alexId, name: 'Alex', role: 'admin', visibility: 'household' });
    expect(text(container, '[data-keep-line]')).toBe('On track to keep about $3,585.00. Typical income $5,000.00, $6,000.00 in so far.');
    expect(screen.getByText('Net this month').closest('div')?.textContent).not.toContain('Kept, after everything went out');
  });

  it('on the last day the keep line is Net: no more pay is expected, and "Spending outran income" stays', async () => {
    // No March pay yet: it lands next month. $500.00 came in with no category, which Net counts.
    const { alexId } = await setup({ marchMoneyIn: 50000 });
    vi.setSystemTime(new Date('2026-03-31T16:00:00.000Z'));
    const { container } = await renderAs({ id: alexId, name: 'Alex', role: 'admin', visibility: 'household' });
    // Spent $2,100.00, nothing due, no days left: heading for what was spent.
    expect(text(container, '[data-check-in]')).toBe('Heading for $2,100.00 by Mar 31.');
    // $0.00 + $500.00 - $2,100.00 = -$1,600.00, the same as Net -- not typical income's $2,900.00.
    expect(text(container, '[data-keep-line]')).toBe(
      'On track to spend about $1,600.00 more than comes in. Typical income $5,000.00, $0.00 in so far.',
    );
    const netTile = screen.getByText('Net this month').closest('div');
    expect(netTile?.textContent).toContain('-$1,600.00');
    expect(netTile?.textContent).toContain('Spending outran income');
  });

  it("Sam's pill reads Sam's own spend and history, and keeps the outran sentence when the keep line is negative", async () => {
    const { alexId, samId } = await setup();
    const { container } = await renderAs({ id: alexId, name: 'Alex', role: 'admin', visibility: 'household' }, { person: String(samId) });
    // $100.00 spent + nothing due (the subscription is Alex's) + Sam's usual rest of the month.
    // Sam's own rows start on December 20th, so Sam's window is January and February: $300.00 and
    // $300.00 over 21 days scaled to 24 ($342.86), a median of $321.43.
    expect(text(container, '[data-check-in]')).toBe('Heading for $421.43 by Mar 31.');
    expect(text(container, '[data-keep-line]')).toBe(
      'On track to spend about $421.43 more than comes in. Typical income $0.00, $0.00 in so far.',
    );
    expect(screen.getByText('Net this month').closest('div')?.textContent).toContain('Spending outran income');
  });

  it("a self viewer reads only their own bills and history, whatever the URL asks for", async () => {
    const { alexId, samId } = await setup();
    const { container } = await renderAs({ id: samId, name: 'Sam', role: 'member', visibility: 'self' }, { person: String(alexId) });
    expect(text(container, '[data-check-in]')).toBe('Heading for $421.43 by Mar 31.');
    expect(container.textContent).not.toContain('$2,415.00');
  });

  it('hides the keep line when typical income is not known yet, and keeps the check-in', async () => {
    // The first statement starts on January 20th: February is the one complete month, too few
    // for typical income.
    const { alexId } = await setup({ firstRow: '2026-01-20' });
    const { container } = await renderAs({ id: alexId, name: 'Alex', role: 'admin', visibility: 'household' });
    expect(container.querySelector('[data-check-in]')).not.toBeNull();
    expect(container.querySelector('[data-keep-line]')).toBeNull();
  });

  it('shows neither line for a past month', async () => {
    const { alexId } = await setup();
    const { container } = await renderAs({ id: alexId, name: 'Alex', role: 'admin', visibility: 'household' }, { month: '2026-02' });
    expect(container.querySelector('[data-check-in]')).toBeNull();
    expect(container.querySelector('[data-keep-line]')).toBeNull();
    expect(container.querySelector('[data-recurring-count]')).toBeNull();
  });

  it('plan item E4: counts the charges it knows and links the rhythms nobody marked', async () => {
    const { alexId } = await setup({ varyingBill: true });
    const { container } = await renderAs({ id: alexId, name: 'Alex', role: 'admin', visibility: 'household' });
    // Counted: Alex's subscription, and the rent, the same every month. Looks recurring: the hydro
    // bill, whose amount varies. The pay is money in, and March's early groceries broke that rhythm.
    const line = container.querySelector('[data-recurring-count]');
    expect(line?.textContent).toBe('Counting 2 recurring charges · 1 more looks recurring');
    expect(line?.querySelector('a')?.getAttribute('href')).toBe('/insights#sharper');
  });

  it("plan item E4: a person pill's link carries the pill, so Insights lists the merchants it counted", async () => {
    const { alexId } = await setup({ varyingBill: true });
    const { container } = await renderAs({ id: alexId, name: 'Alex', role: 'admin', visibility: 'household' }, { person: String(alexId) });
    const line = container.querySelector('[data-recurring-count]');
    expect(line?.textContent).toBe('Counting 2 recurring charges · 1 more looks recurring');
    expect(line?.querySelector('a')?.getAttribute('href')).toBe(`/insights?person=${alexId}#sharper`);
  });
});
