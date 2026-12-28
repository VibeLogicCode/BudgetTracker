import { describe, expect, it } from 'vitest';
import { COLUMN_ROLES, completeMapping, EMPTY_DRAFT, lastColumn, roleOf, withRole } from '@/lib/import/columns';
import { parseImportMapping, serializeImportMapping } from '@/lib/import/mapping';
import { BUILTIN_PRESETS } from '@/lib/import/presets';

const presets = Object.values(BUILTIN_PRESETS).map(({ name, mapping }) => [name, mapping] as const);

describe('a saved format, shown as one word per column', () => {
  it.each(presets)('%s comes back exactly as it was stored', (_name, mapping) => {
    const stored = serializeImportMapping(mapping);
    let draft: Parameters<typeof roleOf>[0] = parseImportMapping(stored);
    // Every chooser put to what it already says.
    for (let column = 0; column <= lastColumn(draft) + 3; column += 1) draft = withRole(draft, column, roleOf(draft, column));
    const complete = completeMapping(draft);
    expect(complete).not.toBeNull();
    expect(serializeImportMapping(complete!)).toBe(stored);
  });

  it('says what each column holds', () => {
    const { mapping } = BUILTIN_PRESETS['TD Chequing/Debit'];
    expect([0, 1, 2, 3, 4, 5].map((column) => roleOf(mapping, column))).toEqual(['date', 'store', 'out', 'in', 'balance', 'none']);
    const rbc = BUILTIN_PRESETS['RBC Chequing/Visa'].mapping;
    expect([2, 4, 5, 6].map((column) => roleOf(rbc, column))).toEqual(['date', 'store', 'store', 'amount']);
  });
});

describe('saying what a column holds', () => {
  const start = BUILTIN_PRESETS['Scotiabank Chequing/Debit'].mapping;

  it('moves the word, so no two columns are the date', () => {
    const next = withRole(start, 2, 'date');
    expect(next.dateCol).toBe(2);
    expect(roleOf(next, 0)).toBe('none');
  });

  it('gives a column one word at a time', () => {
    const next = withRole(start, 0, 'store');
    expect(next).toMatchObject({ dateCol: null, descCols: [0] });
    expect(completeMapping(next)).toBeNull();
  });

  it('takes either one amount or money out and money in, never both', () => {
    const apart = withRole(withRole(start, 1, 'out'), 2, 'in');
    expect(apart).toMatchObject({ amountMode: 'debit_credit', amountCol: null, debitCol: 1, creditCol: 2 });
    expect(withRole(apart, 4, 'amount')).toMatchObject({ amountMode: 'signed', amountCol: 4, debitCol: null, creditCol: null });
  });

  it('is not a mapping until the date, the store, the amount and the direction are known', () => {
    expect(completeMapping(EMPTY_DRAFT)).toBeNull();
    expect(completeMapping({ ...start, dateFormat: null })).toBeNull();
    expect(completeMapping({ ...start, signConvention: null })).toBeNull();
    // Money out and money in say the direction themselves.
    expect(completeMapping({ ...withRole(start, 1, 'out'), signConvention: null })).toMatchObject({ debitCol: 1, signConvention: 'negative_is_spend' });
  });

  it('has a word for everything a column can hold', () => {
    expect(COLUMN_ROLES.map(({ label }) => label)).toEqual(['Date', 'Store', 'Amount', 'Money out', 'Money in', 'Balance', 'Person', 'Not used']);
  });
});
