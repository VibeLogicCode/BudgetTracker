// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Bar } from '@/components/ui/Bar';

afterEach(cleanup);

/** The drawn parts, as `[part, width]`. */
function parts(container: HTMLElement): [string, string][] {
  return [...container.querySelectorAll<HTMLElement>('[data-part]')].map((el) => [
    el.dataset.part as string,
    el.style.width,
  ]);
}

describe('Bar', () => {
  it('fills up to the share used', () => {
    const { container } = render(<Bar value={30} max={120} />);
    expect(parts(container)).toEqual([['within', '25%']]);
  });

  it('splits at the limit once it is passed, the rest in the negative bar colour', () => {
    const { container } = render(<Bar value={200} max={150} />);
    expect(parts(container)).toEqual([
      ['within', '75%'],
      ['over', '25%'],
    ]);
    expect(container.querySelector('[data-part="over"]')?.className).toContain('bg-negative-bar');
  });

  it('is full, with nothing over, exactly at the limit', () => {
    const { container } = render(<Bar value={150} max={150} />);
    expect(parts(container)).toEqual([['within', '100%']]);
  });

  it('is all over when there was no budget, and empty for nothing or a refund', () => {
    expect(parts(render(<Bar value={40} max={0} />).container)).toEqual([['over', '100%']]);
    expect(parts(render(<Bar value={0} max={0} />).container)).toEqual([]);
    expect(parts(render(<Bar value={-12} max={100} />).container)).toEqual([]);
  });

  it('takes a tone for savings', () => {
    const { container } = render(<Bar value={1} max={2} tone="savings" />);
    expect(container.querySelector('[data-part="within"]')?.className).toContain('bg-savings');
  });

  it('is drawn thicker where it is the point of the page', () => {
    const track = (ui: React.ReactElement) => render(ui).container.firstElementChild!.className;
    expect(track(<Bar value={1} max={2} size="lg" />)).toContain('h-3');
    expect(track(<Bar value={1} max={2} />)).not.toContain('h-3');
  });

  it('is hidden from a screen reader unless it is given a name', () => {
    const { container } = render(<Bar value={1} max={2} />);
    expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
    cleanup();
    render(<Bar value={784} max={850} label="Groceries, $784 of $850" />);
    expect(screen.getByRole('img', { name: 'Groceries, $784 of $850' })).toBeTruthy();
  });
});
