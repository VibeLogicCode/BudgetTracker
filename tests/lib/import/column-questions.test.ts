import { describe, expect, it } from 'vitest';
import { dateQuestion, exampleRow, openOn, readable, settleChange, signQuestion, stillMissing } from '@/lib/import/column-questions';
import { completeMapping, EMPTY_DRAFT, withRole } from '@/lib/import/columns';
import { guessMapping } from '@/lib/import/guess-mapping';

describe('what is asked while somebody chooses the columns', () => {
  const HEAD = ['Date', 'Description', 'Amount'];
  const twoWays = [HEAD, ['04/04/2026', 'PAYROLL HARBOUR CO', '1200.00'], ['03/04/2026', 'LANTERN BOOKS', '-34.10'], ['05/04/2026', 'PINE HARDWARE', '-5.00']];
  const allPlus = [HEAD, ['2026-12-28', 'BLUE DOOR CAFE', '12.40'], ['2026-12-27', 'PINE HARDWARE', '51.20']];
  const start = (rows: string[][], card = false) => guessMapping(rows, { card }).mapping;

  it('asks what day a date is, by one that can be read two ways', () => {
    expect(dateQuestion(start(twoWays), twoWays)).toEqual({
      ask: '03/04/2026 is',
      options: [
        { label: 'March 4', value: 'MM/DD/YYYY' },
        { label: 'April 3', value: 'DD/MM/YYYY' },
      ],
    });
    expect(stillMissing(start(twoWays), twoWays)).toBe('Say which day 03/04/2026 is.');
    expect(dateQuestion(start(allPlus), allPlus)).toBeNull();
  });

  it('asks for the order when every date reads the same either way', () => {
    const same = [HEAD, ['03/03/2026', 'LANTERN BOOKS', '-34.10']];
    expect(dateQuestion(start(same), same)).toMatchObject({ ask: 'In a date', options: [{ label: 'the month comes first' }, { label: 'the day comes first' }] });
    expect(stillMissing(start(same), same)).toBe('Say whether the day or the month comes first.');
  });

  it('asks how purchases are shown with a figure of the file, only when nothing settles it', () => {
    expect(signQuestion(start(allPlus, true), allPlus, true, false)).toEqual({
      ask: 'Purchases are shown as',
      options: [
        { label: '12.40', value: 'positive_is_spend' },
        { label: '−12.40', value: 'negative_is_spend' },
      ],
    });
    expect(stillMissing(start(allPlus, true), allPlus)).toBe('Say how purchases are shown.');
    expect(signQuestion(start(twoWays), twoWays, false, false)).toBeNull();
    // Somebody who says the columns look wrong may mean just this.
    expect(signQuestion(start(twoWays), twoWays, false, true)?.options[0].label).toBe('34.10');
    expect(signQuestion({ ...start(allPlus), amountMode: 'debit_credit' }, allPlus, false, true)).toBeNull();
  });

  it('says what is missing, one thing at a time', () => {
    expect(stillMissing(EMPTY_DRAFT, [])).toBe('Choose which column holds the date.');
    expect(stillMissing({ ...EMPTY_DRAFT, dateCol: 0 }, [])).toBe('Choose which column holds the store.');
    expect(stillMissing({ ...EMPTY_DRAFT, dateCol: 0, descCols: [1] }, [])).toBe('Choose which column holds the amount.');
    expect(stillMissing(withRole(start(allPlus), 1, 'date'), allPlus)).toBe('Choose which column holds the store.');
  });

  it('answers from the file again when another column is chosen, and never without one', () => {
    const rows = [['Booked', 'When', 'What', 'Sum'], ['28.12.2026', '2026-12-27', 'LANTERN BOOKS', '-34.10'], ['27.12.2026', '2026-12-26', 'PINE HARDWARE', '-5.00']];
    const before = { ...EMPTY_DRAFT, hasHeader: true, headerRows: 1, descCols: [2] };
    const dated = settleChange(before, withRole(before, 0, 'date'), rows, false);
    expect(dated.dateFormat).toBe('DD/MM/YYYY');
    expect(settleChange(dated, withRole(dated, 1, 'date'), rows, false).dateFormat).toBe('YYYY-MM-DD');
    expect(settleChange(dated, withRole(dated, 3, 'amount'), rows, false).signConvention).toBe('negative_is_spend');
    expect(settleChange(before, withRole(before, 3, 'amount'), [], false).signConvention).toBeNull();
  });

  it('drops a date order that reads nothing here, and keeps one that does', () => {
    const saved = { ...start(allPlus), dateFormat: 'MM/DD/YYYY' };
    expect(openOn(saved, allPlus).dateFormat).toBe('YYYY-MM-DD');
    expect(openOn({ ...start(twoWays), dateFormat: 'DD/MM/YYYY' }, twoWays).dateFormat).toBe('DD/MM/YYYY');
    expect(openOn(saved, []).dateFormat).toBe('MM/DD/YYYY');
  });

  it('shows the first purchase, or the first line when there is none', () => {
    const mapping = completeMapping({ ...start(twoWays), dateFormat: 'MM/DD/YYYY' })!;
    expect(exampleRow(readable(mapping, twoWays))).toMatchObject({ rawDescription: 'LANTERN BOOKS', amountCents: -3410, date: '2026-03-04' });
    expect(exampleRow(readable(mapping, twoWays.slice(0, 2)))).toMatchObject({ rawDescription: 'PAYROLL HARBOUR CO' });
    expect(exampleRow([])).toBeUndefined();
  });
});
