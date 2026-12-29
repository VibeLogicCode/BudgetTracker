import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

/** Same walk() shape as tests/ops/client-bundle.test.ts. */
function walk(dir: string): string[] {
  const full = path.join(ROOT, dir);
  return fs.readdirSync(full, { withFileTypes: true }).flatMap((entry) => {
    const relative = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) return walk(relative);
    return /\.(ts|tsx)$/.test(entry.name) ? [relative] : [];
  });
}

/** Same comment-stripping helper as tests/ops/client-bundle.test.ts, so a match inside a
 *  docblock or a `//` comment (e.g. this guard's own file, quoting the literal in prose) is
 *  never counted as a real occurrence. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/**
 * C-02 (Task 1): the literal `eq(transactions.isTransfer, false)` may appear anywhere under src/
 * only in spend-where.ts (NOT_TRANSFER's own definition) or in a file on this allowlist.
 * Everywhere else, "is this row spend" means the WHOLE rule -- transfers AND loan-principal
 * movements -- via `SPEND_ROW_WHERE`, not transfers alone; a bare filter is exactly the shape of
 * the bug this task fixes (see spend-where.ts's own docblock for the measured defect).
 *
 * v1.31.0 item M-7: the walk covers ALL of src/, not just src/lib/. It used to say src/lib and
 * its own comment said "scoped to src/lib per this guard's brief", which made its stated scope
 * narrower than its stated purpose: a money aggregate written in a page, a route handler or a
 * server action under src/app is exactly as wrong as one written in a library, and would not have
 * been seen. There were zero such occurrences under src/app when the walk was widened, so this
 * closed a coverage hole rather than a live defect -- which is the only moment a guard can be
 * widened cheaply, and the reason to do it then.
 *
 * Structured as an INVERTED denylist, not the report's original "ban the literal everywhere"
 * design: 14 of the 20 occurrences found while writing this guard are legitimate "does this
 * household have any data at all" probes or eligibility/review-queue checks, not money
 * aggregates, and a flat ban would have failed on every one of them. Each entry names the ONE
 * sentence that makes it not a money aggregate, so a reviewer can check the reasoning without
 * re-deriving it, and so a NEW bare occurrence must be justified the same way or fixed.
 */
const ALLOWED_BARE_TRANSFER_FILTERS: Record<string, string> = {
  'src/lib/tax.ts': "taxYears() asks whether a year has any data at all, not what was spent in it",
  'src/lib/predict/history.ts': 'firstDataMonth() is the same kind of has-any-data probe',
  'src/lib/categorize/engine.ts': 'ELIGIBLE/REVIEW_WHERE gate the review queue and auto-categorisation eligibility, not a money total',
  'src/lib/loans.ts': 'a loan/warranty read keyed on transfer status, not a spend or income aggregate',
  'src/lib/categorize/next-time.ts': 'counts how often a store was filed under each category, never an amount',
  'src/lib/upgrade.ts': 'reads which categories a person filed a store under, never an amount',
  'src/app/(app)/settings/merchant-rules/lines.ts': 'counts how many purchases a store has, never an amount',
  'src/lib/transactions.ts': 'listTransactions\' transferView filter and duplicate-merchant lookup are row filters/lookups, not money aggregates',
};

const BARE_TRANSFER_FILTER = /eq\(\s*transactions\.isTransfer\s*,\s*false\s*\)/g;

describe('a bare `eq(transactions.isTransfer, false)` never substitutes for SPEND_ROW_WHERE in a money aggregate (C-02)', () => {
  const files = walk('src');
  const countsByFile = new Map<string, number>();
  for (const file of files) {
    const source = stripComments(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    const matches = source.match(BARE_TRANSFER_FILTER);
    if (matches && matches.length > 0) countsByFile.set(file, matches.length);
  }

  it('finds at least the known occurrences (a scan that matches nothing proves nothing)', () => {
    expect(files.length).toBeGreaterThan(50);
    expect(countsByFile.size).toBeGreaterThanOrEqual(Object.keys(ALLOWED_BARE_TRANSFER_FILTERS).length + 1);
    expect(countsByFile.get('src/lib/spend-where.ts')).toBe(1);
  });

  it('appears only in spend-where.ts or an allowlisted file, each with a stated reason', () => {
    const offenders: string[] = [];
    for (const [file, count] of countsByFile) {
      if (file === 'src/lib/spend-where.ts') continue;
      if (Object.prototype.hasOwnProperty.call(ALLOWED_BARE_TRANSFER_FILTERS, file)) continue;
      offenders.push(
        `${file} (${count} occurrence${count === 1 ? '' : 's'}): a money aggregate composes SPEND_ROW_WHERE from ` +
          '@/lib/spend-where; if this is not a money aggregate, add it to ALLOWED_BARE_TRANSFER_FILTERS with a reason.',
      );
    }
    expect(offenders).toEqual([]);
  });

  it('every allowlist entry still names a file that actually exists under src', () => {
    for (const file of Object.keys(ALLOWED_BARE_TRANSFER_FILTERS)) {
      expect(fs.existsSync(path.join(ROOT, file)), `${file} is allowlisted but no longer exists`).toBe(true);
    }
  });
});

/**
 * v2.1.0. A loan can take a part of a transaction, so the rule has two readers. One that joins the
 * parts asks it of each part (SPEND_PART_WHERE); one that takes transactions whole takes what counts of
 * them (COUNTED_AMOUNT, src/lib/splits.ts), never the bank's amount.
 */
describe('money is counted by the part where a loan can take one', () => {
  const code = new Map(walk('src').map((file) => [file, stripComments(fs.readFileSync(path.join(ROOT, file), 'utf8'))]));
  const JOINS_SPLITS = /\.(?:leftJoin|innerJoin)\(\s*transactionSplits\b/;
  const wholeRowReaders = [...code].filter(
    ([file, source]) => /\bSPEND_ROW_WHERE\b/.test(source) && !['src/lib/spend-where.ts', 'src/lib/transactions.ts'].includes(file),
  );

  it('a file that joins transaction_splits never uses SPEND_ROW_WHERE', () => {
    const joining = [...code].filter(([, source]) => JOINS_SPLITS.test(source));
    expect(joining.map(([file]) => file)).toEqual(
      expect.arrayContaining(['src/lib/budgets.ts', 'src/lib/month-checkin.ts', 'src/lib/predict/history.ts', 'src/lib/reports.ts', 'src/lib/tax.ts']),
    );
    expect(joining.filter(([, source]) => /\bSPEND_ROW_WHERE\b/.test(source)).map(([file]) => file)).toEqual([]);
  });

  it('a file that counts whole transactions reads COUNTED_AMOUNT, not amount_cents', () => {
    expect(wholeRowReaders.map(([file]) => file).sort()).toEqual(['src/lib/insights.ts', 'src/lib/notify/evaluate/anomalies.ts', 'src/lib/recurring.ts']);
    for (const [file, source] of wholeRowReaders) {
      expect(source, file).toMatch(/\bCOUNTED_AMOUNT\b/);
      expect(source, file).not.toMatch(/: transactions\.amountCents\b|\$\{transactions\.amountCents\}/);
    }
  });
});
