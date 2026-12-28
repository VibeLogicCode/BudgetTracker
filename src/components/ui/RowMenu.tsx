'use client';

import Link from 'next/link';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { buttonClass } from '@/components/ui/Button';
import { MenuOpenIcon } from '@/components/ui/icons';

/**
 * The row kebab (spec 2026-08-23, ruling R2). A row with two or more actions collapses them
 * into one ⋯ button; a row with a single action keeps that button, because a menu of one is
 * worse than a button.
 *
 * POSITIONING IS THE WHOLE DESIGN. The menu is `position: fixed`, placed from the trigger's
 * getBoundingClientRect() at open time. It is NOT absolute, and must never become absolute:
 * every table in this app sits inside TableWrap's `overflow-x-auto`, and an absolutely
 * positioned child of an overflow container is CLIPPED at the container's edge -- the defect
 * this redesign exists to remove ("Cre...", "Spli...", "Assign to l..."). Fixed positioning
 * escapes the clip without a portal, at the price of not tracking the container as it scrolls;
 * so scroll and resize close the menu instead, which is cheaper and sturdier than repositioning
 * something the reader has already scrolled away from.
 *
 * No third-party menu library. The repo has none for this and does not gain one.
 */
const MENU_WIDTH_REM = '14rem';
const MENU_WIDTH_PX = 224;
const GAP_PX = 4;

/** One menu open at a time. Module-level because the trigger being clicked has to shut a menu
 *  belonging to a DIFFERENT row, and two table rows share no React ancestor that knows both. */
let closeOpenMenu: (() => void) | null = null;

const RowMenuContext = createContext<{ close: () => void } | null>(null);

function useRowMenuClose(): () => void {
  const context = useContext(RowMenuContext);
  return context === null ? () => {} : context.close;
}

/** 44 px tall on a phone. Exported for a menu item that has to be its own element, like Sign out. */
export const MENU_ITEM_CLASS =
  'flex w-full min-h-11 items-center rounded-sm px-3 py-2.5 text-left text-sm text-ink hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none sm:min-h-0 sm:py-1.5';

const itemClass = (danger = false) =>
  danger ? MENU_ITEM_CLASS.replace('text-ink', 'font-medium text-negative') : MENU_ITEM_CLASS;

function menuItems(root: HTMLElement | null): HTMLElement[] {
  return root === null ? [] : Array.from(root.querySelectorAll<HTMLElement>('[role="menuitem"]'));
}

/** v1.58.0 (design §3): the trigger when the whole row is the button. */
const ROW_TRIGGER_CLASS =
  'flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:-outline-offset-2 sm:px-5';

/** v1.59.0: the trigger when it is a labelled button ("Actions") rather than the kebab. */
const LABELLED_TRIGGER_CLASS = { sm: buttonClass('secondary', 'sm', 'min-h-11 sm:min-h-0'), md: buttonClass('secondary') };
/** When opening the menu is the one main action of the screen, like Add. */
const PRIMARY_TRIGGER_CLASS = buttonClass('primary');

export function RowMenu({
  label,
  row,
  trigger: triggerText,
  primary = false,
  size = 'sm',
  children,
}: {
  label: string;
  /**
   * v1.58.0 (design §3). The whole row is the button that opens the menu, in place of the ⋯ kebab.
   * `content` is phrasing content only (spans, an icon): it renders inside the <button>, and the menu renders
   * beside the button, never inside it. `describedBy` is the id of an element inside `content`, read after the label.
   * `className` replaces the row's own look.
   */
  row?: { content: ReactNode; describedBy?: string; className?: string };
  /**
   * v1.59.0. A secondary button showing this text and a chevron, in place of the ⋯ kebab. `label`
   * stays the accessible name, so it should begin with the visible text ("Actions for Household").
   */
  trigger?: ReactNode;
  /** With `trigger`: filled, for the one main action of a screen. */
  primary?: boolean;
  /** With `trigger`: `sm` in a row, `md` beside the full-size buttons of a page head. */
  size?: 'sm' | 'md';
  children: ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    closeOpenMenu = null;
    if (refocus) trigger.current?.focus();
  }, []);

  const show = () => {
    const rect = trigger.current?.getBoundingClientRect();
    if (rect === undefined) return;
    if (closeOpenMenu !== null) closeOpenMenu();
    closeOpenMenu = () => close(false);
    // Right-aligned under the trigger, then clamped inside the viewport: the kebab is the
    // last column, so a left-aligned menu would hang off the right edge.
    const left = Math.max(
      GAP_PX,
      Math.min(rect.right - MENU_WIDTH_PX, window.innerWidth - MENU_WIDTH_PX - GAP_PX),
    );
    setPosition({ top: rect.bottom + GAP_PX, left });
    setOpen(true);
  };

  // Opens upward when there is no room below -- the last row of a long table is exactly where
  // a downward menu would open off-screen.
  useLayoutEffect(() => {
    if (!open) return;
    const element = menu.current;
    const rect = trigger.current?.getBoundingClientRect();
    if (element === null || rect === undefined) return;
    const height = element.getBoundingClientRect().height;
    if (height > 0 && rect.bottom + GAP_PX + height > window.innerHeight) {
      setPosition((previous) => ({ ...previous, top: Math.max(GAP_PX, rect.top - GAP_PX - height) }));
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    menuItems(menu.current)[0]?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menu.current?.contains(target) === true || trigger.current?.contains(target) === true) return;
      close(false);
    };
    const onMove = () => {
      const held = menu.current?.contains(document.activeElement) === true;
      close(false);
      if (held) trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener('mousedown', onPointerDown);
    // Capture, because the scroll that matters is the TableWrap's own, not the window's.
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [open, close]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = menuItems(menu.current);
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key === 'Tab') {
      close(false);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(index + 1 + items.length) % items.length]?.focus();
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  return (
    // v1.12.1 (item AW / UX-8): close(TRUE). Escape already returned focus to the trigger;
    // choosing an item did not -- the menu closed, the page re-rendered and focus landed on
    // document.body, so a keyboard or screen-reader user who deactivated a member was dumped at
    // the top of the document with no announcement and a long tab back. The outside-click and
    // scroll/resize paths below deliberately KEEP close(false): stealing focus back from wherever
    // somebody just clicked is its own defect. Scroll and resize return focus to the trigger only
    // when the menu itself held it, because nobody clicked elsewhere. The success/error Notice banners are already live
    // regions, so the announcement follows for free.
    <RowMenuContext.Provider value={{ close: () => close(true) }}>
      <span className={row ? 'flex' : 'inline-flex'}>
        <button
          ref={trigger}
          type="button"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={label}
          aria-describedby={row?.describedBy}
          onClick={() => (open ? close(false) : show())}
          className={
            row
              ? (row.className ?? ROW_TRIGGER_CLASS)
              : triggerText !== undefined
                ? primary ? PRIMARY_TRIGGER_CLASS : LABELLED_TRIGGER_CLASS[size]
                : 'inline-flex h-11 w-11 items-center justify-center rounded-md text-muted hover:bg-surface-2 hover:text-ink sm:h-8 sm:w-8'
          }
        >
          {row ? (
            row.content
          ) : triggerText !== undefined ? (
            <>
              {triggerText}
              <MenuOpenIcon aria-hidden="true" className={`size-4 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`.trim()} />
            </>
          ) : (
            <span aria-hidden="true" className="text-base leading-none">
              ⋯
            </span>
          )}
        </button>
        {open ? (
          <div
            ref={menu}
            role="menu"
            aria-label={label}
            onKeyDown={onKeyDown}
            style={{ position: 'fixed', top: position.top, left: position.left, width: MENU_WIDTH_REM }}
            className="z-50 flex flex-col rounded-md border border-line bg-surface p-1 shadow-pop"
          >
            {children}
          </div>
        ) : null}
      </span>
    </RowMenuContext.Provider>
  );
}

/** Sets off what follows, e.g. Delete. The arrow keys step over it. */
export function RowMenuDivider() {
  return <div role="separator" className="my-1 border-t border-line" />;
}

export function RowMenuLink({
  href,
  danger,
  download,
  children,
}: {
  href: string;
  danger?: boolean;
  /** A file to fetch: a plain anchor, which the router neither prefetches nor navigates to. */
  download?: boolean;
  children: ReactNode;
}) {
  const close = useRowMenuClose();
  const props = { href, role: 'menuitem', tabIndex: -1, onClick: () => close(), className: itemClass(danger) };
  return download ? (
    <a {...props} download>
      {children}
    </a>
  ) : (
    <Link {...props}>{children}</Link>
  );
}

/** `title`, here and on RowMenuForm, is the item's tooltip (HeaderActions passes its buttons' own). */
export function RowMenuButton({
  onSelect,
  title,
  danger,
  children,
}: {
  onSelect: () => void;
  title?: string;
  danger?: boolean;
  children: ReactNode;
}) {
  const close = useRowMenuClose();
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      title={title}
      onClick={() => {
        close();
        onSelect();
      }}
      className={itemClass(danger)}
    >
      {children}
    </button>
  );
}

export function RowMenuForm({
  action,
  fields,
  confirm,
  title,
  children,
}: {
  action: (formData: FormData) => void | Promise<unknown>;
  fields: Record<string, string>;
  title?: string;
  /**
   * v1.12.1 (item AU / UX-6, ruling R5). When set, this sentence is put to the person before the
   * submission starts. Used by the two ROW-level destructive actions -- Remove an installment,
   * Unassign a loan -- matching the plain confirm() the receipt delete on the warranty detail page
   * already uses. The two ACCOUNT-level ones (Deactivate, Reset MFA) get the heavier inline panel
   * instead, in users-manager.tsx, because "which person" has to stay visible while you decide.
   */
  confirm?: string;
  children: ReactNode;
}) {
  const close = useRowMenuClose();
  return (
    // role="none" because a <form> sitting between role="menu" and role="menuitem" breaks the
    // parent/child relationship assistive tech relies on; the form is plumbing, not structure.
    // Closing in onSubmit (not onClick) so the submission has already started -- the same idiom
    // accounts-manager.tsx uses for its editor row, `onSubmit={() => setEditing(null)}`.
    // Wrapped so the return type matches <form>'s own `action` prop (void | Promise<void>):
    // the public `action` signature stays `Promise<unknown>` because that is the frozen
    // useActionState dispatcher contract this component is built against -- the union is wide
    // enough that any async server action already fits it, so callers must not have to narrow
    // it themselves.
    <form
      action={(formData: FormData) => {
        void action(formData);
      }}
      role="none"
      onSubmit={(event) => {
        // `window.confirm`, spelled out: the PROP is called `confirm` and shadows the global
        // inside this component, so the bare name here would be a call to a string.
        if (confirm !== undefined && !window.confirm(confirm)) {
          event.preventDefault();
          return;
        }
        close();
      }}
    >
      {Object.entries(fields).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <button type="submit" role="menuitem" tabIndex={-1} title={title} className={MENU_ITEM_CLASS}>
        {children}
      </button>
    </form>
  );
}
