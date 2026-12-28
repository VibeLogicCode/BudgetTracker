export interface OldAddress {
  /** A path in Next's redirect syntax, e.g. `/warranties/:id`. */
  source: string;
  destination: string;
}

/**
 * Addresses that moved. next.config.ts turns each into a redirect, and Next carries the query string
 * over, so an old bookmark keeps its filters. First match wins: put `/x/new` above `/x/:id`.
 * Imported by next.config.ts, so this file may import nothing through the `@/` alias.
 */
export const OLD_ADDRESSES: readonly OldAddress[] = [
  { source: '/review', destination: '/transactions?review=1' },
  { source: '/settings/managers', destination: '/settings/categories' },
  { source: '/import/wizard', destination: '/import' },
  { source: '/goals/new', destination: '/budgets?tab=goals' },
  { source: '/goals', destination: '/budgets?tab=goals' },
  { source: '/warranties', destination: '/bills' },
  { source: '/warranties/new', destination: '/bills/new?kind=warranty' },
  { source: '/warranties/:id', destination: '/bills/:id' },
  { source: '/insights', destination: '/bills' },
  { source: '/insights/recurring', destination: '/bills' },
  { source: '/settings/item-types', destination: '/settings' },
];
