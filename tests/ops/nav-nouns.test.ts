import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { PLACES } from '@/lib/places';

/**
 * One place, one name, and the name is written once, in src/lib/places.ts. This place once had five.
 * A sixth costs nothing to add and is invisible in review, so the old ones are refused here.
 */
const RETIRED = ['Back to items', 'Warranties & bills page', 'Warranties &amp; bills page', 'Create warranty', 'Contracts & Coverage', 'Contracts &amp; Coverage'];

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, found);
      continue;
    }
    if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) found.push(full.replace(/\\/g, '/'));
  }
  return found;
}

describe('one name for Bills & loans', () => {
  /** A positive control: the scan has to be looking at real files with real strings in them. */
  it('reads the app source and finds the name in use', () => {
    const files = sourceFiles('src');
    expect(files.length).toBeGreaterThan(50);
    expect(PLACES.bills.label).toBe('Bills & loans');
    expect(files.some((file) => fs.readFileSync(file, 'utf8').includes(PLACES.bills.label))).toBe(true);
  });

  /** The navigation has no wording of its own to drift. */
  it('writes no place name in the navigation itself', () => {
    const shell = withoutComments(
      ['nav.ts', 'AppShell.tsx'].map((name) => fs.readFileSync(`src/components/app-shell/${name}`, 'utf8')).join('\n'),
    );
    const written = Object.values(PLACES)
      .map((place) => place.label)
      .filter((label) => shell.includes(`'${label}'`) || shell.includes(`>${label}<`));
    expect(written).toEqual([]);
  });

  /** Comments are stripped first: a comment that explains a rename is not a signpost. */
  function withoutComments(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  }

  it('no retired name survives anywhere under src/', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles('src')) {
      const source = withoutComments(fs.readFileSync(file, 'utf8'));
      for (const retired of RETIRED) {
        source.split('\n').forEach((line, index) => {
          if (line.includes(retired)) offenders.push(`${file}:${index + 1} ${retired}`);
        });
      }
    }
    expect(offenders).toEqual([]);
  });

  /** The stripping must not swallow real code, or the guard would pass by seeing nothing. */
  it('strips comments without eating the strings it guards', () => {
    expect(withoutComments('/* Back to items */\nconst a = 1;')).not.toContain('Back to items');
    expect(withoutComments('const label = "Back to items";')).toContain('Back to items');
  });
});
