import { useId, type ReactNode } from 'react';
import { DisclosureSummary } from '@/components/ui/Disclosure';

export function Section({ title, action, id, children }: { title: string; action?: ReactNode; id?: string; children: ReactNode }) {
  const heading = useId();
  return (
    <section id={id} aria-labelledby={heading} className="flex min-w-0 scroll-mt-20 flex-col gap-2.5">
      <header className="flex min-h-9 flex-wrap items-center gap-3">
        <h2 id={heading} className="mr-auto text-lg font-bold text-ink">
          {title}
        </h2>
        {action}
      </header>
      {children}
    </section>
  );
}

/** Folds sit in one group, with a rule between them. */
export function Folds({ children }: { children: ReactNode }) {
  return <div className="divide-y divide-line border-y border-line">{children}</div>;
}

export function Fold({ title, id, children }: { title: string; id?: string; children: ReactNode }) {
  return (
    <details id={id} className="group/disclosure scroll-mt-20">
      <DisclosureSummary className="min-h-12">
        <h2 className="text-md font-semibold">{title}</h2>
      </DisclosureSummary>
      <div className="flex min-w-0 flex-col gap-7 pt-2 pb-6">{children}</div>
    </details>
  );
}

/** A named part inside a fold. */
export function Part({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const heading = useId();
  return (
    <section aria-labelledby={heading} className="flex min-w-0 flex-col gap-2">
      <header className="flex flex-wrap items-center gap-3">
        <h3 id={heading} className="mr-auto text-md font-semibold text-ink">
          {title}
        </h3>
        {action}
      </header>
      {children}
    </section>
  );
}

export function Facts({ children }: { children: ReactNode }) {
  return <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">{children}</dl>;
}

/** Nothing at all when there is nothing to say: a row of dashes answers no question. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  if (children === null || children === undefined || children === '') return null;
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="text-md break-words whitespace-pre-line text-ink">{children}</dd>
    </div>
  );
}
