// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CheckBalanceDialog } from '@/app/(app)/bills/[id]/check-balance';
import { checkBalanceAction } from '@/app/(app)/bills/loan-actions';

vi.mock('@/app/(app)/bills/loan-actions', () => ({ checkBalanceAction: vi.fn(async () => ({})) }));

const save = vi.mocked(checkBalanceAction);

/** What the statement reader answers; the estimate request always answers "nothing to compare". */
function readerAnswers(...answers: { body: unknown; status?: number }[]) {
  const queue = [...answers];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url !== '/api/loans/statement-prefill') return new Response(JSON.stringify({ asOf: '2026-12-10', owingCents: null, accruedCents: 0, hasBalance: false, newerOn: null }));
      const next = queue.length > 1 ? queue.shift()! : queue[0]!;
      return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
    }),
  );
}

const READ = { balance: { valueCents: 184_250_00 }, statementDate: { date: '2026-11-30' }, interest: { valueCents: 702_15 } };
const pdf = (name = 'statement.pdf', bytes = 9) => new File(['%PDF-1.7'.padEnd(bytes, 'x')], name, { type: 'application/pdf' });

const show = () => render(<CheckBalanceDialog itemId={42} direction="owed" startDate="2026-01-01" today="2026-12-10" onClose={() => undefined} />);
const choose = (file: File) =>
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
const press = () => fireEvent.click(screen.getByRole('button', { name: 'Save balance' }));
const saved = async (): Promise<FormData> => {
  await waitFor(() => expect(save).toHaveBeenCalled());
  return save.mock.calls.at(-1)![1];
};

beforeEach(() => save.mockClear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('a statement file on the balance form', () => {
  it('fills the figures in and is sent with them, so it can be kept', async () => {
    readerAnswers({ body: READ });
    show();
    choose(pdf());
    await waitFor(() => expect(screen.getByLabelText('What the lender says you owe')).toHaveProperty('value', '184250.00'));
    press();
    const form = await saved();
    expect(form.get('balance')).toBe('184250.00');
    expect(form.get('asOfDate')).toBe('2026-11-30');
    expect(form.get('prefilledFrom')).toBe('pdf');
    expect(form.get('statement')).toHaveProperty('name', 'statement.pdf');
  });

  it('is not sent when it should not be kept', async () => {
    readerAnswers({ body: READ });
    show();
    choose(pdf());
    fireEvent.click(await screen.findByRole('checkbox', { name: /Keep this statement/ }));
    press();
    const form = await saved();
    expect(form.get('statement')).toBeNull();
    expect(form.get('prefilledFrom')).toBe('pdf');
  });

  it('too large to keep still fills the figures, says so, and saves them without the file', async () => {
    readerAnswers({ body: READ });
    show();
    choose(pdf('long.pdf', 1024 * 1024));
    await screen.findByText(/too large to keep/);
    expect(screen.queryByRole('checkbox', { name: /Keep this statement/ })).toBeNull();
    press();
    const form = await saved();
    expect(form.get('statement')).toBeNull();
    expect(form.get('balance')).toBe('184250.00');
  });

  it('that cannot be read says why, and typed figures still save', async () => {
    readerAnswers({ body: { error: 'This PDF has no text layer.' }, status: 422 });
    show();
    choose(pdf());
    await screen.findByText('This PDF has no text layer.');
    fireEvent.change(screen.getByLabelText('What the lender says you owe'), { target: { value: '1200' } });
    press();
    const form = await saved();
    expect(form.get('balance')).toBe('1200');
    expect(form.get('statement')).toHaveProperty('name', 'statement.pdf');
    expect(form.get('prefilledFrom')).toBeNull();
  });
});

describe('a spreadsheet with columns the reader does not know', () => {
  const unknown = {
    prefilledFrom: 'csv',
    csv: { headers: ['When', 'Left', 'Cost'], mapping: { date: null, balance: null, interest: null }, confident: false, preview: [['2026-11-30', '900.00', '4.10']] },
    error: 'Could not find a date and a balance in that file.',
  };
  const known = {
    prefilledFrom: 'csv',
    balance: { valueCents: 900_00 },
    statementDate: { date: '2026-11-30' },
    interest: null,
    csv: { ...unknown.csv, mapping: { date: 'When', balance: 'Left', interest: null }, confident: true },
  };

  it('asks which is which, says why, and sends the answer so it is asked once', async () => {
    readerAnswers({ body: unknown }, { body: known });
    show();
    choose(new File(['When,Left,Cost\n'], 'export.csv', { type: 'text/csv' }));
    await screen.findByText('Could not find a date and a balance in that file.');
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: 'When' } });
    fireEvent.change(screen.getByLabelText('Balance'), { target: { value: 'Left' } });
    fireEvent.click(screen.getByRole('button', { name: /Read it again/ }));
    await waitFor(() => expect(screen.getByLabelText('What the lender says you owe')).toHaveProperty('value', '900.00'));
    press();
    const form = await saved();
    expect(form.get('columnDate')).toBe('When');
    expect(form.get('columnBalance')).toBe('Left');
    expect(form.get('prefilledFrom')).toBe('csv');
    // Only a PDF is kept with the loan.
    expect(form.get('statement')).toBeNull();
  });
});

describe('a second file', () => {
  it('clears what the first one filled in and the second one did not say', async () => {
    readerAnswers({ body: READ }, { body: { balance: { valueCents: 500_00 }, statementDate: null, interest: null } });
    show();
    choose(pdf());
    await waitFor(() => expect(screen.getByLabelText('On')).toHaveProperty('value', '2026-11-30'));
    choose(pdf('second.pdf'));
    await waitFor(() => expect(screen.getByLabelText('What the lender says you owe')).toHaveProperty('value', '500.00'));
    expect(screen.getByLabelText('On')).toHaveProperty('value', '2026-12-10');
  });

  it('leaves figures a person typed alone', async () => {
    readerAnswers({ body: { balance: { valueCents: 500_00 }, statementDate: null, interest: null } });
    show();
    fireEvent.change(screen.getByLabelText('On'), { target: { value: '2026-12-02' } });
    choose(pdf());
    await waitFor(() => expect(screen.getByLabelText('What the lender says you owe')).toHaveProperty('value', '500.00'));
    expect(screen.getByLabelText('On')).toHaveProperty('value', '2026-12-02');
  });
});

describe('a loan between people', () => {
  it('has no statement to read', () => {
    readerAnswers({ body: READ });
    render(<CheckBalanceDialog itemId={42} direction="lent" startDate="2026-01-01" today="2026-12-10" onClose={() => undefined} />);
    expect(screen.queryByText('Read it from a statement')).toBeNull();
    expect(screen.getByLabelText('What they owe')).toBeTruthy();
  });
});
