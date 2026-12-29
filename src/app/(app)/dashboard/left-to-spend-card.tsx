import Link from 'next/link';
import type { ReactNode } from 'react';
import type { LeftToSpend } from '@/lib/left-to-spend';
import { PLACES } from '@/lib/places';
import { againstBudget, answerWords, dollars, type AnswerParts } from './words';

/** Every budget line together, as the Budget page adds them up. */
export interface BudgetSum {
  spentCents: number;
  limitCents: number;
}

/**
 * Home's one answer: what is left to spend, and the parts it is made of. `budget` is null where there
 * is none; it is not one of the parts, so it has no colour in the bar.
 */
export function LeftToSpendCard({ left, budget, spentHref, showSavings }: { left: LeftToSpend; budget: BudgetSum | null; spentHref: string; showSavings: boolean }) {
  const { words, parts } = answerWords(left);
  return (
    <section aria-label="Left to spend" data-home="answer" className="min-w-0 pt-1">
      <p className={`text-xl font-medium tracking-tight sm:text-display ${words.over ? 'text-negative' : 'text-ink'}`}>
        <b className="tabnum mr-[0.12em] text-5xl sm:text-7xl leading-none font-bold tracking-tighter">{words.figure}</b>{' '}
        {words.after}
      </p>
      {parts === null ? null : <Parts parts={parts} budget={budget} finished={left.phase === 'finished'} spentHref={spentHref} showSavings={showSavings} />}
      {words.lines.map((line) => (
        <p key={line} className="mt-3 text-sm text-muted">
          {line}
        </p>
      ))}
    </section>
  );
}

type Swatch = 'spent' | 'due' | 'savings' | 'left' | 'over';

const FILL: Record<Swatch, string> = {
  spent: 'bg-accent',
  due: 'bg-due',
  savings: 'bg-savings',
  left: 'bg-canvas ring-2 ring-inset ring-accent-text',
  over: 'bg-negative-bar',
};

interface PartsProps {
  parts: AnswerParts;
  budget: BudgetSum | null;
  finished: boolean;
  spentHref: string;
  showSavings: boolean;
}

function Parts({ parts, budget, finished, spentHref, showSavings }: PartsProps) {
  const over = parts.leftCents < 0;
  const segments: { key: Swatch; cents: number }[] = [
    { key: 'spent', cents: parts.spentCents },
    { key: 'due', cents: parts.dueCents },
    { key: 'savings', cents: parts.savingsCents },
    { key: 'left', cents: parts.leftCents },
  ];
  const said = [
    `${dollars(parts.spentCents)} is spent`,
    ...(finished ? [] : [`${dollars(parts.dueCents)} is still due`]),
    ...(showSavings ? [`${dollars(parts.savingsCents)} is for savings`] : []),
  ].join(', ');
  const rest = over ? `, which is ${dollars(-parts.leftCents)} over` : ` and ${dollars(parts.leftCents)} is left`;
  return (
    <>
      <div
        role="img"
        aria-label={`Of ${dollars(parts.incomeCents)} income, ${said}${rest}`}
        className="mt-5 flex h-9.5 gap-0.5 overflow-hidden rounded-xs sm:h-11.5"
      >
        {segments
          .filter((segment) => segment.cents > 0)
          .map((segment) => (
            <span key={segment.key} data-part={segment.key} style={{ flex: `${segment.cents} 0 0` }} className={`min-w-1 last:rounded-r-xs ${FILL[segment.key]}`} />
          ))}
      </div>
      <div className="mt-2 grid text-sm text-muted sm:mt-3 sm:flex sm:flex-wrap sm:gap-x-8">
        <Part swatch="spent" label="Spent" cents={parts.spentCents} href={spentHref} />
        {finished ? null : <Part swatch="due" label="Bills still due" cents={parts.dueCents} href={PLACES.bills.href} />}
        {showSavings ? <Part swatch="savings" label="Savings" cents={parts.savingsCents} href={PLACES.goals.href} /> : null}
        <Part swatch={over ? 'over' : 'left'} label={over ? 'Over' : 'Left'} cents={Math.abs(parts.leftCents)} />
        {budget === null ? null : <BudgetPart {...againstBudget(budget)} />}
      </div>
    </>
  );
}

const ROW = 'flex min-h-11 items-center gap-2 border-b border-line sm:min-h-8 sm:border-0';
const LINK = 'underline-offset-3 hover:text-ink hover:underline';

/** Beside the parts and not one of them: no colour, and a rule before it where all fit on one line. */
function BudgetPart({ over, figure }: { over: boolean; figure: string }) {
  return (
    <Link href={PLACES.budget.href} className={`${ROW} ${LINK} xl:border-l xl:pl-8`}>
      <span>{over ? 'Over budget' : 'Under budget'}</span>{' '}
      <b className={`tabnum font-semibold max-sm:ml-auto ${over ? 'text-negative' : 'text-ink'}`}>{figure}</b>
    </Link>
  );
}

function Part({ swatch, label, cents, href }: { swatch: Swatch; label: ReactNode; cents: number; href?: string }) {
  const inner = (
    <>
      <span aria-hidden="true" className={`size-3 shrink-0 rounded-[3px] ${FILL[swatch]}`} />
      <span>{label}</span> <b className="tabnum font-semibold text-ink max-sm:ml-auto">{dollars(cents)}</b>
    </>
  );
  return href === undefined ? (
    <span className={ROW}>{inner}</span>
  ) : (
    <Link href={href} className={`${ROW} ${LINK}`}>
      {inner}
    </Link>
  );
}
