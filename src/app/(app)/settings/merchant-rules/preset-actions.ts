'use server';

import { headers } from 'next/headers';
import { CROSS_ORIGIN_ERROR, isSameOrigin } from '@/lib/auth/csrf';
import { requireAdmin } from '@/lib/auth/session';
import { applyCanadianPackUpdate, installCanadianPack, removeCanadianPack } from '@/lib/canadian-pack';
import type { RuleActionState } from './actions';
import { revalidateRules, transactionsWord } from './revalidate';

const rulesWord = (count: number) => `${count} ${count === 1 ? 'rule' : 'rules'}`;
const renamedBack = (count: number) => (count === 0 ? '' : ` ${transactionsWord(count)} went back to the bank’s wording.`);

/** Installs the pack this version ships. A rule the household already has is never touched. */
export async function installCanadianPackAction(_prev: RuleActionState, _formData: FormData): Promise<RuleActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  await requireAdmin();
  const result = installCanadianPack();
  revalidateRules();
  const kept = result.rulesKept === 0 ? '' : ` ${rulesWord(result.rulesKept)} you already had stayed as ${result.rulesKept === 1 ? 'it was' : 'they were'}.`;
  // One of the pack's rules that the household has and turned off stays off, and says so: otherwise
  // the install reads as complete while that store is not covered.
  const off = result.rulesInertDetail.map((entry) => entry.pattern);
  const stayedOff = off.length === 0 ? '' : ` ${rulesWord(off.length)} you had turned off stayed off: ${off.join(', ')}.`;
  return { message: `Added ${rulesWord(result.rulesAdded)}.${kept}${stayedOff}` };
}

/** Removes the pack's own rows only: one the household edited is theirs, and stays. */
export async function removeCanadianPackAction(_prev: RuleActionState, _formData: FormData): Promise<RuleActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  await requireAdmin();
  const result = removeCanadianPack();
  revalidateRules();
  return { message: `Deleted ${rulesWord(result.deleted)}.${renamedBack(result.transactionsReverted)}` };
}

/** Applies the update the person has just read. A rule the new pack dropped is kept unless they ticked its removal. */
export async function applyCanadianPackUpdateAction(_prev: RuleActionState, formData: FormData): Promise<RuleActionState> {
  if (!isSameOrigin(await headers())) return { error: CROSS_ORIGIN_ERROR };
  await requireAdmin();
  const result = applyCanadianPackUpdate({ deleteRemoved: formData.get('deleteRemoved') === '1' });
  revalidateRules();
  const parts = [`${result.added} added`, `${result.changed} updated`, `${result.unchanged} unchanged`];
  if (result.skippedEdited > 0) parts.push(`${result.skippedEdited} left alone because you changed them`);
  if (result.editedAway > 0) parts.push(`${result.editedAway} not added back because you have your own`);
  if (result.removedDeleted > 0) parts.push(`${result.removedDeleted} deleted`);
  else if (result.removedOffered > 0) parts.push(`${result.removedOffered} no longer in the pack and kept`);
  return { message: `Preset rules updated to version ${result.toVersion}: ${parts.join(', ')}.${renamedBack(result.transactionsReverted)}` };
}
