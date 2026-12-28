// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ColumnChooser } from '@/components/ColumnChooser';
import { openOn } from '@/lib/import/column-questions';
import { completeMapping, EMPTY_DRAFT, type ColumnDraft } from '@/lib/import/columns';
import { guessMapping } from '@/lib/import/guess-mapping';
import { getBuiltinPreset } from '@/lib/import/presets';

afterEach(() => cleanup());

/** Holds the draft as a screen would. `latest()` is what it would save. */
function show(rows: string[][], start: ColumnDraft, over: Partial<Parameters<typeof ColumnChooser>[0]> = {}) {
  const seen = vi.fn();
  function Screen() {
    const [draft, setDraft] = useState(start);
    return (
      <ColumnChooser
        rows={rows}
        draft={draft}
        onChange={(next) => {
          seen(next);
          setDraft(next);
        }}
        today="2026-12-28"
        {...over}
      />
    );
  }
  render(<Screen />);
  return { latest: (): ColumnDraft => seen.mock.lastCall?.[0] ?? start, seen };
}
const guessed = (rows: string[][]) => openOn(guessMapping(rows, { card: false }).mapping, rows);
const chooser = (name: string) => screen.getByRole('combobox', { name }) as HTMLSelectElement;
const holds = (name: string) => chooser(name).selectedOptions[0].textContent;
const answers = (name: string) => within(screen.getByRole('group', { name })).getAllByRole('button');

const PLAIN = [
  ['Lantern Bank', '', ''],
  ['Date', 'Description', 'Amount'],
  ['2026-12-27', 'BIRCH PAYROLL', '900.00'],
  ['2026-12-28', 'BLUE DOOR CAFE', '-12.40'],
];

describe('a picture of the file', () => {
  it('has one chooser over each column, set to what the file says, and asks nothing else', () => {
    show(PLAIN, guessed(PLAIN));
    expect([holds('What Date holds'), holds('What Description holds'), holds('What Amount holds')]).toEqual(['Date', 'Store', 'Amount']);
    expect(screen.queryByRole('group', { name: / is$|shown as$/ })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('First purchase: BLUE DOOR CAFE, −$12.40, Dec 28');
  });

  it('greys the lines above the first transaction and never asks about them', () => {
    show(PLAIN, guessed(PLAIN));
    const rowOf = (text: string) => screen.getByRole('cell', { name: text }).closest('tr')!.className;
    expect(rowOf('Lantern Bank')).toContain('text-subtle');
    expect(rowOf('Date')).toContain('text-subtle');
    expect(rowOf('BLUE DOOR CAFE')).toContain('text-ink');
  });

  it('counts the columns of a file without headings from 1', () => {
    show([['2026-12-28', 'BLUE DOOR CAFE', '-12.40']], EMPTY_DRAFT);
    expect(chooser('What Column 1 holds')).toBeTruthy();
    expect(screen.queryByText(/Column 0/)).toBeNull();
  });

  it('moves a word to the column it is given to, and changes nothing else', () => {
    const { latest } = show(PLAIN, guessed(PLAIN));
    fireEvent.change(chooser('What Description holds'), { target: { value: 'person' } });
    expect(latest()).toMatchObject({ dateCol: 0, descCols: [], amountCol: 2, cardCol: 1 });
    expect(screen.getByRole('status').textContent).toBe('Choose which column holds the store.');
  });
});

describe('what the file leaves open', () => {
  const TWO_WAYS = [
    ['Date', 'Description', 'Amount'],
    ['03/04/2026', 'BLUE DOOR CAFE', '-12.40'],
    ['05/04/2026', 'MAPLE GROCER', '-48.10'],
  ];

  it('is a date that reads two ways: neither is picked until somebody says', () => {
    const { latest } = show(TWO_WAYS, guessed(TWO_WAYS));
    const both = answers('03/04/2026 is');
    expect(both.map((one) => [one.textContent, one.getAttribute('aria-pressed')])).toEqual([
      ['March 4', 'false'],
      ['April 3', 'false'],
    ]);
    expect(screen.getByRole('status').textContent).toBe('Say which day 03/04/2026 is.');

    fireEvent.click(both[1]);
    expect(latest().dateFormat).toBe('DD/MM/YYYY');
    expect(screen.getByRole('status').textContent).toContain('Apr 3');
  });

  it('is how purchases are shown, when every amount is a plus', () => {
    const plus = [
      ['2026-12-28', 'BLUE DOOR CAFE', '12.40'],
      ['2026-12-27', 'MAPLE GROCER', '48.10'],
    ];
    const { latest } = show(plus, guessed(plus));
    expect(answers('Purchases are shown as').map((one) => one.textContent)).toEqual(['12.40', '−12.40']);
    fireEvent.click(answers('Purchases are shown as')[0]);
    expect(latest().signConvention).toBe('positive_is_spend');
    expect(screen.getByRole('status').textContent).toBe('First purchase: BLUE DOOR CAFE, −$12.40, Dec 28');
  });

  it('includes how purchases are shown for somebody who says the columns look wrong', () => {
    show(PLAIN, guessed(PLAIN), { correcting: true });
    expect(answers('Purchases are shown as').map((one) => one.getAttribute('aria-pressed'))).toEqual(['false', 'true']);
  });

  it('is said aloud as an error once somebody tried to go on', () => {
    show(PLAIN, { ...guessed(PLAIN), dateCol: null }, { tried: true });
    expect(screen.getByRole('alert').textContent).toBe('Choose which column holds the date.');
  });
});

describe('More', () => {
  it('starts closed and holds the rest in plain words', () => {
    show(PLAIN, guessed(PLAIN), { more: <p>Saved formats</p> });
    const more = screen.getByText('More').closest('details')!;
    expect(more.open).toBe(false);
    expect(within(more).getByText('Saved formats')).toBeTruthy();
    expect(within(more).getByLabelText('How the dates are written')).toBeTruthy();
    expect(within(more).getByLabelText('Text encoding')).toBeTruthy();
  });

  it('adds a second column to the store’s name', () => {
    const rows = [
      ['Date', 'Description', 'Place', 'Amount'],
      ['2026-12-28', 'BLUE DOOR CAFE', 'HALIFAX', '-12.40'],
    ];
    const { latest } = show(rows, { ...guessed(rows), descCols: [1] });
    fireEvent.click(screen.getByLabelText('Place'));
    expect(latest().descCols).toEqual([1, 2]);
    expect(holds('What Place holds')).toBe('Store');
    fireEvent.click(screen.getByLabelText('Place'));
    expect(latest().descCols).toEqual([1]);
  });

  it('changes the lines above, the encoding, the dates and what to leave out', () => {
    const { latest } = show(PLAIN, guessed(PLAIN));
    const above = screen.getByLabelText('Lines above the first transaction') as HTMLInputElement;
    expect(above.value).toBe('2');
    fireEvent.change(above, { target: { value: '0' } });
    expect(latest()).toMatchObject({ hasHeader: false, headerRows: 0 });
    fireEvent.change(above, { target: { value: '99' } });
    expect(latest()).toMatchObject({ hasHeader: true, headerRows: 20 });

    fireEvent.change(screen.getByLabelText('Text encoding'), { target: { value: 'windows-1252' } });
    expect(latest().encoding).toBe('windows-1252');
    fireEvent.change(screen.getByLabelText('How the dates are written'), { target: { value: 'YYYY/MM/DD' } });
    expect(latest().dateFormat).toBe('YYYY/MM/DD');

    const skip = screen.getByLabelText(/Leave out lines that contain/) as HTMLTextAreaElement;
    fireEvent.change(skip, { target: { value: 'Opening balance\n' } });
    expect(latest().skipRules).toEqual({ containsAny: ['Opening balance'] });
    // The empty line being typed stays.
    expect(skip.value).toBe('Opening balance\n');
    fireEvent.change(skip, { target: { value: '' } });
    expect(latest().skipRules).toBeNull();
  });
});

describe('without a file', () => {
  it('lists the columns from 1 with the same words, and keeps a column that is put to Not used', () => {
    const { latest } = show([], getBuiltinPreset('TD Visa'));
    expect(holds('Column 1')).toBe('Date');
    fireEvent.click(screen.getByRole('button', { name: 'Another column' }));
    fireEvent.change(chooser('Column 6'), { target: { value: 'person' } });
    expect(latest()).toEqual({ ...getBuiltinPreset('TD Visa'), cardCol: 5 });
    fireEvent.change(chooser('Column 6'), { target: { value: 'none' } });
    expect(chooser('Column 6')).toBeTruthy();
    expect(completeMapping(latest())).toEqual(getBuiltinPreset('TD Visa'));
  });
});
