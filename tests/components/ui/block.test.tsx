// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Block, BlockRow } from '@/components/ui/Block';

afterEach(cleanup);

describe('Block', () => {
  it('is a group named by its title, with the total and the action in its bar', () => {
    render(
      <Block title="Corner Bistro" sub="3 purchases" total="$243.18" action={<button type="button">File all</button>}>
        <BlockRow>Dec 25</BlockRow>
      </Block>,
    );
    const group = screen.getByRole('group', { name: 'Corner Bistro' });
    expect(within(group).getByRole('heading', { name: 'Corner Bistro', level: 3 })).toBeTruthy();
    expect(within(group).getByText('3 purchases')).toBeTruthy();
    expect(within(group).getByText('$243.18')).toBeTruthy();
    expect(within(group).getByRole('button', { name: 'File all' })).toBeTruthy();
    expect(within(group).getByText('Dec 25')).toBeTruthy();
  });

  it('takes the heading level the page needs', () => {
    render(<Block title="Food" level={2} />);
    expect(screen.getByRole('heading', { name: 'Food', level: 2 })).toBeTruthy();
  });

  it('has no fold button unless it is foldable', () => {
    render(<Block title="January">x</Block>);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('folds and unfolds from a real button that says which it is', () => {
    render(
      <Block title="Food" sub="3 categories" foldable total="$1,179">
        <BlockRow>Groceries</BlockRow>
      </Block>,
    );
    const button = screen.getByRole('button', { name: 'Food 3 categories' });
    const body = document.getElementById(button.getAttribute('aria-controls') as string) as HTMLElement;
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(body.hidden).toBe(false);

    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(body.hidden).toBe(true);
    // Folded, not removed: a half-typed field inside is still there when it opens again.
    expect(body.textContent).toBe('Groceries');
  });

  it('starts folded when told to, and keeps its total and action in view', () => {
    render(
      <Block title="Food" foldable defaultOpen={false} total="$1,179" action={<a href="/x">All</a>}>
        <BlockRow>Groceries</BlockRow>
      </Block>,
    );
    expect(screen.getByRole('button', { name: 'Food' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('$1,179').closest('[hidden]')).toBeNull();
    expect(screen.getByRole('link', { name: 'All' })).toBeTruthy();
  });
});

describe('a Block whose bar is a grid', () => {
  it('puts its cells after the title and takes the layout given', () => {
    render(
      <Block title="Food" barClassName="grid grid-cols-3" cells={<span>$510</span>}>
        <BlockRow className="grid grid-cols-3">Groceries</BlockRow>
      </Block>,
    );
    const bar = screen.getByText('$510').parentElement as HTMLElement;
    expect(bar.className.split(/\s+/)).toEqual(expect.arrayContaining(['grid', 'grid-cols-3', 'bg-block-bar']));
    expect(bar.className.split(/\s+/)).not.toContain('flex');
    expect(bar.firstElementChild?.textContent).toBe('Food');
  });

  it('says when it folds and unfolds', () => {
    const onFold = vi.fn();
    render(<Block title="Food" foldable defaultOpen={false} onFold={onFold} />);
    fireEvent.click(screen.getByRole('button', { name: 'Food' }));
    fireEvent.click(screen.getByRole('button', { name: 'Food' }));
    expect(onFold.mock.calls).toEqual([[true], [false]]);
  });
});

describe('BlockRow', () => {
  it('lets a caller replace its layout and keeps the padding and the line', () => {
    render(
      <BlockRow className="grid grid-cols-2">
        <span>Dec 25</span>
      </BlockRow>,
    );
    const row = screen.getByText('Dec 25').parentElement as HTMLElement;
    const classes = row.className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(['grid', 'grid-cols-2', 'border-block-line']));
    expect(classes).not.toContain('flex');
  });
});
