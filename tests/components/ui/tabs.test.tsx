// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { Tabs } from '@/components/ui/Tabs';

afterEach(cleanup);

const items = [
  { href: '/transactions?review=1', label: 'Review', count: 12 },
  { href: '/transactions?tab=all', label: 'All', count: 0 },
];

describe('Tabs', () => {
  it('is a named set of links, with the open one marked', () => {
    render(<Tabs label="Transactions" items={items} current="/transactions?review=1" />);
    const nav = screen.getByRole('navigation', { name: 'Transactions' });
    const links = within(nav).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual(items.map((item) => item.href));
    expect(links.map((link) => link.getAttribute('aria-current'))).toEqual(['page', null]);
  });

  it('reads the count as part of the name, and leaves out a zero', () => {
    render(<Tabs label="Transactions" items={items} current="/transactions?tab=all" />);
    expect(screen.getByRole('link', { name: 'Review 12' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'All' })).toBeTruthy();
  });

  it('gives a thumb 44 px on a phone', () => {
    render(<Tabs label="Transactions" items={items} current="" />);
    for (const link of screen.getAllByRole('link')) expect(link.className).toContain('min-h-11');
  });
});
