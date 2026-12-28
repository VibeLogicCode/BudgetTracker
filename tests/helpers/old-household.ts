import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { openDatabase } from '@/db/client';
import { seedDatabase } from '@/db/seed';
import pack from '../../packs/canadian-merchants.json';

/**
 * A database written by the version before the redesign: three years of an invented household, at
 * migration 0034. Every name, figure and date is made up, and the same on every run.
 */

const DRIZZLE = path.join(process.cwd(), 'drizzle');
const LAST_OLD_MIGRATION = 34;

/** The migrations folder as the old version shipped it. */
function oldMigrations(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-tracker-old-migrations-'));
  const journal = JSON.parse(fs.readFileSync(path.join(DRIZZLE, 'meta/_journal.json'), 'utf8')) as { entries: { idx: number; tag: string }[] };
  const entries = journal.entries.filter((entry) => entry.idx <= LAST_OLD_MIGRATION);
  for (const { tag } of entries) fs.copyFileSync(path.join(DRIZZLE, `${tag}.sql`), path.join(dir, `${tag}.sql`));
  fs.mkdirSync(path.join(dir, 'meta'));
  fs.writeFileSync(path.join(dir, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
  return dir;
}

const FIRST = ['MAPLE', 'CEDAR', 'BIRCH', 'WILLOW', 'JUNIPER', 'HARBOUR', 'PRAIRIE', 'GRANITE', 'LAKESIDE', 'NORTHWIND', 'COPPER', 'SILVER', 'MEADOW', 'TIMBER', 'FALCON', 'OTTER', 'HERON', 'THISTLE', 'CLIFFTOP', 'RIVERBEND', 'ORCHARD'];
const SECOND = ['GROCER', 'BISTRO', 'OUTFITTERS', 'BOOKSHOP', 'GARAGE', 'PHARMACY', 'BAKERY', 'CINEMA', 'DENTAL', 'FITNESS', 'TOYS', 'FLORIST', 'KENNELS', 'OPTICAL'];
const HOME = ['Groceries', 'Restaurants', 'General', 'Entertainment', 'Maintenance', 'Pharmacy', 'Coffee', 'Entertainment', 'Dental', 'Fitness', 'Kids', 'Gifts', 'Pets', 'Pharmacy'];

export interface OldHousehold {
  /** The folder the app calls DATA_DIR, with budget.db in it. */
  dataDir: string;
  /** Stores a person filed under two or more categories, that nobody set to ask: key and where each filed. */
  switched: { key: string; from: string }[];
  /** The texts of those stores' own category rules, which give way to the ones that ask. */
  replacedRules: string[];
  /** Rules that absorbed duplicates in migration 0016: one that gives way here, one that stays. */
  merged: { replaced: string; kept: string };
  /** Month closures that were there already, and how many ended months nobody had closed. */
  closed: string[];
  openMonths: number;
  cleanup(): void;
}

/** History runs for 36 whole months and two weeks of the month `now` is in. */
export function buildOldHousehold(now: Date): OldHousehold {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-tracker-old-household-'));
  const migrations = oldMigrations();
  const before = process.env.BUDGET_MIGRATIONS_DIR;
  process.env.BUDGET_MIGRATIONS_DIR = migrations;
  const { db, sqlite } = openDatabase(path.join(dataDir, 'budget.db'));
  if (before === undefined) delete process.env.BUDGET_MIGRATIONS_DIR;
  else process.env.BUDGET_MIGRATIONS_DIR = before;
  fs.rmSync(migrations, { recursive: true, force: true });
  seedDatabase(db);
  const facts = sqlite.transaction(() => fill(sqlite, now))();
  sqlite.close();
  return { dataDir, ...facts, cleanup: () => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }) };
}

function fill(sqlite: BetterSqlite3.Database, now: Date): Omit<OldHousehold, 'dataDir' | 'cleanup'> {
  let seed = 20260315;
  const roll = (below: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * below);
  };
  const statements = new Map<string, BetterSqlite3.Statement>();
  const insert = (table: string, row: Record<string, unknown>): number => {
    const columns = Object.keys(row);
    const text = `insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`;
    const statement = statements.get(text) ?? sqlite.prepare(text);
    statements.set(text, statement);
    return Number(statement.run(...Object.values(row)).lastInsertRowid);
  };
  const months = Array.from({ length: 37 }, (_, back) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 36 + back, 1)).toISOString().slice(0, 7));
  const START = `${months[0]}-01T10:00:00.000Z`;

  const [alex, sam, riley] = (['alex', 'sam', 'riley'] as const).map((username, n) =>
    insert('users', { name: ['Alex', 'Sam', 'Riley'][n], username, password_hash: 'x', role: n === 0 ? 'admin' : 'member', visibility: n === 2 ? 'self' : 'household', created_at: START }),
  ) as [number, number, number];
  const [chequing, card, savings] = (['Chequing', 'Credit Card', 'Savings'] as const).map((name, n) =>
    insert('accounts', { name, institution: 'Maple Bank', type: ['chequing', 'credit', 'savings'][n], owner_user_id: null, created_at: START }),
  ) as [number, number, number];

  const categories = new Map((sqlite.prepare('select id, name from categories order by parent_id is null, id').all() as { id: number; name: string }[]).map((row) => [row.name, row.id]));
  for (const name of ['Pets', 'Old Hobby']) categories.set(name, insert('categories', { name, is_archived: name === 'Old Hobby' ? 1 : 0, sort_order: 900 }));
  const category = (name: string): number => {
    const id = categories.get(name);
    if (id === undefined) throw new Error(`No category ${name}`);
    return id;
  };

  // --- rules: the preset pack, an imported file, and everything people wrote themselves
  const rule = (pattern: string, matchType: string, kind: string, over: Record<string, unknown> = {}): number =>
    insert('merchant_rules', { pattern, match_type: matchType, rule_kind: kind, created_by: alex, hit_count: roll(40), created_at: START, ...over });
  const stamp = { created_by: null, pack_source: 'canadian-merchants', pack_version: pack.pack_version, installed_at: START };
  for (const one of pack.rules) {
    const categoryId = one.category === null ? null : (categories.get(one.category) ?? category('General'));
    const origin = `${one.pattern}|${one.match_type}|${one.rule_kind}`;
    // One of them somebody has edited since: the stamp is gone and the origin stays.
    const own = one.pattern === 'PETRO-CANADA' ? { created_by: null, last_modified_by: alex } : stamp;
    rule(one.pattern, one.match_type, one.rule_kind, { category_id: categoryId, rename_to: one.rename_to, pack_origin_key: origin, ...own });
  }
  for (const n of [1, 2, 3, 4, 5]) rule(`IMPORTED SHOP ${n}`, 'contains', 'category', { category_id: category('General'), created_by: null });

  const names = FIRST.flatMap((first) => SECOND.map((second, kind) => ({ text: `${first} ${second}`, home: HOME[kind] as string }))).slice(0, 290);
  names.forEach(({ text, home }, n) => {
    if (n % 3 === 0) rule(text, 'exact', 'category', { category_id: category(home), created_by: n % 2 === 0 ? alex : sam, last_modified_by: n % 2 === 0 ? null : sam });
    if (n % 40 === 1) rule(text, 'exact', 'attribution', { attributed_user_id: n % 80 === 1 ? sam : null });
    if (n % 50 === 2) rule(text, 'exact', 'recurring');
    if (n % 60 === 3) rule(text, 'exact', 'not_recurring');
  });
  rule('BISTRO', 'word', 'category', { category_id: category('Restaurants') });
  rule('KENNELS', 'contains', 'category', { category_id: category('Pets') });
  rule('TOYS', 'contains', 'category', { category_id: category('Old Hobby') });
  rule('FLORIST', 'contains', 'category', { category_id: category('Gifts'), disabled_at: START });
  rule('MAPLE MUTUAL', 'exact', 'category', { category_id: category('Home Insurance') });
  rule('MAPLE MUTUAL', 'exact', 'category', { category_id: category('Car Insurance'), amount_min_cents: 12_000, amount_max_cents: 15_000 });
  rule('CARD PAYMENT RECEIVED', 'contains', 'transfer');
  rule('TO SAVINGS', 'exact', 'transfer');
  rule('CEDAR GARAGE', 'exact', 'not_transfer');
  rule('CORNER STALL', 'contains', 'always_ask');
  rule('OTTER TOYS', 'exact', 'always_ask', { category_id: null });
  rule('COSTCO WHOLESALE', 'exact', 'category', { category_id: category('Groceries') });
  rule('AMZN', 'contains', 'category', { category_id: category('General') });
  rule('RIVER KIOSK WEB', 'exact', 'rename', { rename_to: 'River Kiosk' });

  // --- what the bank sent, and how the old version filed it
  const importIds = months.map((month) => insert('imports', { account_id: card, filename: `card-${month}.csv`, imported_by: alex, rows_added: 200, created_at: `${month}-28T12:00:00.000Z` }));
  let n = 0;
  const add = (text: string, over: Record<string, unknown> = {}): number => {
    const at = roll(months.length);
    const month = months[at] as string;
    const day = 1 + roll(at === months.length - 1 ? 14 : 28);
    n += 1;
    const id = insert('transactions', {
      account_id: n % 4 === 0 ? chequing : card,
      import_id: importIds[at],
      attributed_user_id: [null, alex, sam, riley][n % 4],
      date: `${month}-${String(day).padStart(2, '0')}`,
      raw_description: `${text} ${1000 + (n % 97)}`,
      normalized_merchant: text,
      amount_cents: -(300 + roll(18_000)),
      category_id: null,
      categorization_source: 'none',
      is_transfer: 0,
      notes: n % 90 === 0 ? 'keep the receipt' : null,
      dedup_hash: `hash-${n}`,
      origin: 'csv',
      created_by: alex,
      created_at: `${month}-28T12:00:00.000Z`,
      updated_at: `${month}-28T12:00:00.000Z`,
      ...over,
    });
    insert('transaction_imports', { transaction_id: id, import_id: importIds[at], created_at: `${month}-28T12:00:00.000Z` });
    return id;
  };
  const filed = (name: string, source: string) => ({ category_id: category(name), categorization_source: source, confidence: source === 'bayes' ? 2.5 : null });

  // Every fourteenth store has been filed two ways by hand. One of those already asks.
  const twoWays = names.filter(({ text }, at) => at % 14 === 5 || at % 56 === 0 || text === 'OTTER TOYS');
  for (const { text, home } of twoWays) {
    for (let i = 0; i < 4; i += 1) add(text, filed(home, 'manual'));
    for (let i = 0; i < 2; i += 1) add(text, filed('Travel', 'manual'));
  }
  // One store under two spellings, joined by the name somebody gave it.
  for (let i = 0; i < 6; i += 1) add(i < 4 ? 'RIVER KIOSK' : 'RIVER KIOSK WEB', filed(i < 4 ? 'Coffee' : 'Groceries', 'manual'));
  // On the list of stores that ask, and filed two ways: only the ones a person's rule files switch.
  for (const name of ['General', 'General', 'Electronics']) add('AMZN MKTP CA', filed(name, 'manual'));
  for (const name of ['Groceries', 'Groceries', 'Clothing']) add('COSTCO WHOLESALE', filed(name, 'manual'));
  for (const name of ['Groceries', 'Clothing', 'Clothing']) add('WALMART.CA', filed(name, 'manual'));
  // Two amounts, two categories: the window explains it, so this one stays as it is.
  for (let i = 0; i < 12; i += 1) add('MAPLE MUTUAL', { amount_cents: i % 2 === 0 ? -13_000 : -8_000, ...filed(i % 2 === 0 ? 'Car Insurance' : 'Home Insurance', 'manual') });

  while (n < 7_700) {
    const { text, home } = names[roll(names.length)] as { text: string; home: string };
    const how = roll(100);
    add(text, how < 50 ? filed(home, 'rule') : how < 85 ? filed(home, 'manual') : how < 95 ? filed(home, 'bayes') : {});
  }
  for (let i = 0; i < 60; i += 1) add(['AMAZON.CA', 'WALMART.CA', 'E-TRANSFER', 'PAYPAL', 'CORNER STALL NORTH'][i % 5] as string, i % 3 === 0 ? {} : filed('Clothing', 'rule'));
  for (let i = 0; i < 144; i += 1) add(i % 2 === 0 ? 'CARD PAYMENT RECEIVED' : 'TO SAVINGS', { is_transfer: 1, account_id: i % 2 === 0 ? card : savings, amount_cents: i % 2 === 0 ? 90_000 : -20_000 });

  for (let i = 0; i < 60; i += 1) {
    const { text, home } = names[roll(names.length)] as { text: string; home: string };
    const id = add(text, { amount_cents: -9_000, ...filed(home, 'manual') });
    insert('transaction_splits', { txn_id: id, category_id: category(home), amount_cents: -6_000, created_at: START });
    insert('transaction_splits', { txn_id: id, category_id: category('Gifts'), amount_cents: -3_000, note: 'present', created_at: START });
  }

  const loanType = (sqlite.prepare("select id from warranty_item_types where kind = 'loan' order by id limit 1").get() as { id: number }).id;
  const loan = insert('warranty_items', {
    name: 'Car loan',
    purchase_date: `${months[0]}-01`,
    owner_user_id: alex,
    type_id: loanType,
    principal_cents: 2_400_000,
    current_balance_cents: 900_000,
    interest_rate_bps: 599,
    created_at: START,
    updated_at: START,
  });
  insert('loan_matcher_rules', { item_id: loan, merchant_contains: 'MAPLE AUTO FINANCE', account_id: chequing, created_at: START, updated_at: START });
  for (let i = 0; i < 36; i += 1) {
    const id = add('MAPLE AUTO FINANCE', { amount_cents: -45_000, date: `${months[i]}-15`, account_id: chequing, ...(i % 2 === 0 ? filed('Car Payment', 'rule') : {}) });
    insert('loan_payments', { txn_id: id, item_id: loan, amount_cents: 45_000, applied_cents: 40_000, source: i % 5 === 0 ? 'manual' : 'rule', created_at: START });
  }

  // --- limits, what the guess has learned, months somebody closed, and who is told
  const limit = (scope: string, userId: number | null, name: string, cents: number | null, month: string) =>
    insert('budgets', { scope, user_id: userId, category_id: category(name), amount_cents: cents, effective_month: month, created_at: START });
  for (const name of ['Groceries', 'Restaurants', 'Gas', 'Clothing', 'Pets']) for (const at of [0, 12, 24]) limit('household', null, name, 20_000 + at * 500, months[at] as string);
  limit('personal', sam, 'Coffee', 4_000, months[6] as string);
  limit('personal', sam, 'Fitness', 6_000, months[6] as string);
  limit('personal', sam, 'Fitness', null, months[20] as string);
  insert('budget_rollover', { scope: 'household', user_id: null, category_id: category('Groceries'), start_month: months[24], created_at: START });
  insert('savings_targets', { month: months[30], mode: 'percent', value: 10, created_at: START, updated_at: START });

  for (const row of sqlite
    .prepare("select normalized_merchant as text, category_id as id, count(*) as c from transactions where categorization_source = 'manual' group by 1, 2")
    .all() as { text: string; id: number; c: number }[]) {
    for (const token of new Set(row.text.split(/[^A-Z0-9]+/).filter((one) => one.length > 1))) {
      sqlite.prepare('insert into bayes_tokens (token, category_id, count) values (?, ?, ?) on conflict (token, category_id) do update set count = count + excluded.count').run(token, row.id, row.c);
    }
    sqlite
      .prepare('insert into bayes_category_totals (category_id, doc_count, token_total) values (?, ?, ?) on conflict (category_id) do update set doc_count = doc_count + excluded.doc_count, token_total = token_total + excluded.token_total')
      .run(row.id, row.c, row.c * 2);
  }

  const closed = [2, 7, 11, 20, 33, 35].map((at) => months[at] as string);
  closed.forEach((month, at) => insert('month_closures', { month, closed_by: at === 5 ? null : alex, closed_at: `${month}-28T12:00:00.000Z`, summary_sent_at: at < 4 ? `${month}-28T13:00:00.000Z` : null }));
  insert('notification_targets', { user_id: alex, channel: 'email', destination: 'alex@example.test', enabled: 1, created_at: START, updated_at: START });
  insert('notification_smtp', { id: 1, preset: 'custom', host: 'mail.example.test', port: 587, security: 'starttls', username: 'x', password_encrypted: 'x', from_email: 'budget@example.test', created_at: START, updated_at: START });
  insert('notification_prefs', { user_id: alex, event_id: 'monthly_digest', channel: 'email', enabled: 1 });
  insert('notification_outbox', { user_id: alex, channel: 'email', event_id: 'monthly_digest', dedup_key: 'old', subject: 'A month', body: 'Text', status: 'sent', next_attempt_at: START, created_at: START, sent_at: START });

  const ownRule = (text: string) => sqlite.prepare("select 1 from merchant_rules where pattern = ? and match_type = 'exact' and rule_kind = 'category'").get(text) !== undefined;
  const switched = [
    ...twoWays.filter(({ text }) => text !== 'OTTER TOYS').map(({ text, home }) => ({ key: text, from: home })),
    { key: 'RIVER KIOSK', from: 'Coffee' },
    { key: 'AMAZON', from: 'General' },
    { key: 'COSTCO', from: 'Groceries' },
  ];
  const replacedRules = [...switched.map((one) => one.key).filter(ownRule), 'COSTCO WHOLESALE'].sort();
  const twoNames = new Set(switched.map((one) => one.key));
  const merged = {
    replaced: replacedRules.find((text) => text !== 'COSTCO WHOLESALE') as string,
    kept: names.map((one) => one.text).find((text) => ownRule(text) && !twoNames.has(text) && text !== 'OTTER TOYS') as string,
  };
  for (const text of Object.values(merged)) {
    const { id } = sqlite.prepare("select id from merchant_rules where pattern = ? and match_type = 'exact' and rule_kind = 'category'").get(text) as { id: number };
    insert('merchant_rule_merges', {
      kept_rule_id: id,
      dropped_pattern: text.toLowerCase(),
      dropped_match_type: 'exact',
      dropped_rule_kind: 'category',
      dropped_hit_count: 2,
      dropped_created_at: START,
      merged_at: START,
    });
  }
  return {
    switched: switched.sort((a, b) => a.key.localeCompare(b.key)),
    replacedRules,
    merged,
    closed,
    openMonths: 36 - closed.length,
  };
}
