// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import { Pill } from '@/components/ui/Pill';

afterEach(cleanup);

/**
 * 2026-09-15, `$impeccable critique` priority issue P2: "two badge systems and an inverted heading
 * ladder", both visible on the dashboard at once.
 */
describe('one chip geometry, two vocabularies', () => {
  /**
   * `.badge--*` is hue-named because warranty status is SPECIFIED by colour (spec 10.2: active
   * neutral, expiring amber, expired red, lifetime blue) and naming those after semantic tokens
   * would lose the mapping. `Pill` is semantic because MetricCard's tones are. Both are right;
   * what was wrong is that they were also two different SHAPES -- px-2 py-0.5 against px-2.5 py-1,
   * weight 550 against font-medium -- so one screen showed two sizes of the same idea.
   */
  it('Pill renders the .badge geometry rather than re-describing it', () => {
    render(<Pill tone="neutral">Needs a category</Pill>);
    const chip = screen.getByText('Needs a category');
    expect(chip.className).toContain('badge');
    // The geometry now comes from .badge in globals.css, so the component must not carry its own.
    expect(chip.className).not.toMatch(/\bpx-2\.5\b/);
    expect(chip.className).not.toMatch(/\bpy-1\b/);
    expect(chip.className).not.toMatch(/\brounded-full\b/);
  });

  it('maps every semantic tone onto the hue class that already carries those tokens', () => {
    const map = {
      neutral: 'badge--slate',
      accent: 'badge--accent',
      positive: 'badge--green',
      warning: 'badge--amber',
      negative: 'badge--red',
    } as const;
    for (const [tone, expected] of Object.entries(map)) {
      cleanup();
      render(<Pill tone={tone as keyof typeof map}>{tone}</Pill>);
      expect(screen.getByText(tone).className).toContain(expected);
    }
  });
});
