'use client';

import {
  useEffect,
  useId,
  useRef,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { buttonClass } from '@/components/ui/Button';
import { Sheet } from '@/components/ui/Sheet';

/** 1040 px. The `.detail-split` grid in globals.css turns at the same width. */
const BESIDE = '(min-width: 65rem)';

function subscribe(onChange: () => void): () => void {
  if (typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(BESIDE);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

const isBeside = () => typeof window.matchMedia === 'function' && window.matchMedia(BESIDE).matches;

interface DetailPanelProps {
  title: ReactNode;
  onClose: () => void;
  /** Pinned under the body: "Saved · Undo", and the row's More menu. */
  footer?: ReactNode;
  children: ReactNode;
}

/**
 * Everything about the chosen row. Beside the list from 1040 px, where the list stays usable; a
 * full-height modal sheet below that. Put it in a `.detail-split` element, after the list, and give
 * it `key={rowId}` so focus moves in again when another row is chosen.
 */
export function DetailPanel({ open, ...props }: DetailPanelProps & { open: boolean }) {
  const beside = useSyncExternalStore(subscribe, isBeside, () => false);
  const id = useId();
  if (!open) return null;
  if (beside) return <PanelBeside {...props} />;
  return (
    <Sheet sheetId={id} title={props.title} onClose={props.onClose} footer={props.footer}>
      <div className="flex flex-col gap-3.5 p-4 sm:px-5">{props.children}</div>
    </Sheet>
  );
}

function PanelBeside({ title, onClose, footer, children }: DetailPanelProps) {
  const id = useId();
  const panel = useRef<HTMLElement | null>(null);
  // Read while rendering: by the time an effect runs, focus may already be in the panel.
  const opener = useRef<Element | null | undefined>(undefined);
  if (opener.current === undefined) opener.current = document.activeElement;

  useEffect(() => {
    const self = panel.current;
    if (!self?.contains(document.activeElement)) self?.focus({ preventScroll: true });
    return () => {
      // Only when focus went with the panel; a person who clicked elsewhere keeps their place.
      const lost = document.activeElement === null || document.activeElement === document.body;
      if (lost && opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus();
    };
  }, []);

  function onKeyDown(event: ReactKeyboardEvent) {
    // A menu open inside the panel handles its own Escape.
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    onClose();
  }

  return (
    <aside
      ref={panel}
      data-detail-panel=""
      aria-labelledby={id}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="sticky top-5 flex max-h-[calc(100dvh-2.5rem)] flex-col rounded-lg bg-rail outline-none"
    >
      <div className="flex items-baseline gap-2 px-4.5 pt-4">
        <h2 id={id} className="min-w-0 flex-1 text-lg font-semibold wrap-anywhere text-ink">
          {title}
        </h2>
        <button type="button" onClick={onClose} className={buttonClass('text', 'sm', '-mr-2 shrink-0')}>
          Close
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4.5 pb-4.5 pt-2">{children}</div>
      {footer ? <div className="border-t border-line px-3.5 py-2.5 text-sm">{footer}</div> : null}
    </aside>
  );
}
