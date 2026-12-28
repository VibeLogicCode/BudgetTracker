import { describe, it, expect, vi, afterEach } from 'vitest';
import { createSeededTestDb, insertTestUser, type TestDb } from '../helpers/db';
import { SELF_ONLY_ERROR } from '@/lib/auth/viewer';
import { addContribution, createGoal, getGoal, listContributions, listGoals } from '@/lib/goals';

let currentUser: { id: number; name: string; username: string; role: 'admin' | 'member'; visibility: 'household' | 'self' } = {
  id: 1,
  name: 'Alice',
  username: 'alice',
  role: 'member',
  visibility: 'household',
};
let mockHeaders = new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' });

vi.mock('@/lib/auth/session', () => ({
  requireUser: vi.fn(async () => currentUser),
}));

vi.mock('next/headers', () => ({
  headers: async () => mockHeaders,
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

import {
  addContributionAction,
  archiveGoalAction,
  createGoalAction,
  deleteContributionAction,
} from '@/app/(app)/budgets/goal-actions';

const SAME_ORIGIN = new Headers({ origin: 'http://nas.local:3000', host: 'nas.local:3000' });
const CROSS_ORIGIN = new Headers({ origin: 'http://evil.local', host: 'nas.local:3000' });

let current: TestDb | null = null;
afterEach(() => {
  current?.cleanup();
  current = null;
  mockHeaders = SAME_ORIGIN;
});

function formData(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

function setup() {
  current = createSeededTestDb();
  const alice = insertTestUser(current.db, { name: 'Alice', username: 'alice', role: 'member' });
  const bob = insertTestUser(current.db, { name: 'Bob', username: 'bob', role: 'member' });
  const admin = insertTestUser(current.db, { name: 'Admin', username: 'admin', role: 'admin' });
  currentUser = { id: alice, name: 'Alice', username: 'alice', role: 'member', visibility: 'household' };
  mockHeaders = SAME_ORIGIN;
  return { alice, bob, admin };
}

describe('createGoalAction', () => {
  it('rejects a cross-origin submission before touching the database', async () => {
    setup();
    mockHeaders = CROSS_ORIGIN;
    const result = await createGoalAction(
      {},
      formData({ name: 'Trip', target: '500.00', targetDate: '', owner: 'shared' }),
    );
    expect(result.error).toMatch(/cross-origin/i);
  });

  it("rejects a member creating a goal owned by another member", async () => {
    const { bob } = setup();
    const result = await createGoalAction(
      {},
      formData({ name: 'Trip', target: '500.00', targetDate: '', owner: String(bob) }),
    );
    expect(result.error).toMatch(/yourself or shared/i);
  });

  it("lets an admin create a goal owned by another member", async () => {
    const { admin, bob } = setup();
    currentUser = { id: admin, name: 'Admin', username: 'admin', role: 'admin', visibility: 'household' };
    const result = await createGoalAction({}, formData({ name: 'Trip', target: '500.00', targetDate: '', owner: String(bob) }));
    expect(result.message).toBe('Goal added.');
    expect(listGoals({}, currentUser)).toMatchObject([{ name: 'Trip', ownerUserId: bob, targetCents: 50000 }]);
  });

  it('happy path: a member creates their own goal and a shared goal', async () => {
    const { alice } = setup();
    await createGoalAction({}, formData({ name: 'New bike', target: '1500.00', targetDate: '2026-12-01', owner: String(alice) }));
    await createGoalAction({}, formData({ name: 'Emergency fund', target: '10000.00', targetDate: '', owner: 'shared' }));
    const made = listGoals({}, currentUser).map(({ name, ownerUserId, targetDate }) => ({ name, ownerUserId, targetDate }));
    expect(made).toHaveLength(2);
    expect(made).toEqual(
      expect.arrayContaining([
        { name: 'New bike', ownerUserId: alice, targetDate: '2026-12-01' },
        { name: 'Emergency fund', ownerUserId: null, targetDate: null },
      ]),
    );
  });
});

describe('createGoalAction: a blank name shows a plain message (v1.60.1)', () => {
  it('reads "Name is required", not a block of JSON', async () => {
    setup();
    const result = await createGoalAction({}, formData({ name: '   ', target: '500.00', targetDate: '', owner: 'shared' }));
    expect(result.error).toBe('Name is required');
  });
});

describe('addContributionAction', () => {
  it('rejects a cross-origin submission before touching the database', async () => {
    const { alice } = setup();
    const goalId = createGoal({ name: 'Trip', ownerUserId: alice, targetCents: 100000, targetDate: null });
    mockHeaders = CROSS_ORIGIN;
    const result = await addContributionAction(
      {},
      formData({ goalId: String(goalId), amount: '50.00', date: '2026-08-05', note: '' }),
    );
    expect(result.error).toMatch(/cross-origin/i);
    expect(getGoal(goalId, currentUser)!.savedCents).toBe(0);
  });

  it("rejects a member logging a contribution to another member's personal goal", async () => {
    const { bob } = setup();
    const goalId = createGoal({ name: 'Trip', ownerUserId: bob, targetCents: 100000, targetDate: null });
    const result = await addContributionAction(
      {},
      formData({ goalId: String(goalId), amount: '50.00', date: '2026-08-05', note: '' }),
    );
    expect(result.error).toMatch(/your own/i);
    expect(getGoal(goalId, currentUser)!.savedCents).toBe(0);
  });

  it("lets an admin log a contribution to another member's personal goal", async () => {
    const { admin, bob } = setup();
    const goalId = createGoal({ name: 'Trip', ownerUserId: bob, targetCents: 100000, targetDate: null });
    currentUser = { id: admin, name: 'Admin', username: 'admin', role: 'admin', visibility: 'household' };
    const result = await addContributionAction(
      {},
      formData({ goalId: String(goalId), amount: '50.00', date: '2026-08-05', note: '' }),
    );
    expect(result.message).toBeTruthy();
    expect(getGoal(goalId, currentUser)!.savedCents).toBe(5000);
  });

  it('happy path: a member logs a contribution to their own goal and a shared goal', async () => {
    const { alice } = setup();
    const own = createGoal({ name: 'New bike', ownerUserId: alice, targetCents: 100000, targetDate: null });
    const ownResult = await addContributionAction(
      {},
      formData({ goalId: String(own), amount: '25.00', date: '2026-08-05', note: '' }),
    );
    expect(ownResult.message).toBeTruthy();
    expect(getGoal(own, currentUser)!.savedCents).toBe(2500);
    // What its Undo needs.
    expect(ownResult.contributionId).toBe(listContributions(own, currentUser)[0]?.id);

    const shared = createGoal({ name: 'Emergency fund', ownerUserId: null, targetCents: 100000, targetDate: null });
    const sharedResult = await addContributionAction(
      {},
      formData({ goalId: String(shared), amount: '10.00', date: '2026-08-05', note: '' }),
    );
    expect(sharedResult.message).toBeTruthy();
    expect(getGoal(shared, currentUser)!.savedCents).toBe(1000);
  });
});

describe('a self-only member changes no goal', () => {
  it('refuses all four, their own goal included', async () => {
    const { alice } = setup();
    const goalId = createGoal({ name: 'Trip', ownerUserId: alice, targetCents: 100000, targetDate: null });
    const contributionId = addContribution({ goalId, userId: alice, amountCents: 3000, date: '2026-08-05' });
    currentUser = { ...currentUser, visibility: 'self' };
    const form = formData({
      goalId: String(goalId),
      contributionId: String(contributionId),
      archived: '1',
      name: 'Skates',
      owner: String(alice),
      target: '90',
      amount: '5',
      date: '2026-08-05',
    });
    for (const action of [createGoalAction, addContributionAction, archiveGoalAction, deleteContributionAction]) {
      expect(await action({}, form)).toEqual({ error: SELF_ONLY_ERROR });
    }
    expect(listGoals({}, currentUser)).toHaveLength(1);
    expect(getGoal(goalId, currentUser)!.savedCents).toBe(3000);
  });
});

describe('archiveGoalAction', () => {
  it('rejects a cross-origin submission before touching the database', async () => {
    const { alice } = setup();
    const goalId = createGoal({ name: 'Trip', ownerUserId: alice, targetCents: 100000, targetDate: null });
    mockHeaders = CROSS_ORIGIN;
    const result = await archiveGoalAction({}, formData({ goalId: String(goalId), archived: '1' }));
    expect(result.error).toMatch(/cross-origin/i);
  });

  it("rejects a member archiving another member's personal goal", async () => {
    const { bob } = setup();
    const goalId = createGoal({ name: 'Trip', ownerUserId: bob, targetCents: 100000, targetDate: null });
    const result = await archiveGoalAction({}, formData({ goalId: String(goalId), archived: '1' }));
    expect(result.error).toMatch(/your own/i);
  });

  it("lets an admin archive another member's personal goal", async () => {
    const { admin, bob } = setup();
    const goalId = createGoal({ name: 'Trip', ownerUserId: bob, targetCents: 100000, targetDate: null });
    currentUser = { id: admin, name: 'Admin', username: 'admin', role: 'admin', visibility: 'household' };
    const result = await archiveGoalAction({}, formData({ goalId: String(goalId), archived: '1' }));
    expect(result.message).toMatch(/archived/i);
  });

  it('happy path: a member archives their own goal and a shared goal', async () => {
    const { alice } = setup();
    const own = createGoal({ name: 'New bike', ownerUserId: alice, targetCents: 100000, targetDate: null });
    const ownResult = await archiveGoalAction({}, formData({ goalId: String(own), archived: '1' }));
    expect(ownResult.message).toMatch(/archived/i);

    const shared = createGoal({ name: 'Emergency fund', ownerUserId: null, targetCents: 100000, targetDate: null });
    const sharedResult = await archiveGoalAction({}, formData({ goalId: String(shared), archived: '1' }));
    expect(sharedResult.message).toMatch(/archived/i);
  });
});

describe('deleteContributionAction', () => {
  it('rejects a cross-origin submission before touching the database', async () => {
    const { alice } = setup();
    const goalId = createGoal({ name: 'Trip', ownerUserId: alice, targetCents: 100000, targetDate: null });
    const contributionId = addContribution({ goalId, userId: alice, amountCents: 3000, date: '2026-08-05' });
    mockHeaders = CROSS_ORIGIN;
    const result = await deleteContributionAction(
      {},
      formData({ goalId: String(goalId), contributionId: String(contributionId) }),
    );
    expect(result.error).toMatch(/cross-origin/i);
    expect(listContributions(goalId, currentUser)).toHaveLength(1);
  });

  it("rejects a member removing a contribution from another member's personal goal", async () => {
    const { alice, bob } = setup();
    const goalId = createGoal({ name: 'Trip', ownerUserId: bob, targetCents: 100000, targetDate: null });
    const contributionId = addContribution({ goalId, userId: alice, amountCents: 3000, date: '2026-08-05' });
    const result = await deleteContributionAction(
      {},
      formData({ goalId: String(goalId), contributionId: String(contributionId) }),
    );
    expect(result.error).toMatch(/your own/i);
    expect(listContributions(goalId, currentUser)).toHaveLength(1);
  });

  it("rejects a contributionId/goalId pairing that doesn't actually match", async () => {
    const { alice } = setup();
    const ownGoal = createGoal({ name: 'New bike', ownerUserId: alice, targetCents: 100000, targetDate: null });
    const otherGoal = createGoal({ name: 'Emergency fund', ownerUserId: null, targetCents: 100000, targetDate: null });
    const contributionId = addContribution({ goalId: otherGoal, userId: alice, amountCents: 3000, date: '2026-08-05' });
    // Owns ownGoal, but the contributionId actually belongs to otherGoal.
    const result = await deleteContributionAction(
      {},
      formData({ goalId: String(ownGoal), contributionId: String(contributionId) }),
    );
    expect(result.error).toMatch(/not found/i);
    expect(listContributions(otherGoal, currentUser)).toHaveLength(1);
  });

  it("lets an admin remove a contribution from another member's personal goal", async () => {
    const { admin, bob } = setup();
    const goalId = createGoal({ name: 'Trip', ownerUserId: bob, targetCents: 100000, targetDate: null });
    const contributionId = addContribution({ goalId, userId: bob, amountCents: 3000, date: '2026-08-05' });
    currentUser = { id: admin, name: 'Admin', username: 'admin', role: 'admin', visibility: 'household' };
    const result = await deleteContributionAction(
      {},
      formData({ goalId: String(goalId), contributionId: String(contributionId) }),
    );
    expect(result.message).toMatch(/deleted/i);
    expect(listContributions(goalId, currentUser)).toHaveLength(0);
  });

  it('happy path: a member removes a contribution from their own goal', async () => {
    const { alice } = setup();
    const goalId = createGoal({ name: 'New bike', ownerUserId: alice, targetCents: 100000, targetDate: null });
    const contributionId = addContribution({ goalId, userId: alice, amountCents: 3000, date: '2026-08-05' });
    const result = await deleteContributionAction(
      {},
      formData({ goalId: String(goalId), contributionId: String(contributionId) }),
    );
    expect(result.message).toMatch(/deleted/i);
    expect(listContributions(goalId, currentUser)).toHaveLength(0);
  });
});
