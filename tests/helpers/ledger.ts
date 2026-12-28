import type { Viewer } from '@/lib/auth/viewer';
import { getVocabSize } from '@/lib/categorize/bayes';
import { runEngine } from '@/lib/categorize/engine';
import { upsertRuleFromCorrection, type MatchType, type RuleKind } from '@/lib/categorize/rules';
import { categoryIdByName, createSeededTestDb, insertTestAccount, insertTestUser } from './db';

const CREATED = '2026-03-01T09:00:00.000Z';

export interface AddOver {
  date?: string;
  categoryId?: number | null;
  source?: 'rule' | 'bayes' | 'manual' | 'none';
  person?: number | null;
  isTransfer?: boolean;
  newStore?: boolean;
}

/** A seeded household: an admin, an adult who sees everything, a self-only member and one account. */
export function household() {
  const t = createSeededTestDb();
  const alexId = insertTestUser(t.db, { name: 'Alex', username: 'alex', role: 'admin' });
  const samId = insertTestUser(t.db, { name: 'Sam', username: 'sam', role: 'member' });
  const rileyId = insertTestUser(t.db, { name: 'Riley', username: 'riley', role: 'member' });
  t.sqlite.prepare("update users set visibility = 'self' where id = ?").run(rileyId);
  const alex: Viewer = { id: alexId, role: 'admin', visibility: 'household' };
  const sam: Viewer = { id: samId, role: 'member', visibility: 'household' };
  const riley: Viewer = { id: rileyId, role: 'member', visibility: 'self' };
  const account = insertTestAccount(t.db, { name: 'Chequing' });

  const insert = t.sqlite.prepare(
    `insert into transactions (account_id, date, raw_description, normalized_merchant, amount_cents, category_id,
       categorization_source, is_transfer, new_store, attributed_user_id, created_by, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning id`,
  );
  const add = (merchant: string, amountCents = -1250, over: AddOver = {}): number =>
    (
      insert.get(
        account,
        over.date ?? '2026-03-09',
        merchant,
        merchant,
        amountCents,
        over.categoryId ?? null,
        over.source ?? 'none',
        over.isTransfer === true ? 1 : 0,
        over.newStore === true ? 1 : 0,
        over.person ?? null,
        alexId,
        CREATED,
        CREATED,
      ) as { id: number }
    ).id;

  /** Rows arriving together, categorized the way an import does it. */
  const importRows = (merchants: string[], over: AddOver = {}): number[] => {
    const ids = merchants.map((merchant) => add(merchant, -1250, over));
    runEngine(ids);
    return ids;
  };

  const rule = (
    pattern: string,
    matchType: MatchType,
    ruleKind: RuleKind,
    over: { categoryId?: number; renameTo?: string; by?: Viewer | null; pack?: boolean; min?: number; max?: number; at?: Date } = {},
  ): number => {
    // A preset pack's rule carries its stamp and names nobody.
    const by = over.pack === true ? null : over.by === undefined ? alex : over.by;
    const written = upsertRuleFromCorrection({
      pattern,
      matchType,
      ruleKind,
      categoryId: over.categoryId ?? null,
      renameTo: over.renameTo ?? null,
      amountMinCents: over.min ?? null,
      amountMaxCents: over.max ?? null,
      createdBy: by?.id ?? null,
      actorRole: by?.role ?? 'admin',
      pack: over.pack === true ? { source: 'canadian-merchants', version: 4, installedAt: CREATED } : null,
      at: over.at ?? new Date(CREATED),
    });
    if (!written.ok) throw new Error('fixture');
    return written.ruleId;
  };

  const row = (id: number) =>
    t.sqlite
      .prepare(
        `select category_id as categoryId, categorization_source as source, is_transfer as isTransfer, new_store as newStore,
                attributed_user_id as person, notes from transactions where id = ?`,
      )
      .get(id) as { categoryId: number | null; source: string; isTransfer: number; newStore: number; person: number | null; notes: string | null };
  /** Every row without its updated_at, which a change and its undo both move. */
  const rows = () =>
    (t.sqlite.prepare('select * from transactions order by id').all() as Record<string, unknown>[]).map(({ updated_at: _at, ...rest }) => rest);
  const rules = () => t.sqlite.prepare('select * from merchant_rules order by id').all() as Record<string, unknown>[];
  /** Only what a store does next time: the exact category and Always ask rules. */
  const memories = () =>
    t.sqlite
      .prepare(
        `select pattern, rule_kind as kind, category_id as categoryId, created_by as by, corrections, switched_from as switchedFrom
         from merchant_rules where match_type = 'exact' and rule_kind in ('category', 'always_ask') order by pattern, rule_kind`,
      )
      .all() as { pattern: string; kind: string; categoryId: number | null; by: number | null; corrections: number; switchedFrom: number | null }[];
  /** Purchases moved away from what a rule over many stores says, counted for one store. */
  const counts = () =>
    t.sqlite.prepare('select rule_id as ruleId, store_key as store, category_id as categoryId, corrections from store_corrections order by store_key, rule_id').all() as {
      ruleId: number;
      store: string;
      categoryId: number;
      corrections: number;
    }[];
  const training = () => ({
    tokens: t.sqlite.prepare('select token, category_id as categoryId, count from bayes_tokens order by token, category_id').all(),
    totals: t.sqlite.prepare('select * from bayes_category_totals order by category_id').all(),
    vocab: getVocabSize(),
  });
  const state = () => ({ rows: rows(), rules: rules(), counts: counts(), training: training() });
  const category = (name: string) => categoryIdByName(t.db, name);
  return { t, alex, sam, riley, account, add, importRows, rule, row, rows, rules, memories, counts, training, state, category };
}

export type Household = ReturnType<typeof household>;
