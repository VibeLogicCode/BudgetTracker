import { and, asc, eq, gte, inArray, lt, lte, sql, type SQL } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { accounts, loanMatcherRules, transactions, warrantyItemTypes, warrantyItems } from '@/db/schema';
import { ownerScope, type Viewer } from '@/lib/auth/viewer';
import { addDaysIso, daysBetweenIso } from '@/lib/dates';
import { buildContext, type CategorizeContext } from '@/lib/categorize/engine';
import { billMarkFor, ownBillMark, storeKey } from '@/lib/categorize/stores';
import {
  chargesAsOf,
  creepVerdict,
  formingRhythm,
  recurringVerdict,
  steadyMonthly,
  stillCharging,
  trailingRhythm,
  type CreepVerdict,
  type RecurringCadence,
  type SpendRow,
} from '@/lib/predict/anomalies';
import {
  CREEP_BASELINE_DAYS,
  RECURRING_LATE_GRACE_DAYS,
  RECURRING_LOOKBACK_DAYS,
  RECURRING_MIN_CHARGES,
} from '@/lib/predict/constants';
import { divRound, medianCents } from '@/lib/predict/stats';
import { SPEND_ROW_WHERE } from '@/lib/spend-where';
import { COUNTED_AMOUNT, soleOwnerClause } from '@/lib/splits';
import { billingAllowedForKind, ITEM_KINDS, type ItemKind } from '@/lib/warranty/constants';
import { notEnded } from '@/lib/warranty/expiry-sql';

/**
 * F-05 (2026-09-02 review, v1.31.0). The READ MODEL behind the Recurring charges card, the
 * Contracts & Coverage header line and the dashboard tile.
 *
 * THE DETECTOR'S VERDICT IS STORED NOWHERE. There is no recurring_charges table, no migration and no cached verdict:
 * every row below is derived on read from `transactions` (which merchant charged, when, how
 * much) and `warranty_items`/`loan_matcher_rules` (what the household has already recorded).
 * That is not an efficiency note, it is the feature's whole safety argument -- a stored
 * "subscription" row would outlive the evidence for it, would need a lifecycle nobody asked
 * for, and would turn a cadence the app GUESSED into a fact the app ASSERTS. A read model
 * cannot go stale, because there is nothing to go stale.
 *
 * Spec 2026-10-05 §2.2: what IS stored is the household's word about a merchant -- a 'recurring'
 * or 'not_recurring' merchant rule -- and this module only reads it. Known recurring is that
 * word, a recorded item that covers a detected rhythm, or a steady charge (the same amount every
 * month, steadyMonthly), which counts without anybody marking it; Looks recurring is a rhythm whose
 * amount varies or that comes once a year, and is only ever asked about.
 *
 * Spec 2026-10-06: a third tier, Forming, is listed; every row with a cadence carries next expected,
 * a monthly equivalent and the price-rise finding; a Known row that goes quiet stays and reads late.
 *
 * WHY IT IS NOT IN src/lib/insights.ts, next to householdInsights: that module answers "what
 * just happened that is worth a look" over a 365-day slice inside a 14-day lookback, and every
 * row it returns points at ONE transaction. This one answers "what is charging us on a rhythm"
 * over 1200 days and returns one row per MERCHANT. Folding them together would have meant one
 * function with two windows and two row shapes; they share the pure detectors in
 * src/lib/predict/anomalies.ts instead, which is the part that actually wanted sharing.
 *
 * WHY IT IS NOT IN src/lib/predict/: it needs @/db, and tests/ops/predict-invariants.test.ts
 * fails any file in that tree except history.ts that imports it (the same reason insights.ts
 * cites, micro-ruling M4).
 *
 * WHAT THIS MODULE MAY CLAIM. A cadence, an amount, a date, and whether the household has
 * already recorded something covering the merchant. It may not claim that a merchant is a
 * subscription, because no query below can tell one from a once-a-month grocery shop or a
 * utility bill that varies -- see recurringVerdict's own docblock. Callers render the measured
 * facts and offer Track; the household supplies the judgement.
 */

/** What already covers a merchant, and which record says so, so a wrong match is checkable. */
export interface RecurringCover {
  /**
   * 'rule' is a payment-matching rule that WOULD match this charge (the same substring test
   * applyPaymentMatchers runs, see `covers` below); 'item' is a recorded item whose name or
   * vendor reads as this merchant, which is a heuristic and is presented as one.
   */
  kind: 'rule' | 'item';
  itemId: number;
  itemName: string;
}

/** Spec 2026-10-05 §2.4. An account a merchant charged, by the name the household gave it. */
export interface RecurringAccount {
  id: number;
  name: string;
}

/**
 * Spec 2026-10-06 §2.2. 'known': the household marked it, a record covers it, or it is the same
 * amount every month. 'looks': a rhythm only. 'forming': two charges a band apart, one short of one.
 */
export type RecurringTier = 'known' | 'looks' | 'forming';
export type RecurringKnownBy = 'mark' | 'tracked' | 'steady';

/** Spec 2026-10-06 §2.4. The creep finding Needs a look makes, carried onto the merchant's row. */
export interface RecurringPriceRise {
  fromCents: number;
  toCents: number;
}

export interface RecurringChargeRow {
  /** `transactions.normalized_merchant`, i.e. uppercase; the newest one of a marked store spelled more than one way. */
  merchant: string;
  tier: RecurringTier;
  /** Why a Known row is known; null on a Looks or Forming row. A mark wins (only a mark can be undone), then a cover. */
  knownBy: RecurringKnownBy | null;
  /** The band the charges sit in (trailingRhythm: the run it charges on now), or null: one charge, or irregular gaps. */
  cadence: RecurringCadence | null;
  chargeCount: number;
  /** What it charges now: the new price when a price rise is found, else the median of the last three charges. Null with a single charge, where there is no "usually" to state. */
  typicalCents: number | null;
  lastAmountCents: number;
  lastDate: string;
  /** The newest charge. The Track link prefills from it, and the mark buttons post it. */
  transactionId: number;
  tracked: RecurringCover | null;
  /** Spec 2026-10-05 §2.4. Every account the merchant charged inside the window, newest charge first. */
  accounts: RecurringAccount[];
  /** Spec 2026-10-06 §2.3. lastDate plus the median gap, on any row with a cadence. May be in the past. */
  nextExpected: string | null;
  /** Spec 2026-10-06 §2.3. Known rows only: today is more than RECURRING_LATE_GRACE_DAYS past nextExpected. */
  late: boolean;
  /** Spec 2026-10-06 §2.1. typicalCents for a monthly rhythm, a twelfth of it for a yearly one; null without a cadence. */
  monthlyCents: number | null;
  /** Spec 2026-10-06 §2.4. Set when creepVerdict finds the newest charge went up. */
  priceRise: RecurringPriceRise | null;
}

export interface RecurringCharges {
  /** Sorted by merchant, never capped, and kept when the charges stop: a quiet Known row reads late. */
  known: RecurringChargeRow[];
  /** Biggest typical charge first. Spec 2026-10-06 §2.2: no cap. */
  looks: RecurringChargeRow[];
  /** Spec 2026-10-06 §2.2: listed, by merchant. */
  forming: RecurringChargeRow[];
  /**
   * Spec 2026-10-05 §2.4, owner ruling: the Account select's options -- every distinct account named
   * on a listed row of any tier, read BEFORE the account filter, by name then id.
   */
  accounts: RecurringAccount[];
  /** The account filter actually applied: input.accountId when it is among `accounts`, otherwise null (every account). */
  accountId: number | null;
}

export interface RecurringLoad {
  /** Sum of `billing_amount_cents` on live items billed monthly. */
  monthlyCents: number;
  /** Sum on live items billed annually. Deliberately NOT divided into the monthly figure. */
  annualCents: number;
  /** How many items the two figures were totalled from, so the caller can say "from N items". */
  itemCount: number;
}

/**
 * The kinds of item that can carry a billing cadence at all, derived from
 * `billingAllowedForKind` (src/lib/warranty/constants.ts) rather than written out again here.
 * A warranty on a fridge is not what "this merchant is already tracked" means, and a bill's
 * schedule replaces a cadence -- a bill reaches the tracked check through its payment RULE
 * instead, which is the thing that actually matches its charges.
 */
const RECURRING_ITEM_KINDS: ItemKind[] = ITEM_KINDS.filter(billingAllowedForKind);

/**
 * One indexed range scan over `transactions.date`, four narrow columns, grouped in JS -- the
 * same shape (and the same reasoning) as readSlice in src/lib/insights.ts. A SQL
 * `group by normalized_merchant having count(*) >= 3` pre-filter was considered and rejected:
 * the qualifying merchants would then have to come back into a second query as an IN list, one
 * bind parameter each, which is precisely the SQLITE_MAX_VARIABLE_NUMBER trap spend-where.ts's
 * own docblock describes -- and it grows with the household's merchant count, so it fails first
 * on the largest database.
 *
 * SPEND_ROW_WHERE, never a bare transfer filter: a monthly transfer to a savings account and a
 * monthly loan-principal movement both have textbook cadences and neither is a charge. A
 * standing transfer to a relative listed as "$400/month recurring" would be this card's worst
 * possible first impression.
 */
interface ChargeRow extends SpendRow {
  accountId: number;
}

/**
 * v1.63.0 (plan 2026-11-12, S3): a recurring charge is a whole charge, so a personal read (a self
 * viewer, or the `ownerUserId` a person pill or personal Budgets passes) keeps one only when it is
 * the person's and no part of it is set to anyone else. A shared charge stays in household reads.
 * v2.1.0: a charge partly on a loan is read at what counts of it (COUNTED_AMOUNT).
 */
function chargeClauses(sliceStart: string, scope: number | null): SQL[] {
  const clauses = [gte(transactions.date, sliceStart), ...SPEND_ROW_WHERE, lt(transactions.amountCents, 0)];
  if (scope !== null) clauses.push(soleOwnerClause(scope));
  return clauses;
}

function readCharges(sliceStart: string, scope: number | null): ChargeRow[] {
  return getDb()
    .select({
      id: transactions.id,
      date: transactions.date,
      merchant: transactions.normalizedMerchant,
      categoryId: transactions.categoryId,
      amountCents: COUNTED_AMOUNT,
      // Spec 2026-10-05 §2.4: which account each charge landed on, read in the same scan.
      accountId: transactions.accountId,
    })
    .from(transactions)
    .where(and(...chargeClauses(sliceStart, scope)))
    .orderBy(asc(transactions.date), asc(transactions.id))
    .all();
}

/**
 * How far the bank's news on each account reaches: its newest imported row on or before today, or its
 * newest typed one when nothing was ever imported. A coffee typed in today says nothing about the
 * statement that has not been imported yet.
 */
function readThroughByAccount(today: string): Map<number, string> {
  return new Map(
    getDb()
      .select({
        id: transactions.accountId,
        newest: sql<string>`max(${transactions.date})`,
        imported: sql<string | null>`max(case when ${transactions.origin} <> 'manual' then ${transactions.date} end)`,
      })
      .from(transactions)
      .where(lte(transactions.date, today))
      .groupBy(transactions.accountId)
      .all()
      .map((row) => [row.id, row.imported ?? row.newest]),
  );
}

/** Account names in one read of a table that holds a handful of rows. Only ever printed beside a charge the viewer can already see. */
function accountNames(): Map<number, string> {
  return new Map(getDb().select({ id: accounts.id, name: accounts.name }).from(accounts).all().map((row) => [row.id, row.name]));
}

/** One entry per account, newest charge first. `charges` is oldest first (chargesAsOf). */
function accountsNewestFirst(charges: ChargeRow[], names: Map<number, string>): RecurringAccount[] {
  const seen = new Set<number>();
  const out: RecurringAccount[] = [];
  for (const charge of [...charges].reverse()) {
    if (seen.has(charge.accountId)) continue;
    seen.add(charge.accountId);
    out.push({ id: charge.accountId, name: names.get(charge.accountId) ?? '' });
  }
  return out;
}

/** Three characters, the same floor saveLoanRule enforces: shorter than that matches everything. */
const MIN_NEEDLE_CHARS = 3;

interface Needle extends RecurringCover {
  needle: string;
  /** A rule matches ONE way (merchant contains the rule text); an item's name may read either way. */
  bidirectional: boolean;
}

/**
 * Does `needle` cover `merchant`? Both are already uppercase (`normalizeMerchant` uppercases,
 * and `saveLoanRule` uppercases what it stores), so there is no lower() wrapper here for the
 * same reason src/lib/loans.ts has none.
 *
 * The two directions are NOT interchangeable, which is why the caller says which it wants:
 *
 *   - A RULE gets `merchant.includes(needle)` alone, because that is literally the test
 *     applyPaymentMatchers will run when the next charge lands. A badge saying "a rule covers
 *     this" for a rule that would not actually fire is a false statement about the app's own
 *     behaviour, not merely an imprecise guess.
 *   - An ITEM gets both directions, because "Netflix Premium" (the item) and "NETFLIX.COM"
 *     (the merchant) are the same commitment written two ways and neither contains the other
 *     whole. That is a heuristic and can be wrong, so the row NAMES the item it matched: a
 *     reader who does not recognise the pairing can see it and correct the record. The failure
 *     mode being guarded against is a badge that silently withholds the Track link. The
 *     comparison is by whole words, so an item called "Phone" does not claim PHONEMART.
 */
function covers(needle: Needle, merchant: string, split: (text: string) => string[] = wordsOf): boolean {
  if (needle.needle.length < MIN_NEEDLE_CHARS) return false;
  if (!needle.bidirectional) return merchant.includes(needle.needle);
  if (merchant.length < MIN_NEEDLE_CHARS) return false;
  const theirs = split(merchant);
  const ours = split(needle.needle);
  return containsWords(theirs, ours) || containsWords(ours, theirs);
}

/** Uppercase words of a text, split on anything that is not a letter or digit. */
function wordsOf(text: string): string[] {
  const cleaned = text.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
  return cleaned === '' ? [] : cleaned.split(' ');
}

/** Do the needle's words appear in the haystack as one contiguous run? */
function containsWords(hay: readonly string[], run: readonly string[]): boolean {
  if (run.length === 0) return false;
  for (let start = 0; start + run.length <= hay.length; start += 1) {
    if (run.every((word, offset) => hay[start + offset] === word)) return true;
  }
  return false;
}

/** An item's name and vendor as bidirectional needles; shorter than MIN_NEEDLE_CHARS matches everything. */
function itemNeedles(items: Array<{ itemId: number; itemName: string; vendor: string | null }>): Needle[] {
  const out: Needle[] = [];
  for (const item of items) {
    for (const text of [item.itemName, item.vendor]) {
      if (text === null) continue;
      const needle = text.trim().toUpperCase();
      if (needle.length < MIN_NEEDLE_CHARS) continue;
      out.push({ kind: 'item', itemId: item.itemId, itemName: item.itemName, needle, bidirectional: true });
    }
  }
  return out;
}

/**
 * Every rule and every live item that could cover a merchant, in two queries, both scoped by
 * `warranty_items.owner_user_id`. Rules come first in the returned order and win any tie: a rule
 * is a statement about what the app will DO with the next charge, an item-name match is a
 * resemblance.
 *
 * `notEnded` (src/lib/warranty/expiry-sql.ts) matters more here than anywhere else on the item
 * side, and in the opposite direction to the usual: an ENDED contract whose merchant is still
 * charging is the single most valuable row this card can produce. Counting that item as "tracked"
 * would hide the finding behind a badge, which is why the boundary this predicate draws is worth
 * one shared definition rather than a local `>=` that agrees with the badge until it doesn't.
 */
function needles(today: string, scope: number | null, itemKinds: ItemKind[] = RECURRING_ITEM_KINDS): Needle[] {
  const db = getDb();
  const ownerClause = scope === null ? [] : [eq(warrantyItems.ownerUserId, scope)];

  const rules = db
    .select({ itemId: loanMatcherRules.itemId, itemName: warrantyItems.name, needle: loanMatcherRules.merchantContains })
    .from(loanMatcherRules)
    .innerJoin(warrantyItems, eq(warrantyItems.id, loanMatcherRules.itemId))
    // A disabled rule is excluded because it would not match the next charge either -- the
    // badge and applyPaymentMatchers must agree about what is covered.
    .where(and(eq(loanMatcherRules.enabled, true), notEnded(today), ...ownerClause))
    .orderBy(asc(loanMatcherRules.id))
    .all();

  const items = db
    .select({ itemId: warrantyItems.id, itemName: warrantyItems.name, vendor: warrantyItems.vendor })
    .from(warrantyItems)
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(and(inArray(warrantyItemTypes.kind, itemKinds), notEnded(today), ...ownerClause))
    .orderBy(asc(warrantyItems.id))
    .all();

  const out: Needle[] = rules.map((rule) => ({
    kind: 'rule' as const,
    itemId: rule.itemId,
    itemName: rule.itemName,
    needle: rule.needle.trim().toUpperCase(),
    bidirectional: false,
  }));
  out.push(...itemNeedles(items));
  return out;
}

/**
 * Ruling R2, resolved in the S-01 order: `ownerScope(viewer)` is read FIRST and a non-null
 * result WINS, so the caller-supplied `ownerUserId` (a dashboard `?person=`) can only ever
 * narrow a viewer who was already entitled to any member's figures. `ownerUserId` is required
 * rather than optional for the same reason transactionsHref's scope fields are: a call site has
 * to write down whose money it is asking about, and "the whole household" has to be typed.
 */
function resolveScope(viewer: Viewer, ownerUserId: number | null): number | null {
  return ownerScope(viewer) ?? ownerUserId;
}

/** Spec 2026-10-06 §2.1. What a merchant comes to a month: a yearly charge is a twelfth of itself. */
function monthlyEquivalent(cadence: RecurringCadence | null, typicalCents: number | null): number | null {
  if (cadence === null || typicalCents === null) return null;
  return cadence === 'monthly' ? typicalCents : divRound(typicalCents, 12);
}

/** The amount a merchant charges now: the new price when a rise was found, else the median of the last three charges. Null with one charge. */
function currentAmount(charges: ChargeRow[], rise: CreepVerdict | null): number | null {
  if (rise !== null) return rise.newAmountCents;
  if (charges.length < 2) return null;
  return medianCents(charges.slice(-3).map((charge) => Math.abs(charge.amountCents)));
}

function priceRiseOf(rise: CreepVerdict | null): RecurringPriceRise | null {
  return rise === null ? null : { fromCents: rise.baselineCents, toCents: rise.newAmountCents };
}

interface Candidate {
  row: RecurringChargeRow;
  charges: ChargeRow[];
  /** creepVerdict over the CREEP_BASELINE_DAYS slice; the price rise reads it. */
  rise: CreepVerdict | null;
  /** The rhythm's median gap, which next expected is measured from; null without a rhythm. */
  gapDays: number | null;
  /** A three-charge rhythm that has gone quiet: listed only if a record makes it Known. */
  quiet: boolean;
  /** How many of the newest charges make up the rhythm; 0 without one. */
  runLength: number;
  /** The same amount every month (steadyMonthly), whatever made the row Known. */
  steady: boolean;
}

interface CandidateRead {
  listed: Candidate[];
  byMerchant: Map<string, ChargeRow[]>;
  readThrough: Map<number, string>;
  spellings: Spellings;
}

/** The bank texts of a store that are read as one charge, under the newest of them. */
class Spellings {
  private readonly under = new Map<string, string>();
  private readonly all = new Map<string, string[]>();

  join(texts: readonly string[], as: string): void {
    this.all.set(as, [...texts]);
    for (const text of texts) this.under.set(text, as);
  }
  /** The text this one is read under: itself, unless its store is one bill spelled more than one way. */
  readUnder(text: string): string {
    return this.under.get(text) ?? text;
  }
  /** Every text read under this one. */
  of(text: string): readonly string[] {
    return this.all.get(text) ?? [text];
  }
}

/**
 * A store somebody called a bill is listed once, however the bank spells it. When its spellings
 * together keep a longer rhythm than any one of them (a new code each month, a new name since
 * spring), or none has one, they are read as one charge. Otherwise each spelling with a rhythm is a
 * bill of its own (a phone and an internet bill at one store), and a one-off purchase there is not:
 * its text goes to `left`, unless it was marked itself.
 */
function joinSpellings(byMerchant: Map<string, ChargeRow[]>, today: string, ctx: CategorizeContext): { spellings: Spellings; left: Set<string> } {
  const spellings = new Spellings();
  const left = new Set<string>();
  const stores = new Map<string, string[]>();
  for (const text of byMerchant.keys()) {
    if (billMarkFor(text, ctx) !== 'recurring') continue;
    const key = storeKey(text, ctx);
    stores.set(key, [...(stores.get(key) ?? []), text]);
  }
  const run = (charges: ChargeRow[]) => trailingRhythm({ charges, today })?.chargeCount ?? 0;
  for (const texts of stores.values()) {
    if (texts.length < 2) continue;
    const charges = texts.flatMap((text) => byMerchant.get(text) ?? []).sort((a, b) => (a.date === b.date ? a.id - b.id : a.date < b.date ? -1 : 1));
    const runs = new Map(texts.map((text) => [text, run(byMerchant.get(text) ?? [])]));
    const longest = Math.max(...runs.values());
    if (longest > 0 && run(charges) <= longest) {
      for (const [text, length] of runs) if (length === 0 && ownBillMark(text, ctx) !== 'recurring') left.add(text);
      continue;
    }
    const as = (charges[charges.length - 1] as ChargeRow).merchant;
    for (const text of texts) byMerchant.delete(text);
    byMerchant.set(as, charges);
    spellings.join(texts, as);
  }
  return { spellings, left };
}

/**
 * The per-merchant pass both reads share: marks, charges, rhythm, the current amount, the tracked cover,
 * next expected and late, for every listed candidate (a quiet unmarked, uncovered rhythm already dropped).
 */
function buildCandidates(input: { today: string; scope: number | null }): CandidateRead {
  const scope = input.scope;
  const sliceStart = addDaysIso(input.today, -RECURRING_LOOKBACK_DAYS);
  const ctx = buildContext();

  const slice = readCharges(sliceStart, scope);
  const readThrough = readThroughByAccount(input.today);

  const byMerchant = new Map<string, ChargeRow[]>();
  for (const row of slice) {
    const bucket = byMerchant.get(row.merchant);
    if (bucket) bucket.push(row);
    else byMerchant.set(row.merchant, [row]);
  }
  const { spellings, left } = joinSpellings(byMerchant, input.today, ctx);

  const names = accountNames();
  const candidates: Candidate[] = [];
  const riseAsOf = (charges: ChargeRow[], today: string) => {
    const start = addDaysIso(today, -CREEP_BASELINE_DAYS);
    return creepVerdict({ charges: charges.filter((charge) => charge.date >= start), today });
  };

  for (const [merchant, all] of byMerchant) {
    const mark = billMarkFor(merchant, ctx);
    // Spec 2026-10-05 §2.3: a not_recurring merchant is on no list.
    if (mark === 'not_recurring' || left.has(merchant)) continue;
    const charges = chargesAsOf(all, input.today);
    if (charges.length === 0) continue;
    // Spec 2026-10-06 §2.3: the rhythm the merchant charges on now (trailingRhythm) -- next expected and late are read from it.
    const rhythm = trailingRhythm({ charges, today: input.today });
    const latest = charges[charges.length - 1];
    const steady = steadyMonthly({ charges, today: input.today });
    let tier: RecurringTier;
    let knownBy: RecurringKnownBy | null = null;
    let quiet = false;
    if (mark === 'recurring') {
      tier = 'known';
      knownBy = 'mark';
    } else if (
      steady &&
      stillCharging({
        lastDate: latest.date,
        cadence: 'monthly',
        today: input.today,
        readThrough: readThrough.get(latest.accountId) ?? input.today,
      })
    ) {
      tier = 'known';
      knownBy = 'steady';
    } else if (recurringVerdict({ charges, today: input.today }) !== null) tier = 'looks';
    else if (rhythm !== null && rhythm.chargeCount >= RECURRING_MIN_CHARGES) {
      tier = 'looks';
      quiet = true;
    } else if (formingRhythm({ charges, today: input.today }) !== null) tier = 'forming';
    else continue;
    // Spec 2026-10-06 §2.4: the same verdict, over the same window, as Needs a look.
    const rise = riseAsOf(charges, input.today);
    // What it charges now does not go back to the old price because the next charge is not in yet.
    const typicalCents = currentAmount(charges, rise ?? riseAsOf(charges, latest.date));
    const cadence = rhythm?.cadence ?? null;
    candidates.push({
      charges,
      rise,
      quiet,
      gapDays: rhythm?.medianGapDays ?? null,
      runLength: rhythm?.chargeCount ?? 0,
      steady,
      row: {
        merchant,
        tier,
        knownBy,
        cadence,
        chargeCount: charges.length,
        typicalCents,
        lastAmountCents: Math.abs(latest.amountCents),
        lastDate: latest.date,
        transactionId: latest.id,
        tracked: null,
        accounts: accountsNewestFirst(charges, names),
        nextExpected: null,
        late: false,
        monthlyCents: monthlyEquivalent(cadence, typicalCents),
        priceRise: null,
      },
    });
  }

  // A cover makes a Looks row Known -- and keeps a quiet one Known (spec 2026-10-06 §2.3).
  if (candidates.length > 0) {
    const covering = needles(input.today, scope);
    for (const { row } of candidates) {
      const hit = covering.find((needle) => spellings.of(row.merchant).some((text) => covers(needle, text)));
      row.tracked = hit === undefined ? null : { kind: hit.kind, itemId: hit.itemId, itemName: hit.itemName };
      if (row.tracked !== null && (row.tier === 'looks' || row.knownBy === 'steady')) {
        row.tier = 'known';
        row.knownBy = 'tracked';
      }
    }
  }

  // Looks keeps its stale rule: an unmarked, uncovered rhythm that stopped is history.
  const listed = candidates.filter((candidate) => !candidate.quiet || candidate.row.tier === 'known');
  for (const { row, gapDays } of listed) {
    row.nextExpected = gapDays === null ? null : addDaysIso(row.lastDate, gapDays);
    row.late =
      row.tier === 'known' && row.nextExpected !== null && daysBetweenIso(row.nextExpected, input.today) > RECURRING_LATE_GRACE_DAYS;
  }
  return { listed, byMerchant, readThrough, spellings };
}

/**
 * Spec 2026-10-05 §2.3–§2.4 and 2026-10-06 §2.1–§2.4. Three tiers over the same charges.
 *
 * Known: the household marked the merchant 'recurring', a recorded item or rule covers a rhythm, or
 * it charges the same amount every month (steadyMonthly) and has not stopped (stillCharging).
 * A Known row never drops off for going quiet (2026-10-06 §2.3): a mark is kept whatever the dates
 * do, and a mark or a covered rhythm reads the run it charges on now (trailingRhythm), with no freshness check; its row reads late instead.
 * Looks: a fresh three-charge rhythm (recurringVerdict) and nothing more; a Looks rhythm that stops
 * is history and drops, as before. Forming: two charges a band apart, the newest recent. A
 * 'not_recurring' merchant is on no list.
 *
 * Every row with a cadence gets next expected (last charge plus the median gap) and a monthly
 * equivalent; Known rows past next expected by more than RECURRING_LATE_GRACE_DAYS are late. The
 * price rise is creepVerdict over the CREEP_BASELINE_DAYS slice, the window Needs a look reads.
 *
 * The account filter keeps a merchant that charged the chosen account at any point in the window.
 * The Account options are read before the filter; an account no row names reads as every account.
 * Known and Forming are sorted by merchant, Looks by typical amount descending; nothing is capped.
 */
export function recurringCharges(input: {
  today: string;
  ownerUserId: number | null;
  viewer: Viewer;
  /** Spec 2026-10-05 §2.4. Keep only merchants that charged this account; null is every account. */
  accountId: number | null;
}): RecurringCharges {
  const { listed } = buildCandidates({ today: input.today, scope: resolveScope(input.viewer, input.ownerUserId) });
  for (const { row, rise } of listed) row.priceRise = priceRiseOf(rise);

  // Spec 2026-10-05 §2.4, owner ruling: the options are every account a listed row names, before the filter.
  const optionById = new Map<number, RecurringAccount>();
  for (const { row } of listed) for (const account of row.accounts) optionById.set(account.id, account);
  const options = [...optionById.values()].sort(
    (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || a.id - b.id,
  );
  const accountId = input.accountId !== null && optionById.has(input.accountId) ? input.accountId : null;
  const charged = (charges: ChargeRow[]) => accountId === null || charges.some((charge) => charge.accountId === accountId);

  const kept = listed.filter(({ charges }) => charged(charges)).map(({ row }) => row);
  const byName = (a: RecurringChargeRow, b: RecurringChargeRow) => (a.merchant < b.merchant ? -1 : a.merchant > b.merchant ? 1 : 0);
  const known = kept.filter((row) => row.tier === 'known').sort(byName);
  const looks = kept
    .filter((row) => row.tier === 'looks')
    .sort((a, b) => (b.typicalCents ?? 0) - (a.typicalCents ?? 0) || byName(a, b));
  const forming = kept.filter((row) => row.tier === 'forming').sort(byName);
  return { known, looks, forming, accounts: options, accountId };
}

/** One charge as the bills list reads it; `amountCents` is what was paid, so never negative. */
export interface PaidCharge {
  id: number;
  date: string;
  merchant: string;
  amountCents: number;
  accountId: number;
}

/** A Known or Looks merchant with the charges behind it. */
export interface RepeatingCharge {
  row: RecurringChargeRow;
  /** Every charge in the window, oldest first, any dated after today included. */
  charges: PaidCharge[];
  /** How many of the newest make up the rhythm it charges on now; 0 without one. */
  runLength: number;
  gapDays: number | null;
  /** The same amount every month. */
  steady: boolean;
  /** It has not stopped (stillCharging). A merchant with no rhythm runs only by its mark. */
  running: boolean;
}

export interface ChargeHistory {
  repeating: RepeatingCharge[];
  chargesByMerchant: ReadonlyMap<string, PaidCharge[]>;
  /** The merchant a bank text is listed under: itself, or the newest spelling of a store that is one bill. */
  readUnder(text: string): string;
  /** How far the bank's news reaches on an account; null asks for the newest news on any of them. */
  newsThrough(accountId: number | null): string | null;
  /** Does this item's payment rule, name or vendor read as the merchant? Bills count here too. */
  itemCovers(itemId: number, merchant: string): boolean;
}

/** The charges behind recurringCharges, for the list that sets them beside the typed bills (src/lib/bills-list.ts). */
export function chargeHistory(input: { today: string; ownerUserId: number | null; viewer: Viewer }): ChargeHistory {
  const scope = resolveScope(input.viewer, input.ownerUserId);
  const { listed, byMerchant, readThrough, spellings } = buildCandidates({ today: input.today, scope });
  const chargesByMerchant = new Map<string, PaidCharge[]>();
  for (const [merchant, charges] of byMerchant) {
    chargesByMerchant.set(
      merchant,
      charges.map(({ id, date, amountCents, accountId }) => ({ id, date, merchant, amountCents: Math.abs(amountCents), accountId })),
    );
  }
  const newest = [...readThrough.values()].reduce<string | null>((max, date) => (max === null || date > max ? date : max), null);
  const newsThrough = (accountId: number | null) => (accountId === null ? newest : (readThrough.get(accountId) ?? null));

  const repeating = listed
    .filter(({ row }) => row.tier !== 'forming')
    .map(({ row, charges, rise, runLength, gapDays, steady }): RepeatingCharge => {
      const latest = charges[charges.length - 1];
      return {
        row: { ...row, priceRise: priceRiseOf(rise) },
        charges: chargesByMerchant.get(row.merchant) ?? [],
        runLength,
        gapDays,
        steady,
        running:
          row.cadence === null
            ? row.knownBy === 'mark'
            : stillCharging({
                lastDate: latest.date,
                cadence: row.cadence,
                today: input.today,
                readThrough: newsThrough(latest.accountId) ?? input.today,
              }),
      };
    });

  const byItem = new Map<number, Needle[]>();
  for (const needle of needles(input.today, scope, [...RECURRING_ITEM_KINDS, 'bill'])) {
    byItem.set(needle.itemId, [...(byItem.get(needle.itemId) ?? []), needle]);
  }
  // Every store is held against every bill, so each text is split into words once.
  const known = new Map<string, string[]>();
  const split = (text: string): string[] => {
    let words = known.get(text);
    if (words === undefined) {
      words = wordsOf(text);
      known.set(text, words);
    }
    return words;
  };
  return {
    repeating,
    chargesByMerchant,
    newsThrough,
    readUnder: (text) => spellings.readUnder(text),
    itemCovers: (itemId, merchant) =>
      (byItem.get(itemId) ?? []).some((needle) => spellings.of(spellings.readUnder(merchant)).some((text) => covers(needle, text, split))),
  };
}

/**
 * The RECORDED load: what the household has already written down, totalled. This is the one
 * figure on this feature that is not a guess at all -- somebody typed each amount in -- which is
 * exactly why it is kept separate from the card above rather than blended into one headline
 * number. Every caller's wording says "recorded", so the total is never read as a claim about
 * what the household actually pays.
 *
 * The two cycles are returned SEPARATELY and never combined. Folding $1,180/year into
 * "$98/month" would invent a monthly payment nobody makes, and would double-count against the
 * monthly figure in any total a reader formed from the pair.
 *
 * Both halves of the billing pair are required, matching the Billing column's own rule
 * (warranties-client.tsx): an amount with no cycle is not a cadence, and a cycle with no amount
 * is not money.
 */
export function recurringLoad(input: { today: string; ownerUserId: number | null; viewer: Viewer }): RecurringLoad {
  const scope = resolveScope(input.viewer, input.ownerUserId);
  const clauses: SQL[] = [
    notEnded(input.today),
    sql`${warrantyItems.billingCycle} is not null`,
    sql`${warrantyItems.billingAmountCents} is not null`,
  ];
  if (scope !== null) clauses.push(eq(warrantyItems.ownerUserId, scope));

  const row = getDb()
    .select({
      monthlyCents: sql<number>`coalesce(sum(case when ${warrantyItems.billingCycle} = 'monthly' then ${warrantyItems.billingAmountCents} else 0 end), 0)`,
      annualCents: sql<number>`coalesce(sum(case when ${warrantyItems.billingCycle} = 'annual' then ${warrantyItems.billingAmountCents} else 0 end), 0)`,
      itemCount: sql<number>`count(*)`,
    })
    .from(warrantyItems)
    .innerJoin(warrantyItemTypes, eq(warrantyItemTypes.id, warrantyItems.typeId))
    .where(and(inArray(warrantyItemTypes.kind, RECURRING_ITEM_KINDS), ...clauses))
    .get();

  return {
    monthlyCents: row?.monthlyCents ?? 0,
    annualCents: row?.annualCents ?? 0,
    itemCount: row?.itemCount ?? 0,
  };
}
