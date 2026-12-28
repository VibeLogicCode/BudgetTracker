import { sql } from 'drizzle-orm';
import { setRecurringMarks } from '@/lib/categorize/rules';
import { nowIso } from '@/lib/clock';
import { addMonthsClamped } from '@/lib/dates';
import type { Viewer } from '@/lib/auth/viewer';
import { categoryIdByName, createSeededTestDb, insertTestAccount, insertTestUser } from './db';

/** Rows, bills and loans for the Home, Budget and Bills & loans readers. Every name and figure is invented. */
export function moneyFixture() {
  const current = createSeededTestDb();
  const db = current.db;
  const alex = insertTestUser(db, { name: 'Alex', username: 'alex' });
  const sam = insertTestUser(db, { name: 'Sam', username: 'sam', role: 'member' });
  const chequing = insertTestAccount(db, { name: 'Joint Chequing' });
  const cat = (name: string) => categoryIdByName(db, name);

  const row = (over: {
    date: string;
    cents: number;
    merchant?: string;
    category?: string | null;
    person?: number | null;
    account?: number;
    transfer?: boolean;
    origin?: 'csv' | 'manual';
  }) =>
    db.get<{ id: number }>(sql`
      insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, category_id, categorization_source, is_transfer, attributed_user_id, origin, created_by, created_at, updated_at)
      values (${over.account ?? chequing}, ${over.date}, ${over.merchant ?? 'MAPLE GROCER'}, ${over.merchant ?? 'MAPLE GROCER'}, ${over.cents},
              ${over.category ? cat(over.category) : null}, 'manual', ${over.transfer ? 1 : 0}, ${over.person ?? null}, ${over.origin ?? 'csv'}, ${alex}, ${nowIso()}, ${nowIso()})
      returning id`).id;

  /** One charge a month ending on `last`, oldest first; a list of amounts gives one charge each. */
  const monthly = (merchant: string, last: string, cents: number | number[], over: { count?: number; person?: number | null; account?: number; category?: string } = {}) => {
    const amounts = Array.isArray(cents) ? cents : Array.from({ length: over.count ?? 4 }, () => cents);
    return amounts.map((amount, index) =>
      row({ merchant, date: addMonthsClamped(last, index - amounts.length + 1), cents: -amount, person: over.person, account: over.account, category: over.category }),
    );
  };

  const types = new Map<string, number>();
  const typeOf = (kind: 'subscription' | 'contract' | 'bill' | 'loan' | 'warranty') => {
    const known = types.get(kind);
    if (known !== undefined) return known;
    const id = db.get<{ id: number }>(sql`
      insert into warranty_item_types (name, kind, is_subscription, created_at)
      values (${`Test ${kind}`}, ${kind}, ${kind === 'subscription' ? 1 : 0}, ${nowIso()}) returning id`).id;
    types.set(kind, id);
    return id;
  };
  const item = (over: {
    name: string;
    kind?: 'subscription' | 'contract' | 'bill' | 'loan' | 'warranty';
    vendor?: string | null;
    owner?: number;
    since?: string;
    ends?: string | null;
    cycle?: 'monthly' | 'annual' | null;
    cents?: number | null;
    balanceCents?: number | null;
    balanceAt?: string;
    direction?: 'owed' | 'lent';
  }) =>
    db.get<{ id: number }>(sql`
      insert into warranty_items (name, vendor, purchase_date, warranty_months, expiry_date, is_lifetime, owner_user_id, type_id, billing_cycle, billing_amount_cents, current_balance_cents, balance_updated_at, loan_direction, created_at, updated_at)
      values (${over.name}, ${over.vendor ?? null}, ${over.since ?? '2025-01-15'}, ${over.ends ? 12 : null}, ${over.ends ?? null}, 0, ${over.owner ?? alex}, ${typeOf(over.kind ?? 'subscription')},
              ${over.cycle ?? null}, ${over.cents ?? null}, ${over.balanceCents ?? null},
              ${over.balanceCents === undefined || over.balanceCents === null ? null : (over.balanceAt ?? nowIso())}, ${over.direction ?? 'owed'}, ${nowIso()}, ${nowIso()})
      returning id`).id;
  const installment = (itemId: number, dueDate: string, cents: number, over: { paidAt?: string; txnId?: number } = {}) =>
    db.get<{ id: number }>(sql`
      insert into bill_installments (item_id, due_date, amount_cents, paid_at, paid_txn_id, created_at)
      values (${itemId}, ${dueDate}, ${cents}, ${over.paidAt ?? (over.txnId === undefined ? null : nowIso())}, ${over.txnId ?? null}, ${nowIso()}) returning id`).id;
  const rule = (itemId: number, merchantContains: string) =>
    db.run(sql`
      insert into loan_matcher_rules (item_id, merchant_contains, account_id, enabled, created_at, updated_at)
      values (${itemId}, ${merchantContains}, null, 1, ${nowIso()}, ${nowIso()})`);
  const linkLoan = (txnId: number, itemId: number, cents: number) =>
    db.run(sql`
      insert into loan_payments (txn_id, item_id, amount_cents, applied_cents, source, created_at)
      values (${txnId}, ${itemId}, ${cents}, ${cents}, 'manual', ${nowIso()})`);
  const mark = (merchant: string, as: 'recurring' | 'not_recurring') => {
    if (!setRecurringMarks({ merchants: [merchant], mark: as, userId: alex, actorRole: 'admin' }).ok) throw new Error('refused');
  };

  const household: Viewer = { id: alex, role: 'admin', visibility: 'household' };
  const selfOnly = (id: number): Viewer => ({ id, role: 'member', visibility: 'self' });
  return { cleanup: current.cleanup, db, alex, sam, chequing, cat, row, monthly, item, installment, rule, linkLoan, mark, household, selfOnly };
}

export type MoneyFixture = ReturnType<typeof moneyFixture>;
