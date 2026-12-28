/**
 * Every page that shows a category's name or place in the tree. Each category action revalidates
 * them all, and its test walks this same list, so a page added here cannot be forgotten there.
 * Not in actions.ts: a `'use server'` file may export async functions only.
 */
export const CATEGORY_RENDERING_ROUTES = [
  '/settings',
  '/settings/categories',
  '/settings/merchant-rules',
  '/transactions',
  '/reports',
  '/budgets',
  '/dashboard',
] as const;
