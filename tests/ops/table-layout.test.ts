import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...tsxFiles(rel));
    else if (entry.name.endsWith('.tsx')) out.push(rel);
  }
  return out;
}

describe('a fixed table scrolls instead of crushing its columns', () => {
  /**
   * The guard for the bug v1.10.1 shipped and v1.10.3 fixed.
   *
   * `.data-table` is `width: 100%`, so a `table-layout: fixed` table can never grow past its
   * container -- which means the `overflow-x-auto` wrapper has nothing to overflow and never
   * scrolls. The browser honours the <colgroup> by shrinking every column instead. On a phone
   * that turned the transactions description into a single character, printing merchant names
   * one letter per line, while the release notes claimed narrow screens would scroll.
   *
   * `minWidth` is what makes that claim true, so `fixed` without it is the defect, not a style
   * preference. Checked by grep because the pairing is a property of every call site, and the
   * failure is invisible at the width a developer happens to have open.
   */
  it('every fixed TableWrap also passes minWidth, or nothing scrolls and columns crush instead', () => {
    const bad: string[] = [];
    for (const rel of tsxFiles('src')) {
      const source = fs.readFileSync(path.join(root, rel), 'utf8');
      // Opening tag only: `fixed` and `minWidth` are both attributes of the same element.
      for (const match of source.matchAll(/<TableWrap[^>]*>/g)) {
        const tag = match[0];
        if (!/\bfixed\b/.test(tag)) continue;
        if (!/\bminWidth=/.test(tag)) {
          bad.push(`${rel}: ${tag.trim()}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

/** 2.2.1: a row that turned into a tall card on a phone was the look before 2.0. A list is a list, a table is narrow. */
describe('no table turns into a stack of cards on a phone', () => {
  it('has nothing left of that style', () => {
    const css = fs.readFileSync(path.join(root, 'src/app/globals.css'), 'utf8');
    expect(css).not.toContain('--stack');
    const left = tsxFiles('src').filter((rel) => /data-label|cell-stack|<TableWrap[^>]*\bresponsive\b/.test(fs.readFileSync(path.join(root, rel), 'utf8')));
    expect(left).toEqual([]);
  });
});
