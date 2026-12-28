import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAV } from '@/components/app-shell/nav';
import { PLACE_NOTES } from '@/app/(app)/help/content';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

/**
 * Two guards over whole sets rather than chosen fixtures: every EmptyState call site, and every
 * navigation entry. No expected counts, so an added one is in scope the day it lands.
 */

/** Every `.tsx` under src/, so a new call site in a new file is in scope the day it lands. */
function tsxFiles(relDir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(root, relDir), { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...tsxFiles(rel));
    else if (entry.name.endsWith('.tsx')) out.push(rel);
  }
  return out;
}

/**
 * The props region of one JSX element: from `<Name` to the `>` or `/>` that ends its
 * opening tag, tracking bracket depth and quoting so a `>` inside `action={<Link ...>}`
 * does not end the scan early.
 *
 * Reading only the opening tag is deliberate. Scanning to `</EmptyState>` instead would
 * pass an EmptyState whose *children* happen to mention `action=`, which is the failure
 * mode that makes a guard read as coverage while guarding nothing.
 */
function openingTag(source: string, start: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ')' || ch === ']') depth -= 1;
    else if (ch === '>' && depth === 0) return source.slice(start, i + 1);
  }
  return source.slice(start);
}

/**
 * file:line for every `<EmptyState` whose opening tag carries neither `action=` nor `noAction=`.
 *
 * This spec's own ruling was "because every kind has a correct action, the guard test needs no
 * allowlist" -- and it still doesn't: `noAction` (added by the 2026-08-30 one-design-language
 * plan when it converted seven hand-rolled empty boxes to this component; see EmptyState.tsx's
 * own docblock) is not an allowlist of exempt FILES, it is a second, equally explicit prop a call
 * site must opt INTO, one at a time, with a written reason `emptyStatesWithWeakNoActionReason`
 * below checks is real. An omission is still a failure here -- only a literal `action=` or
 * `noAction=` on the tag satisfies this guard, never a missing prop that merely happens not to
 * be `action`.
 */
function emptyStatesWithoutActionOrReason(): string[] {
  const offenders: string[] = [];
  for (const file of tsxFiles('src')) {
    const source = read(file);
    // The component itself declares the prop; only call sites are call sites.
    if (file.endsWith('components/ui/EmptyState.tsx')) continue;
    const pattern = /<EmptyState(?=[\s/>])/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) {
      const tag = openingTag(source, match.index);
      if (!/\baction\s*=/.test(tag) && !/\bnoAction\s*=/.test(tag)) {
        const line = source.slice(0, match.index).split('\n').length;
        offenders.push(`${file}:${line}`);
      }
    }
  }
  return offenders;
}

/**
 * file:line for every `<EmptyState` whose `noAction=` string is under 30 characters -- guards
 * against the escape hatch above rotting into a one-word rubber stamp ("n/a", "none") instead of
 * the sentence a reviewer can actually judge. 30 is not a precise number, only long enough that
 * "no action" (10 chars) and similar non-answers cannot pass while a real sentence can.
 */
function emptyStatesWithWeakNoActionReason(): string[] {
  const offenders: string[] = [];
  for (const file of tsxFiles('src')) {
    const source = read(file);
    if (file.endsWith('components/ui/EmptyState.tsx')) continue;
    const pattern = /<EmptyState(?=[\s/>])/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) {
      const tag = openingTag(source, match.index);
      const reason = /\bnoAction\s*=\s*"([^"]*)"/.exec(tag);
      if (reason && reason[1].trim().length < 30) {
        const line = source.slice(0, match.index).split('\n').length;
        offenders.push(`${file}:${line}`);
      }
    }
  }
  return offenders;
}

describe('Guard 1 (spec 2026-08-23, Component 6): every EmptyState offers an action', () => {
  it('finds the call sites at all -- an empty scan would make this guard vacuous', () => {
    let total = 0;
    for (const file of tsxFiles('src')) {
      total += (read(file).match(/<EmptyState(?=[\s/>])/g) ?? []).length;
    }
    // Deliberately a floor, not the current count: an added call site must not fail here,
    // it must fail the assertion below, with its own file:line.
    expect(total).toBeGreaterThan(3);
  });

  it('every <EmptyState call site in src/ passes action= or noAction= (2026-08-30 plan: the explicit no-action exception)', () => {
    expect(emptyStatesWithoutActionOrReason()).toEqual([]);
  });

  it('every noAction= carries a real written reason, not a rubber-stamp placeholder', () => {
    expect(emptyStatesWithWeakNoActionReason()).toEqual([]);
  });

  it('scanner correctness: the opening-tag parser catches a missing action and is not fooled by children', () => {
    // The same self-check discipline as tests/ops/balance-invariants.test.ts's synthetic
    // fixtures -- prove the parser fires before trusting it with the real tree.
    const withAction = `<EmptyState icon={Icon} title="x" action={<Link href="/a">go</Link>}>body</EmptyState>`;
    expect(/\baction\s*=/.test(openingTag(withAction, 0))).toBe(true);

    const bare = `<EmptyState icon={Icon} title="x">body</EmptyState>`;
    expect(/\baction\s*=/.test(openingTag(bare, 0))).toBe(false);
    expect(/\bnoAction\s*=/.test(openingTag(bare, 0))).toBe(false);

    // An action= belonging to a child element must NOT satisfy the parent.
    const childOnly = `<EmptyState icon={Icon} title="x"><Thing action={y} /></EmptyState>`;
    expect(/\baction\s*=/.test(openingTag(childOnly, 0))).toBe(false);

    // noAction= alone (no action=) must satisfy the "carries one or the other" guard.
    const withReason = `<EmptyState title="x" noAction="A real, specific, thirty-plus character reason." />`;
    expect(/\baction\s*=/.test(openingTag(withReason, 0))).toBe(false);
    expect(/\bnoAction\s*=/.test(openingTag(withReason, 0))).toBe(true);
  });
});

describe('Guard 2: Help says what every place in the navigation is for', () => {
  it('has one line for each, in the same order, and none for a place that is gone', () => {
    const places = NAV.map((item) => item.id).filter((id) => id !== 'help');
    expect(places.length).toBeGreaterThan(3);
    expect(PLACE_NOTES.map((line) => line.id)).toEqual(places);
  });

  it('says something real about each', () => {
    for (const { id, note } of PLACE_NOTES) expect({ id, long: note.length >= 30 }).toEqual({ id, long: true });
  });
});
