import { formatCents } from '@/lib/money';

/** With a true minus, and a plus on money in when `showSign` asks for it. */
export function money(cents: number, showSign = false): string {
  return formatCents(cents, { showSign }).replace('-', '−');
}

export const SHARED = 'Shared';
export const TRANSFER_HINT = 'Moved between our accounts, so it is not counted as spending.';
/** Whatever stopped a save before the server could answer. */
export const NO_ANSWER = 'That was not saved. Check the connection and try again.';
