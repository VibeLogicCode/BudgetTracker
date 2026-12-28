'use client';

import { STAGED_FILE_GONE_SENTENCE, STAGED_FILE_MISSING } from '@/lib/import/held-file';

export type Answered<T> = { ok: true; value: T } | { ok: false; error: string; gone: boolean };

const NO_ANSWER = 'The app did not answer. Try again.';

/** One request to an import route, with every way it can fail turned into a sentence. */
export async function answered<T>(request: Promise<Response>): Promise<Answered<T>> {
  try {
    const response = await request;
    const body = (await response.json()) as T & { error?: string; code?: string };
    if (response.ok) return { ok: true, value: body };
    if (body.code === STAGED_FILE_MISSING) return { ok: false, error: STAGED_FILE_GONE_SENTENCE, gone: true };
    return { ok: false, error: body.error ?? NO_ANSWER, gone: false };
  } catch {
    return { ok: false, error: NO_ANSWER, gone: false };
  }
}

export function postJson<T>(url: string, body: unknown): Promise<Answered<T>> {
  return answered<T>(fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
}
