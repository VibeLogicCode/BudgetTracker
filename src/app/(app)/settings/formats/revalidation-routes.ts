/**
 * Every page that lists bank file formats: all of them here, the ones in use on the import pages, and
 * the one an account uses on Accounts. Not in actions.ts: a `'use server'` file may export async
 * functions only.
 */
export const PROFILE_RENDERING_ROUTES = ['/settings/formats', '/import', '/import/wizard', '/settings/accounts'] as const;
