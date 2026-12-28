const CENT_FORMATTER = new Intl.NumberFormat('en-CA', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/**
 * The longest amount text, after trimming, that parseAmountToCents reads. Longer text returns
 * null before any pattern runs, so every caller (import cells, statement files, form fields)
 * gets the same bound.
 */
export const MAX_AMOUNT_INPUT_CHARS = 64;

/** Two or more commas, and the last one followed by exactly two digits that end the text. */
function hasTwoCommasEndingInCents(text: string): boolean {
  let commas = 0;
  for (let i = 0; i < text.length && commas < 2; i += 1) {
    if (text.charCodeAt(i) === 44) commas += 1;
  }
  if (commas < 2) return false;
  const n = text.length;
  if (n < 3 || text.charCodeAt(n - 3) !== 44) return false;
  const isDigit = (code: number) => code >= 48 && code <= 57;
  return isDigit(text.charCodeAt(n - 2)) && isDigit(text.charCodeAt(n - 1));
}

/**
 * Parses a bank CSV amount cell into integer cents.
 * Handles: $ / CAD prefixes, thousands separators, unicode minus, accounting parentheses.
 * Returns null when the cell is blank, longer than MAX_AMOUNT_INPUT_CHARS, or not a single
 * well-formed number.
 */
export function parseAmountToCents(raw: string): number | null {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (text.length === 0) return null;
  if (text.length > MAX_AMOUNT_INPUT_CHARS) return null;

  // Normalise unicode minus / non-breaking spaces.
  text = text.replace(/−/g, '-').replace(/ /g, ' ');

  let negative = false;
  const parenMatch = /^\((.*)\)$/.exec(text);
  if (parenMatch) {
    negative = true;
    text = parenMatch[1].trim();
  }

  // Strip currency words/symbols and spaces.
  text = text.replace(/(?:CAD|USD|\$)/gi, '').replace(/\s+/g, '');
  if (text.startsWith('-')) {
    negative = !negative;
    text = text.slice(1);
  } else if (text.startsWith('+')) {
    text = text.slice(1);
  }
  // A comma is the decimal mark only when there is no dot, one comma, and exactly two digits after
  // it ("12,34"); otherwise commas group thousands. A comma after a dot ("1.234,56") is ambiguous
  // and reads as an error rather than a silent wrong amount.
  if (/\.\d*,/.test(text)) return null;
  // Two or more commas ending in two digits ("1,234,56") is neither grouping nor a decimal comma.
  if (!text.includes('.') && hasTwoCommasEndingInCents(text)) return null;
  if (!text.includes('.') && /^[^,]*,\d{2}$/.test(text)) {
    text = text.replace(',', '.');
  } else {
    text = text.replace(/,/g, '');
  }

  if (text.length === 0) return null;
  if (!/^\d*(?:\.\d*)?$/.test(text)) return null;
  if (text === '.' || text === '') return null;

  const [whole, fraction = ''] = text.split('.');
  const wholePart = whole === '' ? '0' : whole;
  // Round half away from zero on the third decimal onward.
  const scaled = Number(`${wholePart}.${fraction}`) * 100;
  if (!Number.isFinite(scaled)) return null;
  const cents = Math.round(Math.abs(scaled) + Number.EPSILON * Math.abs(scaled));
  const signed = negative ? -cents : cents;
  return signed === 0 ? 0 : signed;
}

export function formatCents(cents: number, opts: { showSign?: boolean; currency?: boolean } = {}): string {
  const { showSign = false, currency = true } = opts;
  const negative = cents < 0;
  const body = CENT_FORMATTER.format(Math.abs(cents) / 100);
  const symbol = currency ? '$' : '';
  if (negative) return `-${symbol}${body}`;
  if (showSign && cents > 0) return `+${symbol}${body}`;
  return `${symbol}${body}`;
}

/** A big figure, where the cents only get in the way: "$299,120", or "−$20" for less than nothing. */
export function wholeDollars(cents: number): string {
  const rounded = Math.round(Math.abs(cents) / 100) * 100;
  return `${cents < 0 && rounded > 0 ? '−' : ''}${formatCents(rounded).replace(/\.00$/, '')}`;
}

/**
 * Cents as the text a money input holds: 31244 becomes "312.44", no symbol and no separators, so
 * parseAmountToCents reads it straight back. Undefined becomes an empty field. Used where a form
 * is pre-filled from a figure the app already has (a receipt read, a transaction link).
 */
export function centsToInput(cents: number | undefined): string {
  return cents === undefined ? '' : (cents / 100).toFixed(2);
}

export function sumCents(values: number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

/**
 * Refund netting (spec section 3): net spend for a category is the NEGATION of the
 * signed sum of its rows. A positive (refund) amount therefore reduces spend.
 * Not clamped at zero — a net-positive non-income category is real information.
 */
export function netSpentCents(signedSum: number): number {
  const value = -signedSum;
  return value === 0 ? 0 : value;
}

export function absCents(cents: number): number {
  return Math.abs(cents);
}

export function pctOf(part: number, whole: number): number | null {
  if (whole === 0) return null;
  return (part / whole) * 100;
}

/**
 * A rate in basis points, as a percentage for display: 549 becomes "5.49".
 *
 * ONE PLACE, and guard G1 (tests/ops/loan-invariants.test.ts) keeps it that way. Before v1.47.0 the
 * division lived inline at three call sites, which was harmless while nothing calculated with the
 * rate. Now that interest is computed, the guard's job is to make every arithmetic use of the rate
 * visible, and three identical display divisions scattered through components would be three
 * results it had to keep waving through -- at which point it would stop catching a real one.
 *
 * Display only: it returns a string and is never an input to an interest calculation. The
 * calculation converts basis points itself, once, in src/lib/loans/interest.ts.
 */
export function formatRateBps(bps: number): string {
  return (bps / 100).toFixed(2);
}
