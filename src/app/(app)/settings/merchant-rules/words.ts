import { formatCents } from '@/lib/money';
import type { MatchType, RuleKind } from '@/lib/categorize/rules';
import type { KindGroup } from './lines';

/** Safe in the browser: no database behind any of it. */

/** "$125.00 – $155.00", and an open side in words: "$125.00 – " reads as a missing number. */
export function amountWords(minCents: number | null, maxCents: number | null): string | null {
  if (minCents !== null && maxCents !== null) return `${formatCents(minCents)} – ${formatCents(maxCents)}`;
  if (minCents !== null) return `${formatCents(minCents)} or more`;
  return maxCents === null ? null : `up to ${formatCents(maxCents)}`;
}

/** Cents as an amount field holds them, and '' for an open side. */
export function amountField(cents: number | null): string {
  return cents === null ? '' : (cents / 100).toFixed(2);
}

export const KIND_GROUPS: readonly { id: KindGroup; title: string; about: string }[] = [
  { id: 'text', title: 'Part of a name', about: 'One answer for every store whose bank text has these words.' },
  { id: 'amount', title: 'By amount', about: 'One store, two kinds of charge. The amount decides.' },
  { id: 'person', title: 'By person', about: 'Puts a charge on one person.' },
  { id: 'name', title: 'Names', about: 'What a store is called here, instead of the bank’s wording.' },
  { id: 'transfer', title: 'Transfers', about: 'Money between your own accounts, which is not spending.' },
  { id: 'bill', title: 'Bills', about: 'Stores you said are a bill, or are not one.' },
];

/** The kinds a person can write on this page. The two bill marks are answered on Bills & loans. */
export type WrittenKind = Exclude<RuleKind, 'recurring' | 'not_recurring'>;

export const WRITTEN_KINDS: readonly { kind: WrittenKind; label: string }[] = [
  { kind: 'category', label: 'File it under a category' },
  { kind: 'always_ask', label: 'Ask me every time' },
  { kind: 'attribution', label: 'Put it on a person' },
  { kind: 'rename', label: 'Show another name' },
  { kind: 'transfer', label: 'Count it as a transfer' },
  { kind: 'not_transfer', label: 'Never count it as a transfer' },
];

export const MATCHES: readonly { match: MatchType; label: string }[] = [
  { match: 'word', label: 'Has this as a whole word' },
  { match: 'contains', label: 'Has this anywhere in it' },
  { match: 'exact', label: 'Is exactly this' },
];

/** Two kinds can match a whole word, and two can hold an amount range; rules.ts refuses the rest. */
export const takesWholeWord = (kind: RuleKind) => kind === 'category' || kind === 'rename';
export const takesAmounts = (kind: RuleKind) => kind === 'category' || kind === 'attribution';
