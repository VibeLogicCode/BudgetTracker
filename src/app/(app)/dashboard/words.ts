import { wholeDollars } from '@/lib/money';
import type { LeftToSpend } from '@/lib/left-to-spend';
import { overBy } from '../budgets/words';

/** "$1,240" or "−$1,240": Home reads in whole dollars. */
export const dollars = wholeDollars;

export interface AnswerParts {
  incomeCents: number;
  spentCents: number;
  dueCents: number;
  savingsCents: number;
  /** Negative when the month is over. */
  leftCents: number;
}

/**
 * The parts of the answer in whole dollars that still add up. Rounding each by itself can leave the
 * sum a dollar or two off the figure above it, so the income and the figure are rounded and the
 * three parts between them share the difference, the largest cents first.
 */
export function roundedParts(left: Pick<LeftToSpend, 'incomeCents' | 'spentCents' | 'dueCents' | 'savingsCents' | 'leftCents'>): AnswerParts {
  const incomeDollars = Math.round(left.incomeCents / 100);
  const leftDollars = Math.round(left.leftCents / 100);
  const parts = [left.spentCents, left.dueCents, left.savingsCents].map((cents) => ({
    dollars: Math.floor(cents / 100),
    cents: cents - Math.floor(cents / 100) * 100,
  }));
  let missing = incomeDollars - leftDollars - parts.reduce((sum, part) => sum + part.dollars, 0);
  for (const part of [...parts].sort((a, b) => b.cents - a.cents)) {
    if (missing <= 0 || part.cents === 0) break;
    part.dollars += 1;
    missing -= 1;
  }
  const [spent, due, savings] = parts.map((part) => part.dollars * 100) as [number, number, number];
  return { incomeCents: incomeDollars * 100, spentCents: spent, dueCents: due, savingsCents: savings, leftCents: leftDollars * 100 };
}

/** How far the budgeted spending is from the whole budget: the figure at the top of the Budget page. */
export function againstBudget({ spentCents, limitCents }: { spentCents: number; limitCents: number }): { over: boolean; figure: string } {
  const over = overBy(spentCents, limitCents);
  return { over: over > 0, figure: dollars(over > 0 ? over : Math.max(0, limitCents - spentCents)) };
}

const daysToGo = (days: number) => (days === 0 ? 'Today is the last day.' : `${days} ${days === 1 ? 'day' : 'days'} to go.`);

export interface AnswerWords {
  figure: string;
  after: string;
  /** Over the month: the figure is red and carries no minus sign. */
  over: boolean;
  lines: string[];
}

/** What the answer says, in words. `parts` is null while there is no income to take anything from. */
export function answerWords(left: LeftToSpend): { words: AnswerWords; parts: AnswerParts | null } {
  const finished = left.phase === 'finished';
  if (left.incomeCents <= 0) {
    return {
      words: {
        figure: dollars(left.spentCents),
        after: finished ? 'spent' : 'spent so far',
        over: false,
        lines: [finished ? 'No income came in.' : 'Left to spend shows once income arrives.'],
      },
      parts: null,
    };
  }
  const parts = roundedParts(left);
  const over = parts.leftCents < 0;
  const figure = dollars(Math.abs(parts.leftCents));
  const income = dollars(parts.incomeCents);
  if (finished) {
    return { words: { figure, after: over ? 'over' : 'left over', over, lines: [`Out of ${income} that came in.`] }, parts };
  }
  const outOf = left.incomeIsUsual
    ? `Out of ${income} coming in, ${dollars(left.receivedCents)} so far. ${daysToGo(left.daysLeft)}`
    : `Out of ${income} in so far.`;
  const covering =
    -parts.leftCents <= parts.savingsCents
      ? `Covering it takes ${figure} from this month’s savings.`
      : 'Spending and bills are more than what is coming in.';
  return { words: { figure, after: over ? 'over this month' : 'left to spend', over, lines: over ? [covering, outOf] : [outOf] }, parts };
}
