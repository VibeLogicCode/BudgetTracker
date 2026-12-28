// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DetailPanel } from '@/components/ui/DetailPanel';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.body.style.overflow = '';
});

/** jsdom has no matchMedia; without this stub the panel takes its narrow form. */
function wideScreen() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(min-width: 65rem)',
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

/** Two rows, each opening the panel, the way a list page uses it. */
function List() {
  const [row, setRow] = useState<string | null>(null);
  return (
    <>
      {['Corner Bistro', 'Bigbox Store'].map((name) => (
        <button key={name} type="button" onClick={() => setRow(name)}>
          {name}
        </button>
      ))}
      <DetailPanel key={row} open={row !== null} title={row} onClose={() => setRow(null)} footer={<span>Saved</span>}>
        <input aria-label="Note" />
      </DetailPanel>
    </>
  );
}

function openRow(name: string): HTMLElement {
  const button = screen.getByRole('button', { name });
  button.focus();
  fireEvent.click(button);
  return button;
}

describe('DetailPanel', () => {
  it('draws nothing while closed', () => {
    const { container } = render(
      <DetailPanel open={false} title="Corner Bistro" onClose={() => {}}>
        body
      </DetailPanel>,
    );
    expect(container.innerHTML).toBe('');
  });

  describe('beside the list', () => {
    it('is a named region that takes focus and leaves the page usable', () => {
      wideScreen();
      render(<List />);
      openRow('Corner Bistro');
      const panel = screen.getByRole('complementary', { name: 'Corner Bistro' });
      expect(document.activeElement).toBe(panel);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.body.style.overflow).toBe('');
      expect(panel.textContent).toContain('Saved');
    });

    it('closes by its button and by Escape, and gives focus back to the row', () => {
      wideScreen();
      render(<List />);
      const row = openRow('Corner Bistro');
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(document.activeElement).toBe(row);

      openRow('Corner Bistro');
      fireEvent.keyDown(screen.getByLabelText('Note'), { key: 'Escape' });
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(document.activeElement).toBe(row);
    });

    it('moves to the next row without handing focus back to the last one', () => {
      wideScreen();
      render(<List />);
      openRow('Corner Bistro');
      const second = openRow('Bigbox Store');
      expect(document.activeElement).toBe(screen.getByRole('complementary', { name: 'Bigbox Store' }));
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(document.activeElement).toBe(second);
    });
  });

  describe('below 1040 px', () => {
    it('is a modal sheet: named, focused, page behind locked, Escape closes', () => {
      render(<List />);
      const row = openRow('Corner Bistro');
      const sheet = screen.getByRole('dialog', { name: 'Corner Bistro' });
      expect(sheet.getAttribute('aria-modal')).toBe('true');
      expect(sheet.contains(document.activeElement)).toBe(true);
      expect(document.body.style.overflow).toBe('hidden');
      expect(sheet.textContent).toContain('Saved');
      fireEvent.keyDown(sheet, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(row);
      expect(document.body.style.overflow).toBe('');
    });
  });
});
