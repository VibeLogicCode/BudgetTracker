import { afterEach, describe, expect, it } from 'vitest';
import { household, type Household } from '../../helpers/ledger';
import { train } from '@/lib/categorize/bayes';
import { runEngine } from '@/lib/categorize/engine';
import { tokenize } from '@/lib/categorize/normalize';
import { waitingFrom } from '@/lib/import/waiting';

let h: Household | null = null;
afterEach(() => {
  h?.t.cleanup();
  h = null;
});

/** An import row, and the purchases it added. */
function imported(house: Household, ids: number[]): number {
  const { id } = house.t.sqlite
    .prepare("insert into imports (account_id, profile_id, filename, imported_by, created_at) values (?, null, 'march.csv', ?, '2026-03-10T12:00:00.000Z') returning id")
    .get(house.account, house.alex.id) as { id: number };
  for (const txn of ids) house.t.sqlite.prepare('update transactions set import_id = ? where id = ?').run(id, txn);
  return id;
}

describe('waitingFrom', () => {
  it('counts what an import left for Review, by why, and nothing older', () => {
    h = household();
    const { alex, rule, add, category } = h;
    rule('BISTRO', 'word', 'category', { categoryId: category('Restaurants') });
    rule('GREENLEAF', 'exact', 'category', { categoryId: category('Groceries') });
    rule('FARM STAND', 'exact', 'always_ask');
    for (let i = 0; i < 6; i += 1) {
      train(tokenize('BEAN BARN'), category('Coffee'));
      train(tokenize('LAKE OUTFITTERS'), category('Shopping'));
    }
    const older = [add('FARM STAND', -900, { date: '2026-02-02' })];
    const first = [add('CORNER BISTRO', -3100), add('CORNER BISTRO', -1900), add('GREENLEAF', -8000), add('BEAN BARN', -525)];
    const second = [add('NORTH KIOSK', -700), add('FARM STAND', -1200)];
    runEngine([...older, ...first, ...second]);
    imported(h, older);
    const one = imported(h, first);
    const two = imported(h, second);

    expect(waitingFrom([one], alex)).toEqual({ new: 2, asks: 0, suggested: 1, none: 0 });
    expect(waitingFrom([one, two], alex)).toEqual({ new: 2, asks: 1, suggested: 1, none: 1 });
    expect(waitingFrom([], alex)).toEqual({ new: 0, asks: 0, suggested: 0, none: 0 });
  });
});
