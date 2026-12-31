// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { AmountCell, TableWrap } from '@/components/ui/Table';

afterEach(() => cleanup());

describe('TableWrap', () => {
  it('keeps a fixed table at its own width, so it scrolls instead of crushing its columns', () => {
    render(
      <TableWrap fixed minWidth="68rem">
        <tbody>
          <tr>
            <AmountCell className="font-semibold">$12.00</AmountCell>
          </tr>
        </tbody>
      </TableWrap>,
    );
    const table = screen.getByRole('table');
    expect(table.className).toBe('data-table data-table--fixed');
    expect(table.style.minWidth).toBe('68rem');
    expect(screen.getByText('$12.00').className).toBe('money text-right font-semibold');
  });
});
