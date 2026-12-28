import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CSS = fs.readFileSync(path.join(process.cwd(), 'src/app/globals.css'), 'utf8');

/**
 * Every colour is a token in globals.css. This recomputes the ratios of the pairs the app really
 * draws, in both themes, so a value cannot drift under its floor. A new pairing has to be added here.
 */
function token(name: string, theme: 'light' | 'dark', seen = new Set<string>()): string {
  // Light values live on `:root`, dark ones on `.dark`. Both blocks declare the same names, so the
  // block has to be sliced out before the lookup -- a bare search finds the light value twice.
  const start = theme === 'light' ? CSS.indexOf(':root {') : CSS.indexOf('.dark {');
  const block = CSS.slice(start, CSS.indexOf('\n}', start));
  const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(block);
  if (match === null) throw new Error(`no --${name} in the ${theme} block`);
  const value = match[1].trim();
  // A token may alias another rather than carry a hex -- in dark, the graphic fills simply track
  // their text twins (`--positive-solid: var(--positive)`), because on ink the AA-safe text
  // colours are already bright enough to work as fills. Follow the alias rather than fail to parse.
  const alias = /^var\(\s*--([\w-]+)\s*\)$/.exec(value);
  if (alias !== null) {
    if (seen.has(alias[1])) throw new Error(`--${name} aliases itself in the ${theme} block`);
    return token(alias[1], theme, new Set(seen).add(name));
  }
  if (!/^#[0-9a-fA-F]{3,8}$/.test(value)) throw new Error(`--${name} is not a flat colour: ${value}`);
  return value;
}

const channel = (c: number): number => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
};

function luminance(hex: string): number {
  const raw = hex.replace('#', '');
  const full = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** fg, bg, and what draws this pair, so a failure names the screen and not two hexes. */
type Pair = [fg: string, bg: string, where: string];

/** The grounds ordinary words sit on: the page, a card or sheet, the rail and the side panel, a raised
 *  block's body and its bar, and a field inside a block. */
const GROUNDS = ['canvas', 'surface', 'rail', 'surface-2', 'block', 'block-bar', 'block-control'];

/** WCAG 1.4.3: 4.5:1 for normal text. */
const TEXT: Pair[] = [
  ...['ink', 'muted', 'subtle', 'accent-text', 'positive', 'negative', 'warning'].flatMap((fg) =>
    GROUNDS.map((bg): Pair => [fg, bg, 'words anywhere']),
  ),
  ['ink', 'field-bg', 'a value in a field'],
  ['ink', 'accent-soft', 'a chosen row'],
  ['muted', 'accent-soft', 'small print in a chosen row'],
  ['accent-fg', 'accent', 'the filled button, the count on Transactions'],
  ['accent-fg', 'accent-hover', 'the filled button, pointed at'],
  ['canvas', 'ink', 'the bottom note'],
  ['accent-soft-fg', 'accent-soft', '.badge--accent, a filter chip'],
  ['positive-soft-fg', 'positive-soft', '.badge--green'],
  ['negative-soft-fg', 'negative-soft', '.badge--red'],
  ['warning-soft-fg', 'warning-soft', '.badge--amber, a field that needs an answer'],
  ['info-soft-fg', 'info-soft', '.badge--blue'],
  ['neutral-soft-fg', 'neutral-soft', '.badge--slate'],
];

/**
 * WCAG 1.4.11: 3:1 for the edge of a control and for a bar against its ground.
 *
 * A field or button inside a block is not here. Its approved edge is softer than 3:1; it is a filled
 * shape whose words, arrow and focus ring are checked instead, on `block-control` above and below.
 */
const NON_TEXT: Pair[] = [
  ...['field-bg', 'surface', 'canvas', 'rail'].map((bg): Pair => ['field-border', bg, 'the edge of a field or button']),
  ...GROUNDS.map((bg): Pair => ['focus', bg, 'the focus ring']),
  ...['canvas', 'surface', 'rail', 'block', 'block-bar'].flatMap((bg): Pair[] => [
    ['bar-fill', bg, 'a bar, up to its limit'],
    ['savings', bg, 'a savings bar'],
    ['negative-bar', bg, 'the part of a bar over its limit'],
  ]),
  ...['canvas', 'surface', 'block'].map((bg): Pair => ['due', bg, 'bills still due']),
];

/** A hint as strong as a value makes an empty field look filled in, so it is bounded on both sides. */
describe('placeholder text is quieter than a value, and louder than a border', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`${theme}: sits between the hairline and --subtle`, () => {
      const placeholder = ratio(token('placeholder', theme), token('field-bg', theme));
      const subtle = ratio(token('subtle', theme), token('field-bg', theme));
      expect(placeholder).toBeGreaterThan(2.5);
      expect(placeholder).toBeLessThan(subtle);
    });
  }
});

for (const theme of ['light', 'dark'] as const) {
  describe(`${theme}: text clears 4.5:1`, () => {
    it.each(TEXT)('--%s on --%s (%s)', (fg, bg) => {
      expect(ratio(token(fg, theme), token(bg, theme))).toBeGreaterThanOrEqual(4.5);
    });
  });

  describe(`${theme}: the edges of controls, focus rings and bars clear 3:1`, () => {
    it.each(NON_TEXT)('--%s on --%s (%s)', (fg, bg) => {
      expect(ratio(token(fg, theme), token(bg, theme))).toBeGreaterThanOrEqual(3);
    });
  });
}

describe('the arrow of a select', () => {
  /** It is one inline picture for both themes, so its colour is not a token. */
  const arrow = `#${/stroke='%23([0-9a-f]{6})'/.exec(CSS)?.[1]}`;

  for (const theme of ['light', 'dark'] as const) {
    it.each(['field-bg', 'surface', 'block-control'])(`${theme}: clears 3:1 on --%s`, (bg) => {
      expect(ratio(arrow, token(bg, theme))).toBeGreaterThanOrEqual(3);
    });
  }
});

/** The approved values, so a contrast fix cannot quietly become a new palette. */
describe('the palette is the approved one', () => {
  it.each([
    ['accent', '#2b57d0', '#3d67e0'],
    ['accent-text', '#2b57d0', '#9db5ff'],
    ['canvas', '#ffffff', '#11131a'],
    ['surface', '#ffffff', '#1a1d27'],
    ['rail', '#f4f5f8', '#161821'],
    ['surface-2', '#eff1f5', '#212530'],
    ['surface-3', '#dcdfe7', '#353a49'],
    ['line', '#dfe2e9', '#2b2f3c'],
    ['field-border', '#868c9c', '#6b7284'],
    ['ink', '#14171f', '#eceef4'],
    ['muted', '#555b6a', '#a6acbb'],
    ['due', '#bd7a0c', '#e0aa4c'],
    ['savings', '#3f8f63', '#62b98a'],
    ['positive', '#1f7446', '#74d0a0'],
    ['negative', '#b0242d', '#ff8d88'],
    ['negative-bar', '#c5303a', '#f0716d'],
    ['warning', '#7a4a12', '#e5b980'],
    ['warning-soft', '#f8efe0', '#33291b'],
    ['block-bar', '#e4e8f1', '#272c3c'],
    ['block', '#f1f3f8', '#1b1f2b'],
    ['block-line', '#dde1ea', '#2c3140'],
    ['block-control', '#ffffff', '#30364a'],
    ['block-control-line', '#cdd3df', '#30364a'],
  ])('--%s', (name, light, dark) => {
    expect([token(name, 'light'), token(name, 'dark')]).toEqual([light, dark]);
  });
});

/** Non-vacuity: the maths has to actually reject something, or the file guards nothing. */
describe('the ratio calculation is real', () => {
  it('scores the extremes correctly', () => {
    expect(ratio('#000000', '#ffffff')).toBeCloseTo(21, 1);
    expect(ratio('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
  });

  it('rejects a hairline as the edge of a control', () => {
    expect(ratio(token('line-strong', 'light'), token('field-bg', 'light'))).toBeLessThan(3);
  });
});
