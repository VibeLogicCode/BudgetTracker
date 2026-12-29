'use client';

import { useId, useState, type ReactNode } from 'react';
import { ExpandIcon } from '@/components/ui/icons';

/**
 * A raised group: a bar naming one store, category group or month, with its rows under it.
 * `data-block` lets globals.css give the fields, buttons and progress bars inside it their own
 * colours, so a caller uses the ordinary ones.
 */
export function Block({
  title,
  sub,
  action,
  total,
  cells,
  barClassName = 'flex items-center gap-3',
  foldable = false,
  defaultOpen = true,
  onFold,
  level = 3,
  children,
}: {
  title: ReactNode;
  /** One small line under the title. */
  sub?: ReactNode;
  /** At the right end of the bar; stays in view when folded. */
  action?: ReactNode;
  /** A figure, right-aligned before the action. */
  total?: ReactNode;
  /** Extra cells after the title, for a bar whose columns line up with its rows. */
  cells?: ReactNode;
  /** The bar's own layout. Replaces the default single line, as BlockRow's `className` does. */
  barClassName?: string;
  foldable?: boolean;
  defaultOpen?: boolean;
  /** Told each time it folds or unfolds, for rows that are fetched on opening. */
  onFold?: (open: boolean) => void;
  /** The title's heading level: 2 directly under the page title, 3 under a section heading. */
  level?: 2 | 3;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  const Heading = level === 2 ? 'h2' : 'h3';
  const shown = !foldable || open;
  const titleClass = 'block text-base font-bold text-ink';
  const subClass = 'block text-xs text-muted';

  return (
    <div role="group" aria-labelledby={`${id}-title`} data-block="" className="overflow-hidden rounded-lg bg-block">
      <div className={`min-h-12 bg-block-bar px-3.5 py-2 sm:px-4 ${barClassName}`}>
        {foldable ? (
          <Heading className="min-w-0 flex-1">
            <button
              type="button"
              aria-expanded={open}
              aria-controls={`${id}-rows`}
              onClick={() => {
                setOpen(!open);
                onFold?.(!open);
              }}
              className="group/fold flex min-h-11 w-full items-center gap-1.5 text-left sm:min-h-0"
            >
              <ExpandIcon
                aria-hidden="true"
                className={`size-4.5 shrink-0 text-muted transition-transform ${open ? 'rotate-90' : ''}`}
              />
              <span className="min-w-0">
                <span id={`${id}-title`} className={`${titleClass} underline-offset-3 group-hover/fold:underline`}>
                  {title}
                </span>
                {sub ? (
                  <>
                    {' '}
                    <span className={subClass}>{sub}</span>
                  </>
                ) : null}
              </span>
            </button>
          </Heading>
        ) : (
          <div className="min-w-0 flex-1">
            <Heading id={`${id}-title`} className={titleClass}>
              {title}
            </Heading>
            {sub ? <p className={subClass}>{sub}</p> : null}
          </div>
        )}
        {cells}
        {total !== undefined ? <span className="tabnum shrink-0 text-base font-bold text-ink">{total}</span> : null}
        {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
      </div>
      {/* Hidden, not unmounted, so a field being edited survives a fold. */}
      <div id={`${id}-rows`} hidden={!shown}>
        {children}
      </div>
    </div>
  );
}

/** One line of a Block, with a rule above every row but the first. */
export function BlockRow({
  children,
  indent = false,
  className = 'flex items-center gap-3.5',
}: {
  children: ReactNode;
  /** Lines the row up with the title of a foldable block, past its arrow. */
  indent?: boolean;
  /** The row's own layout. Replaces the default single line, so it can be a grid. */
  className?: string;
}) {
  return (
    <div
      className={`min-h-12 border-t border-block-line px-3.5 py-2 first:border-t-0 ${indent ? 'sm:pl-10 sm:pr-4' : 'sm:px-4'} ${className}`}
    >
      {children}
    </div>
  );
}
