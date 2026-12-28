// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BottomNote } from '@/components/ui/BottomNote';

afterEach(cleanup);

describe('BottomNote', () => {
  it('says what happened and offers its one action', () => {
    const undo = vi.fn();
    render(<BottomNote action={{ label: 'Undo', onSelect: undo }}>Filed as Groceries</BottomNote>);
    expect(screen.getByRole('status').textContent).toContain('Filed as Groceries');
    const button = screen.getByRole('button', { name: 'Undo' });
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(undo).toHaveBeenCalledTimes(1);
  });

  it('is announced: the live region is there before the words are', () => {
    const { rerender } = render(<BottomNote>{null}</BottomNote>);
    const region = screen.getByRole('status');
    expect(region.className).toBe('sr-only');
    rerender(<BottomNote>Filed as Groceries</BottomNote>);
    expect(screen.getByRole('status')).toBe(region);
    expect(region.className).toContain('fixed');
  });

  it('shows no action without words', () => {
    render(<BottomNote action={{ label: 'Undo', onSelect: () => {} }}>{null}</BottomNote>);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('sits above the phone bar', () => {
    render(<BottomNote>Filed</BottomNote>);
    expect(screen.getByRole('status').className).toContain('bottom-[calc(var(--tabbar-h)+0.75rem)]');
  });
});
