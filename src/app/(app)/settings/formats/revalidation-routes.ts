/**
 * Every page that lists bank file formats: all of them here, the ones in use on Add transactions, and
 * the one an account uses on Accounts. Not in actions.ts: a `'use server'` file may export async
 * functions only.
 */
export const PROFILE_RENDERING_ROUTES = ['/settings/formats', '/import', '/settings/accounts'] as const;
