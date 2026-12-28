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

/**
 * The guard for the v1.15.0 responsive-table work (ruling S2).
 *
 * Below `sm`, a `responsive` TableWrap hides its `<thead>` and reprints each column's name from
 * the `<td>`'s `data-label` attribute instead (see `.data-table--stack` in globals.css). A `<td>`
 * with no `data-label` does not fall back to anything -- it prints a bare value on a phone with
 * nothing beside it to say what that value is, which is the same "data with no idea what it
 * means" defect the truncation guard above exists for, just triggered by going responsive
 * instead of by going narrow.
 *
 * COUNTED AGAINST THE CELLS, not the headers. This used to be a floor -- data-label count >=
 * `<th scope="col">` count -- which was a proxy, and v1.49.0 (review F6) showed why: scoping every
 * header in the notification settings tripped it, because two of that table's columns come from one
 * `CHANNELS.map` and therefore share a single `data-label={...}` in the source while every RENDERED
 * cell has one. Counting `<td>`s is the thing ruling S2 actually says, and a loop cannot skew it.
 *
 * Still a file-level count rather than a per-table one, for the reason the fixed/minWidth guard
 * above is a grep: several pages render more than one table, and a `<td>` in a non-responsive table
 * beside a responsive one is not a defect. The bug this catches -- a responsive table added with
 * unlabelled cells -- still shows up, because those cells push the unlabelled count above zero.
 */
describe('a responsive table labels every cell (ruling S2)', () => {
  it('every <td> in a file with a responsive TableWrap carries a data-label', () => {
    const bad: string[] = [];
    for (const rel of tsxFiles('src')) {
      const source = fs.readFileSync(path.join(root, rel), 'utf8');
      const isResponsive = [...source.matchAll(/<TableWrap[^>]*>/g)].some((match) =>
        /\bresponsive\b/.test(match[0]),
      );
      if (!isResponsive) continue;

      /*
        Comments first: several files DESCRIBE their `<td>` markup in prose, and a sentence about a
        cell is not a cell. Then each opening tag whole, newlines included -- these are formatted
        one attribute per line, so a single-line match would read every multi-line cell as bare.

        A cell spanning the whole row (a disclosure, an empty state) labels nothing: there is no
        column for it to name, and the stacked layout prints it as its own line either way.
      */
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      const cells = [...code.matchAll(/<td[\s\S]*?>/g)].map((match) => match[0]);
      const unlabelled = cells.filter((cell) => !cell.includes('data-label') && !cell.includes('colSpan')).length;
      if (unlabelled > 0) bad.push(`${rel}: ${unlabelled} of ${cells.length} <td> without data-label`);
    }
    expect(bad).toEqual([]);
  });
});
