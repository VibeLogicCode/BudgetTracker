import { describe, expect, it } from 'vitest';
import { completeMapping } from '@/lib/import/columns';
import { guessMapping } from '@/lib/import/guess-mapping';
import { parseCsv, previewRawRows } from '@/lib/import/parse';

/** Invented statements, split into cells the way the import splits a real one. */
const csv = (lines: string[]) => Buffer.from(lines.join('\n'));
const guess = (lines: string[], card = false) => guessMapping(previewRawRows(csv(lines), 'auto', 1000).rows, { card });
/** What the import itself reads with a sure guess: date, words, cents. */
function reads(lines: string[], card = false) {
  const { mapping, sure } = guess(lines, card);
  expect(sure).toBe(true);
  const complete = completeMapping(mapping);
  if (complete === null) throw new Error('a sure guess must be a whole mapping');
  const parsed = parseCsv(csv(lines), complete);
  expect(parsed.errors).toEqual([]);
  return parsed.rows.map((row) => [row.date, row.rawDescription, row.amountCents]);
}

describe('a plain file is read without a question', () => {
  it('one amount column, minus for spending', () => {
    expect(
      reads(['Date,Description,Amount', '2026-12-28,LANTERN BOOKS,-34.10', '2026-12-27,NORTHSIDE GROCER,-88.15', '2026-12-24,PAYROLL HARBOUR CO,1200.00']),
    ).toEqual([
      ['2026-12-28', 'LANTERN BOOKS', -3410],
      ['2026-12-27', 'NORTHSIDE GROCER', -8815],
      ['2026-12-24', 'PAYROLL HARBOUR CO', 120000],
    ]);
  });

  it('separate debit and credit columns, with a balance', () => {
    const lines = [
      'Transaction Date,Posted Date,Details,Withdrawals ($),Deposits ($),Balance ($)',
      '12/28/2026,12/29/2026,PINE HARDWARE,51.20,,948.80',
      '12/24/2026,12/24/2026,DEPOSIT,,300.00,"1,000.00"',
    ];
    expect(reads(lines)).toEqual([
      ['2026-12-28', 'PINE HARDWARE', -5120],
      ['2026-12-24', 'DEPOSIT', 30000],
    ]);
    expect(guess(lines).mapping).toMatchObject({ dateCol: 0, amountMode: 'debit_credit', debitCol: 3, creditCol: 4, balanceCol: 5 });
  });

  it('a card that shows purchases as plus, once a minus among them says which way round it is', () => {
    const lines = [
      'Date,Description,Card Member,Amount',
      '28 Dec 2026,BLUE DOOR CAFE,ALEX EXAMPLE,12.40',
      '27 Dec 2026,PINE HARDWARE,SAM EXAMPLE,51.20',
      '20 Dec 2026,PAYMENT RECEIVED - THANK YOU,ALEX EXAMPLE,-300.00',
    ];
    expect(reads(lines, true)).toEqual([
      ['2026-12-28', 'BLUE DOOR CAFE', -1240],
      ['2026-12-27', 'PINE HARDWARE', -5120],
      ['2026-12-20', 'PAYMENT RECEIVED - THANK YOU', 30000],
    ]);
    expect(guess(lines, true).mapping.cardCol).toBe(2);
  });

  it('a heading that says money out settles the direction by itself', () => {
    expect(reads(['Date,Merchant,Charges', '2026-12-28,BLUE DOOR CAFE,12.40'], true)).toEqual([['2026-12-28', 'BLUE DOOR CAFE', -1240]]);
  });

  it('title lines above the headings', () => {
    const lines = [
      'Harbour Credit Union',
      'Account activity,Everyday chequing',
      'Date,Description,Amount',
      '2026-12-28,LANTERN BOOKS,-34.10',
      '2026-12-27,NORTHSIDE GROCER,-88.15',
    ];
    expect(reads(lines)).toHaveLength(2);
    expect(guess(lines).mapping).toMatchObject({ hasHeader: true, headerRows: 3 });
  });

  it('day-first dates, when a day past the twelfth says so', () => {
    expect(reads(['Date,Payee,Amount', '03/12/2026,LANTERN BOOKS,-34.10', '28/12/2026,NORTHSIDE GROCER,-88.15'])[0][0]).toBe('2026-12-03');
  });

  it('a day past the twelfth counts however far down it is', () => {
    const early = Array.from({ length: 40 }, (_, n) => `0${(n % 9) + 1}/12/2026,LANTERN BOOKS,-${n + 1}.10`);
    expect(reads(['Date,Payee,Amount', ...early, '28/12/2026,NORTHSIDE GROCER,-88.15'])[0][0]).toBe('2026-12-01');
  });

  it('French headings, semicolons and decimal commas', () => {
    expect(
      reads([
        'Date de l’opération;Libellé;Retraits;Dépôts;Solde',
        '2026-12-28;ÉPICERIE DU PHARE;34,10;;965,90',
        '2026-12-24;PAIE;;1 200,00;1 000,00',
      ]),
    ).toEqual([
      ['2026-12-28', 'ÉPICERIE DU PHARE', -3410],
      ['2026-12-24', 'PAIE', 120000],
    ]);
  });

  it('two numbered description columns are one store', () => {
    expect(guess(['Transaction Date,Description 1,Description 2,CAD$', '12/28/2026,LANTERN,BOOKS,-34.10', '12/13/2026,PINE,HARDWARE,-5.00'])).toMatchObject({
      sure: true,
      mapping: { descCols: [1, 2], amountCol: 3 },
    });
  });
});

describe('what cannot be told is left open', () => {
  it('dates that can be read two ways', () => {
    const { mapping, sure } = guess(['Date,Description,Amount', '03/04/2026,LANTERN BOOKS,-34.10', '05/04/2026,NORTHSIDE GROCER,-88.15']);
    expect(sure).toBe(false);
    expect(mapping).toMatchObject({ dateCol: 0, dateFormat: null, descCols: [1], amountCol: 2, signConvention: 'negative_is_spend' });
  });

  it('dates with a two-digit year, unless a day settles them', () => {
    expect(guess(['Date,Description,Amount', '03/04/26,LANTERN BOOKS,-34.10']).mapping.dateFormat).toBeNull();
    expect(guess(['Date,Description,Amount', '03/14/26,LANTERN BOOKS,-34.10'])).toMatchObject({ sure: true, mapping: { dateFormat: 'MM/DD/YY' } });
    expect(guess(['Date,Description,Amount', '14/03/26,LANTERN BOOKS,-34.10'])).toMatchObject({ sure: true, mapping: { dateFormat: 'DD/MM/YY' } });
  });

  it('dates that read the same both ways today would not next month', () => {
    expect(guess(['Date,Description,Amount', '03/03/2026,LANTERN BOOKS,-34.10']).mapping.dateFormat).toBeNull();
  });

  it('a card with nothing but plus amounts', () => {
    const lines = ['Date,Description,Amount', '2026-12-28,BLUE DOOR CAFE,12.40', '2026-12-27,PINE HARDWARE,51.20'];
    expect(guess(lines, true)).toMatchObject({ sure: false, leans: 'positive_is_spend', mapping: { amountCol: 2, signConvention: null } });
    expect(guess(lines, false)).toMatchObject({ sure: false, leans: null, mapping: { signConvention: null } });
  });

  it('a card with one payment in it and no purchase', () => {
    expect(guess(['Date,Description,Amount', '2026-12-20,PAYMENT RECEIVED - THANK YOU,-300.00'], true)).toMatchObject({
      sure: false,
      mapping: { signConvention: null },
    });
  });

  it('a chequing account whose minus rows are the deposits', () => {
    expect(guess(['Date,Description,Amount', '2026-12-28,PINE HARDWARE,51.20', '2026-12-24,PAYROLL HARBOUR CO,-1200.00'])).toMatchObject({
      sure: false,
      mapping: { signConvention: null },
    });
  });

  it('withdrawals written with a minus, which would arrive as money in', () => {
    expect(guess(['Date,Description,Debit,Credit', '2026-12-28,PINE HARDWARE,-51.20,', '2026-12-24,DEPOSIT,,300.00']).sure).toBe(false);
  });

  it('a file with one line nobody can read', () => {
    const { mapping, sure } = guess(['Date,Description,Amount', '2026-12-28,LANTERN BOOKS,-34.10', '2026-12-27,NORTHSIDE GROCER,-88.15', 'Total,,-122.25']);
    expect(sure).toBe(false);
    // The columns themselves are still plain.
    expect(completeMapping(mapping)).toMatchObject({ dateCol: 0, dateFormat: 'YYYY-MM-DD', descCols: [1], amountCol: 2 });
  });
});

describe('without headings the columns are only a guess', () => {
  it('finds the date, the longest words and the amount', () => {
    const { mapping, sure } = guess(['2026-12-28,0042,LANTERN BOOKS AND PAPER,POS,-34.10', '2026-12-27,0043,NORTHSIDE GROCER,POS,-88.15']);
    expect(sure).toBe(false);
    expect(mapping).toMatchObject({ hasHeader: false, headerRows: 0, dateCol: 0, descCols: [2], amountMode: 'signed', amountCol: 4 });
  });

  it('tells money out, money in and a running balance apart', () => {
    const { mapping, sure } = guess([
      '12/28/2026,PINE HARDWARE,51.20,,948.80',
      '12/27/2026,BLUE DOOR CAFE,12.40,,1000.00',
      '12/24/2026,DEPOSIT,,300.00,1012.40',
    ]);
    expect(sure).toBe(false);
    expect(mapping).toMatchObject({ dateCol: 0, descCols: [1], amountMode: 'debit_credit', debitCol: 2, creditCol: 3, balanceCol: 4 });
  });

  it('knows a balance beside one amount column by its sums', () => {
    const { mapping } = guess(['2026-12-24,DEPOSIT,300.00,1000.00', '2026-12-27,BLUE DOOR CAFE,-12.40,987.60', '2026-12-28,PINE HARDWARE,-51.20,936.40']);
    expect(mapping).toMatchObject({ amountMode: 'signed', amountCol: 2, balanceCol: 3 });
  });

  it('skips lines above the first row with a date', () => {
    expect(guess(['Everyday chequing', 'When,What,How much', '2026-12-28,LANTERN BOOKS,-34.10', '2026-12-27,PINE HARDWARE,-5.00'])).toMatchObject({
      sure: false,
      mapping: { hasHeader: true, headerRows: 2, dateCol: 0, descCols: [1], amountCol: 2 },
    });
  });

  it('says nothing about a file with nothing in it', () => {
    expect(guess([''])).toMatchObject({ sure: false, mapping: { dateCol: null, descCols: [], amountCol: null } });
  });
});
