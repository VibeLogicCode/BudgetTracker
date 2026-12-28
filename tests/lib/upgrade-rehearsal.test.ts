import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addMonths } from '@/lib/dates';
import { buildOldHousehold, type OldHousehold } from '../helpers/old-household';

/**
 * The upgrade, rehearsed on three years of an invented household written by the version before:
 * the real boot file runs twice against its database file. Only the scheduler is left out, since
 * its first tick would reach for the network; what that tick would queue is asked for by hand.
 */
vi.mock('@/lib/scheduler', () => ({ startScheduler: () => undefined }));

const NOW = new Date('2026-03-15T16:00:00.000Z');
/** The second start is a day later, so a step that ran again would leave another time behind. */
const NEXT_DAY = new Date('2026-03-16T16:00:00.000Z');
const TZ = 'America/Toronto';
/** What the plan lets the upgrade write to. Every other table has to come through as it was. */
const PLANNED = ['merchant_rules', 'merchant_rule_merges', 'month_closures', 'savings_targets', 'settings'];

type Row = Record<string, unknown>;
type Dump = Map<string, Row[]>;

let home: OldHousehold;
let old: Dump;
let first: Dump;
let second: Dump;
/** The rules on the merged store that stayed: upgraded, set to ask, and after the undo. */
let nextTime: { before: Row[]; asking: Row[]; undone: Row[] };
let queued: { afterBoot: Row[]; afterTick: Row[]; ifUnmarked: number };

const file = () => path.join(home.dataDir, 'budget.db');

/** Every table, on the columns `like` has when given, so a column the migration added is no change. */
function dump(like?: Dump): Dump {
  const sqlite = new Database(file(), { readonly: true });
  try {
    const tables = sqlite.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite\\_%' escape '\\' and name not like '\\_\\_%' escape '\\' order by name").pluck().all() as string[];
    return new Map(
      tables.map((table) => {
        const columns = like?.get(table)?.[0] ? Object.keys(like.get(table)![0]!).map((name) => `"${name}"`).join(', ') : '*';
        const rows = sqlite.prepare(`select ${columns} from "${table}"`).all() as Row[];
        return [table, rows];
      }),
    );
  } finally {
    sqlite.close();
  }
}

async function boot(): Promise<void> {
  vi.resetModules();
  await import('@/instrumentation-node');
}

async function shut(): Promise<void> {
  (await import('@/db/client')).closeDb();
}

beforeAll(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  home = buildOldHousehold(NOW);
  vi.stubEnv('DATA_DIR', home.dataDir);
  vi.stubEnv('TZ', TZ);
  // The boot file listens for signals and crashes; a test process must not end by its handlers.
  const listen = vi.spyOn(process, 'on').mockReturnThis();
  const quiet = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')].map((spy) => spy.mockReturnValue(undefined));
  old = dump();

  await boot();
  first = dump();
  await shut();
  vi.setSystemTime(NEXT_DAY);
  await boot();
  second = dump();

  // What the scheduler's hourly work would do next, on the same database.
  const { closeMonthsAutomatically } = await import('@/lib/month-close');
  const { flushMonthSummaries } = await import('@/lib/notify/evaluate/monthly');
  const { getSqlite } = await import('@/db/client');
  closeMonthsAutomatically(NEXT_DAY, TZ);
  flushMonthSummaries(NEXT_DAY, TZ);
  const afterTick = dump().get('notification_outbox')!;
  getSqlite().prepare('update month_closures set summary_sent_at = null where month = ?').run('2026-02');
  flushMonthSummaries(NEXT_DAY, TZ);
  queued = { afterBoot: second.get('notification_outbox')!, afterTick, ifUnmarked: dump().get('notification_outbox')!.length };

  // The first thing somebody does afterwards, on a store whose rule absorbed a duplicate long ago.
  const { setNextTime } = await import('@/lib/categorize/next-time');
  const { undoChange } = await import('@/lib/changes');
  const store = home.merged.kept;
  const alex = { id: Number(old.get('users')!.find((row) => row.username === 'alex')!.id), role: 'admin', visibility: 'household' } as const;
  const rules = () => dump().get('merchant_rules')!.filter((row) => row.pattern === store && row.match_type === 'exact');
  const before = rules();
  const set = setNextTime({ viewer: alex, normalizedMerchant: store, nextTime: { mode: 'ask' }, at: NEXT_DAY });
  if (!set.ok || set.changeId === null) throw new Error('The store could not be set to ask.');
  const asking = rules();
  if (!undoChange({ viewer: alex, changeId: set.changeId, now: NEXT_DAY }).ok) throw new Error('That could not be undone.');
  nextTime = { before, asking, undone: rules() };
  await shut();

  listen.mockRestore();
  for (const spy of quiet) spy.mockRestore();
}, 60_000);

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  home?.cleanup();
});

/** A table after the first start, on the columns the old version had. */
const asBefore = (table: string): Row[] => {
  const columns = Object.keys(old.get(table)![0] ?? {});
  return first.get(table)!.map((row) => Object.fromEntries(columns.map((name) => [name, row[name]])));
};

describe('upgrading an old household', () => {
  it('is rehearsed on a history of a realistic size', () => {
    expect(old.get('transactions')!.length).toBeGreaterThanOrEqual(8_000);
    expect(new Set(old.get('transactions')!.map((row) => row.normalized_merchant)).size).toBeGreaterThanOrEqual(300);
    expect(old.get('merchant_rules')!.length).toBeGreaterThan(400);
    for (const table of ['budgets', 'transaction_splits', 'loan_payments', 'bayes_tokens', 'savings_targets']) expect(old.get(table)!.length, table).toBeGreaterThan(0);
  });

  it('leaves every table the plan does not name as it was, rows, amounts and categories included', () => {
    for (const table of old.keys()) {
      if (!PLANNED.includes(table)) expect(asBefore(table), table).toEqual(old.get(table));
    }
  });

  it('brings nothing back into Review', () => {
    expect(first.get('transactions')!.filter((row) => row.new_store !== 0)).toEqual([]);
    expect(first.get('changes')).toEqual([]);
  });

  it('makes only the stores filed two ways by hand ask, and remembers where each filed', () => {
    const asks = first.get('merchant_rules')!.filter((row) => row.switched_from !== null);
    const names = new Map(first.get('categories')!.map((row) => [row.id, row.name]));
    expect(asks.map((row) => ({ key: row.pattern, from: names.get(row.switched_from) })).sort((a, b) => String(a.key).localeCompare(String(b.key)))).toEqual(home.switched);
    expect(asks.every((row) => row.match_type === 'exact' && row.rule_kind === 'always_ask' && row.disabled_at === null)).toBe(true);

    // A store's own category rule gives way to the one that asks. Every other rule is the row it was.
    const was = old.get('merchant_rules')!;
    const kept = new Set(first.get('merchant_rules')!.map((row) => row.id));
    const gone = was.filter((row) => !kept.has(row.id));
    expect(gone.map((row) => row.pattern).sort()).toEqual(home.replacedRules);
    expect(gone.every((row) => row.match_type === 'exact' && row.rule_kind === 'category' && row.pack_source === null)).toBe(true);
    const asking = new Set(asks.map((row) => row.id));
    expect(asBefore('merchant_rules').filter((row) => !asking.has(row.id))).toEqual(was.filter((row) => kept.has(row.id)));
    expect(first.get('merchant_rules')).toHaveLength(was.length - gone.length + asks.length);
  });

  it('replaces a rule that absorbed duplicates like any other, and Next time and its Undo work on one that stayed', () => {
    const dropped = (rows: Dump) => rows.get('merchant_rule_merges')!.map((row) => row.dropped_pattern);
    expect(dropped(old).sort()).toEqual([home.merged.kept, home.merged.replaced].map((text) => text.toLowerCase()).sort());
    expect(dropped(first)).toEqual([home.merged.kept.toLowerCase()]);

    const categoryRules = (rows: Row[]) => rows.filter((row) => row.rule_kind === 'category');
    expect(categoryRules(nextTime.before)).toHaveLength(1);
    expect(categoryRules(nextTime.asking)).toEqual([]);
    expect(nextTime.asking.filter((row) => row.rule_kind === 'always_ask')).toHaveLength(1);
    expect(nextTime.undone).toEqual(nextTime.before);
  });

  it('closes every ended month, and leaves the ones somebody closed as they were', () => {
    const closures = first.get('month_closures')!;
    expect(closures).toHaveLength(home.closed.length + home.openMonths);
    expect(closures.filter((row) => row.summary_sent_at === null)).toEqual([]);
    const kept = ({ month, closed_by, closed_at }: Row) => ({ month, closed_by, closed_at });
    expect(closures.filter((row) => home.closed.includes(String(row.month))).map(kept)).toEqual(old.get('month_closures')!.map(kept));
  });

  it('ends the one savings target after its month, and leaves it as it was', () => {
    const was = old.get('savings_targets')!;
    expect(was).toHaveLength(1);
    const [target, end, ...more] = first.get('savings_targets')!;
    expect(target).toEqual(was[0]);
    expect(end).toMatchObject({ month: addMonths(String(was[0]!.month), 1), mode: 'amount', value: 0 });
    expect(more).toEqual([]);
  });

  it('marks each step done and turns personal budgets on', () => {
    const before = new Set(old.get('settings')!.map((row) => row.key));
    const added = first.get('settings')!.filter((row) => !before.has(row.key));
    expect(Object.fromEntries(added.map((row) => [row.key, row.value]))).toEqual({
      upgrade_stores_ask: NOW.toISOString(),
      upgrade_months_closed: NOW.toISOString(),
      upgrade_personal_budgets: NOW.toISOString(),
      upgrade_savings_targets: NOW.toISOString(),
      personal_budgets: 'on',
    });
  });

  it('changes nothing at the second start', () => {
    for (const table of first.keys()) expect(second.get(table), table).toEqual(first.get(table));
  });

  it('queues no notification, at the start or when the scheduler next looks', () => {
    expect(queued.afterBoot).toEqual(old.get('notification_outbox'));
    expect(queued.afterTick).toEqual(old.get('notification_outbox'));
    // The household does want this summary: a month left unmarked would have sent one.
    expect(queued.ifUnmarked).toBeGreaterThan(queued.afterTick.length);
  });
});
