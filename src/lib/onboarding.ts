import { getDb } from '@/db/client';
import { accounts, budgets, imports, transactions } from '@/db/schema';
import { backupHealth } from '@/lib/backup';
import { PLACES } from '@/lib/places';

/** One thing a new household has not done yet, as Home's To do says it. */
export interface OnboardingStep {
  key: 'account' | 'import' | 'budget' | 'backup';
  text: string;
  sub: string;
  action: { label: string; href: string };
}

const ACCOUNT: OnboardingStep = {
  key: 'account',
  text: 'Add your first account',
  sub: 'Every statement goes into one',
  action: { label: 'Add account', href: PLACES.accounts.href },
};
const IMPORT: OnboardingStep = {
  key: 'import',
  text: 'Add your first statement',
  sub: 'Download it from your bank and drop it in',
  action: { label: 'Import', href: PLACES.import.href },
};
const BUDGET: OnboardingStep = {
  key: 'budget',
  text: 'Set a budget',
  sub: 'Your own spending suggests the amounts',
  action: { label: 'Set budget', href: PLACES.budget.href },
};
const BACKUP: OnboardingStep = {
  key: 'backup',
  text: 'Turn on backups',
  sub: 'There is no copy of your data yet',
  action: { label: 'Open', href: PLACES.backups.href },
};

/**
 * What is left of setting up. An account comes first and a statement second, because each needs the
 * one before; the budget and the backup can then be done in either order.
 *
 * Read from the data, never written down, and every signal stays true once it is: a full Review or
 * a budget taken away again must not bring this back a year later. (Taking a budget away leaves its
 * row behind with no amount.)
 */
export function onboardingSteps({ admin, now }: { admin: boolean; now: Date }): OnboardingStep[] {
  const db = getDb();
  if (db.select({ id: accounts.id }).from(accounts).limit(1).get() === undefined) return admin ? [ACCOUNT] : [];
  // Purchases typed in by hand are a way to use the app, not a step left undone.
  const started = db.select({ id: imports.id }).from(imports).limit(1).get() ?? db.select({ id: transactions.id }).from(transactions).limit(1).get();
  if (started === undefined) return [IMPORT];
  return [
    ...(db.select({ id: budgets.id }).from(budgets).limit(1).get() === undefined ? [BUDGET] : []),
    // Backups are an admin's page.
    ...(admin && backupHealth(now).state === 'none' ? [BACKUP] : []),
  ];
}
