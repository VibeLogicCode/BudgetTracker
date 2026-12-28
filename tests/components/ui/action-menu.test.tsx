// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ActionMenu } from '@/components/ui/ActionMenu';

afterEach(cleanup);

const open = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const itemNames = () => within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent);

describe('ActionMenu', () => {
  it('is a button with a visible label, not an icon', () => {
    render(<ActionMenu label="More" items={[{ label: 'Edit…', onSelect: () => {} }]} />);
    const button = screen.getByRole('button', { name: 'More' });
    expect(button.textContent).toBe('More');
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('can say what it acts on, for a list of rows that each have one', () => {
    render(<ActionMenu label="More" subject="Visa" items={[{ label: 'Edit…', onSelect: () => {} }]} />);
    const button = screen.getByRole('button', { name: 'More for Visa' });
    expect(button.textContent).toBe('More');
  });

  it('is filled when it is the main action of its screen, and plain otherwise', () => {
    render(
      <>
        <ActionMenu label="Add" primary items={[{ label: 'Loan', href: '/bills/new?kind=loan' }]} />
        <ActionMenu label="More" items={[{ label: 'Edit…', onSelect: () => {} }]} />
      </>,
    );
    expect(screen.getByRole('button', { name: 'Add' }).className).toContain('btn--primary');
    expect(screen.getByRole('button', { name: 'More' }).className).toContain('btn--secondary');
  });

  it('is small in a row, and as tall as its neighbours in a page head', () => {
    render(
      <>
        <ActionMenu label="More" items={[{ label: 'Edit…', onSelect: () => {} }]} />
        <ActionMenu label="Export" size="md" items={[{ label: 'Spreadsheet', href: '/file' }]} />
      </>,
    );
    expect(screen.getByRole('button', { name: 'More' }).className).toContain('btn--sm');
    expect(screen.getByRole('button', { name: 'Export' }).className).not.toMatch(/btn--sm|min-h-0/);
  });

  it('draws a danger item last and red, under a divider, even when it was given first', () => {
    render(
      <ActionMenu
        label="More"
        items={[
          { label: 'Delete…', onSelect: () => {}, danger: true },
          { label: 'Split…', onSelect: () => {} },
          { label: 'Show all from Corner Bistro', href: '/transactions?q=corner' },
        ]}
      />,
    );
    open('More');
    expect(itemNames()).toEqual(['Split…', 'Show all from Corner Bistro', 'Delete…']);
    const menu = screen.getByRole('menu');
    const danger = within(menu).getByRole('menuitem', { name: 'Delete…' });
    expect(danger.className).toContain('text-negative');
    expect(danger.previousElementSibling?.getAttribute('role')).toBe('separator');
    expect(within(menu).getByRole('menuitem', { name: 'Split…' }).className).not.toContain('text-negative');
  });

  it('has no divider when there is nothing on one side of it', () => {
    render(<ActionMenu label="More" items={[{ label: 'Delete…', onSelect: () => {}, danger: true }]} />);
    open('More');
    expect(screen.queryByRole('separator')).toBeNull();
  });

  it('moves with the arrow keys, past the divider, and round the ends', () => {
    render(
      <ActionMenu
        label="More"
        items={[
          { label: 'Delete…', onSelect: () => {}, danger: true },
          { label: 'Edit…', onSelect: () => {} },
        ]}
      />,
    );
    open('More');
    const menu = screen.getByRole('menu');
    const [edit, del] = within(menu).getAllByRole('menuitem');
    expect(document.activeElement).toBe(edit);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(del);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(edit);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More' }));
  });

  it('runs an action once and closes', () => {
    const onSelect = vi.fn();
    render(<ActionMenu label="More" items={[{ label: 'Edit…', onSelect }]} />);
    open('More');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit…' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('renders an item with an address as a link', () => {
    render(<ActionMenu label="Add" items={[{ label: 'Import statements', href: '/import' }]} />);
    open('Add');
    expect(screen.getByRole('menuitem', { name: 'Import statements' }).getAttribute('href')).toBe('/import');
  });
});

describe('ActionMenu downloads', () => {
  it('draws a file to fetch as a plain download link', () => {
    render(<ActionMenu label="Export" items={[{ label: 'Spreadsheet', href: '/api/reports/export', download: true }]} />);
    open('Export');
    const item = within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Spreadsheet' });
    expect(item.getAttribute('href')).toBe('/api/reports/export');
    expect(item.hasAttribute('download')).toBe(true);
  });
});
