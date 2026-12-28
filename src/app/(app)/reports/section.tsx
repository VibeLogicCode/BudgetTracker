import { useId, type ReactNode } from 'react';

/** One of the five parts of Reports: a rule, a heading and what is under it. No box round it. */
export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-3.5 border-t border-line pt-6 pb-8">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id={id} className="mr-auto text-lg font-semibold text-ink">
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export const TABLE = 'w-full border-separate border-spacing-0 text-sm';
export const TH = 'border-b border-line px-2 py-2 text-left align-bottom text-xs font-medium text-muted first:pl-0 last:pr-0';
export const TH_NUM = `${TH} text-right`;
export const TD = 'border-b border-line px-2 py-1.5 first:pl-0 last:pr-0';
export const TD_NUM = `${TD} money text-right whitespace-nowrap`;
/** A name that gives way to the figures beside it: put it on the cell, and `truncate` on the text. */
export const TD_NAME = `${TD} w-full max-w-0 min-w-28`;
export const LINK = 'flex min-h-11 min-w-0 items-center text-accent-text hover:underline sm:min-h-8';
export const NUM_LINK = 'inline-flex min-h-11 min-w-11 items-center justify-end hover:underline sm:min-h-8 sm:min-w-0';

export function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted">{children}</p>;
}

/** A few big figures in a row. */
export function Facts({ items }: { items: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="flex flex-wrap gap-x-10 gap-y-3">
      {items.map((item) => (
        <div key={item.label}>
          <dt className="text-sm text-muted">{item.label}</dt>
          <dd className="tabnum text-xl font-bold text-ink">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-03" as "Mar", with the year where a run of months needs it to be told apart. */
export function shortMonth(month: string, withYear = false): string {
  const name = SHORT_MONTHS[Number(month.slice(5, 7)) - 1] ?? month;
  return withYear ? `${name} ${month.slice(0, 4)}` : name;
}

export const NO_CATEGORY = 'No category';
export const SHARED = 'Shared';
