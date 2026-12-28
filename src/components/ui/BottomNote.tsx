import type { ReactNode } from 'react';

/**
 * The one line that says what just happened, with its Undo: above the phone bar, or near the foot of
 * the window on a desktop. Keep it mounted and pass `null` for nothing to say: a screen reader
 * announces words that appear in a live region, not a region that arrives with its words.
 */
export function BottomNote({
  children,
  action,
}: {
  children: ReactNode;
  action?: { label: string; onSelect: () => void };
}) {
  const shown = children !== null && children !== undefined && children !== false && children !== '';
  return (
    <div
      role="status"
      className={
        shown
          ? 'fixed bottom-[calc(var(--tabbar-h)+0.75rem)] left-1/2 z-30 flex w-max max-w-[calc(100%-1.25rem)] -translate-x-1/2 items-center gap-3.5 rounded-lg bg-ink py-1.5 pl-4 pr-2 text-sm text-canvas shadow-pop max-sm:w-full max-sm:justify-between lg:left-[calc(50%+7rem)] print:hidden'
          : 'sr-only'
      }
    >
      {shown ? (
        <>
          <span className="min-w-0 py-1">{children}</span>
          {action ? (
            <button
              type="button"
              onClick={action.onSelect}
              className="min-h-11 shrink-0 rounded-sm bg-canvas/20 px-3 py-1.5 font-semibold hover:bg-canvas/30 focus-visible:outline-canvas sm:min-h-0"
            >
              {action.label}
            </button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
