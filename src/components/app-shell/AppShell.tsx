'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ChevronDownIcon, LogoMark, MenuIcon, SignOutIcon } from '@/components/icons';
import { useModal } from '@/components/ui/modal';
import { MENU_ITEM_CLASS, RowMenu, RowMenuLink } from '@/components/ui/RowMenu';
import { isSelfScoped, type Viewer } from '@/lib/auth/viewer';
import { PLACES } from '@/lib/places';
import { activeNavItem, bottomNav, visibleNav, type NavItem } from './nav';

export interface ShellUser extends Viewer {
  name: string;
}

/**
 * The frame round every page: a rail of places from 1024 px, a bar at the bottom of the screen below
 * that. A client component because the current place and the menus depend on the address and on
 * taps; the pages arrive as `children` and stay server-rendered.
 */
export function AppShell({
  user,
  reviewCount,
  children,
}: {
  user: ShellUser;
  reviewCount: number;
  children: React.ReactNode;
}) {
  const current = activeNavItem(usePathname());
  const selfOnly = isSelfScoped(user);
  // The household's count is not a self-only member's to see.
  const waiting = selfOnly ? 0 : reviewCount;
  const places = visibleNav(user);
  const foot = places.filter((item) => item.id === 'settings' || item.id === 'help');
  const railLink = (item: NavItem) => (
    <li key={item.id}>
      <PlaceLink item={item} current={item === current} waiting={waiting} className={ROW_LINK} />
    </li>
  );

  return (
    <div className="min-h-screen">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:text-sm focus:shadow-pop"
      >
        Skip to content
      </a>

      <aside
        data-app-chrome=""
        className="fixed inset-y-0 left-0 z-30 hidden w-56 flex-col bg-rail px-3 pb-3 pt-4.5 lg:flex"
      >
        <Link
          href={PLACES.home.href}
          aria-label="Budget Tracker home"
          className="mb-4.5 flex shrink-0 items-center gap-2.5 rounded-md px-2.5 text-md font-semibold text-ink"
        >
          <LogoMark className="size-7.5" />
          Budget Tracker
        </Link>
        <nav aria-label="Main" className="flex min-h-0 flex-1 flex-col justify-between gap-4 overflow-y-auto">
          <ul className="flex flex-col gap-0.5">{places.filter((item) => !foot.includes(item)).map(railLink)}</ul>
          {foot.length > 0 ? <ul className="flex flex-col gap-0.5">{foot.map(railLink)}</ul> : null}
        </nav>
        <div className="mt-2 shrink-0 border-t border-line pt-2">
          <AccountMenu user={user} selfOnly={selfOnly} />
        </div>
      </aside>

      <div className="app-frame flex min-h-screen flex-col lg:pl-56">
        {/* With two places there is no More on the phone bar, so the account menu gets a line here. */}
        {selfOnly ? (
          <div
            data-app-chrome=""
            className="flex justify-end pl-4 pr-[max(1rem,env(safe-area-inset-right))] pt-[env(safe-area-inset-top)] lg:hidden"
          >
            <AccountMenu user={user} selfOnly={selfOnly} />
          </div>
        ) : null}
        <main
          id="main"
          tabIndex={-1}
          className={`app-main flex-1 pb-[calc(var(--tabbar-h)+4.5rem)] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] outline-none sm:pl-[max(1.5rem,env(safe-area-inset-left))] sm:pr-[max(1.5rem,env(safe-area-inset-right))] lg:px-10 lg:pt-7 ${
            selfOnly ? 'pt-1' : 'pt-[max(1.125rem,env(safe-area-inset-top))]'
          }`}
        >
          {children}
        </main>
      </div>

      <PhoneBar user={user} current={current} waiting={waiting} />
    </div>
  );
}

const ROW_LINK = 'flex min-h-11 items-center gap-3 rounded-md px-2.5 py-2 text-md hover:bg-surface-2 lg:min-h-10';
const TAB =
  'relative flex min-h-12 w-full min-w-11 flex-col items-center justify-center gap-px px-1 text-2xs whitespace-nowrap';

/** One place, in the rail, on the phone bar or under More; `className` is its shape there. */
function PlaceLink({
  item,
  current,
  waiting,
  className,
  onNavigate,
}: {
  item: NavItem;
  current: boolean;
  waiting: number;
  className: string;
  onNavigate?: () => void;
}) {
  const count = item.id === 'transactions' && waiting > 0 ? waiting : null;
  const onBar = className === TAB;
  const tone = current
    ? onBar
      ? 'font-semibold text-accent-text'
      : 'font-bold text-ink'
    : 'font-medium text-muted hover:text-ink';
  return (
    <Link
      href={item.href}
      onClick={onNavigate}
      aria-current={current ? 'page' : undefined}
      aria-label={count !== null ? `${item.label}, ${count} to review` : undefined}
      className={`${className} ${tone}`}
    >
      <item.Icon className={`size-5 shrink-0 ${current ? 'text-accent-text [stroke-width:2.3]' : ''}`} />
      <span data-label="">{item.label}</span>
      {count !== null ? (
        <span
          className={`tabnum rounded-xs bg-accent px-1.5 font-semibold text-accent-fg ${
            onBar ? 'absolute left-[54%] top-0 text-2xs' : 'ml-auto text-xs'
          }`}
        >
          {count}
        </span>
      ) : null}
    </Link>
  );
}

function PhoneBar({ user, current, waiting }: { user: ShellUser; current: NavItem | undefined; waiting: number }) {
  const pathname = usePathname();
  const [moreOpen, setMoreOpen] = useState(false);
  const { items, more } = bottomNav(user);
  const moreCurrent = current !== undefined && more.includes(current);

  useEffect(() => setMoreOpen(false), [pathname]);

  return (
    <>
      <nav
        aria-label="Main"
        data-phone-bar=""
        data-app-chrome=""
        className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] lg:hidden"
      >
        <ul className="flex px-1.5 pb-1.5 pt-1">
          {items.map((item) => (
            <li key={item.id} className="flex-auto">
              <PlaceLink item={item} current={item === current} waiting={waiting} className={TAB} />
            </li>
          ))}
          {more.length > 0 ? (
            <li className="flex-auto">
              <button
                type="button"
                aria-haspopup="dialog"
                aria-expanded={moreOpen}
                aria-current={moreCurrent ? 'true' : undefined}
                onClick={() => setMoreOpen(true)}
                className={`${TAB} ${moreCurrent ? 'font-semibold text-accent-text' : 'font-medium text-muted'}`}
              >
                <MenuIcon className="size-5 shrink-0" />
                More
              </button>
            </li>
          ) : null}
        </ul>
      </nav>
      {moreOpen ? <MoreSheet user={user} items={more} current={current} onClose={() => setMoreOpen(false)} /> : null}
    </>
  );
}

function MoreSheet({
  user,
  items,
  current,
  onClose,
}: {
  user: ShellUser;
  items: NavItem[];
  current: NavItem | undefined;
  onClose: () => void;
}) {
  const { ref, onKeyDown } = useModal(onClose);
  return (
    <div className="fixed inset-0 z-50 flex items-end bg-black/45 lg:hidden" onClick={onClose}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="More"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
        className="w-full rounded-t-2xl bg-surface p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-pop outline-none"
      >
        <ul className="flex flex-col gap-0.5">
          {items.map((item) => (
            <li key={item.id}>
              <PlaceLink item={item} current={item === current} waiting={0} className={ROW_LINK} onNavigate={onClose} />
            </li>
          ))}
        </ul>
        <form action="/api/auth/logout" method="post" className="mt-2 border-t border-line pt-2">
          <button type="submit" className={`${ROW_LINK} w-full font-medium text-muted`}>
            <SignOutIcon className="size-5 shrink-0" />
            Sign out
            <span className="ml-auto min-w-0 truncate pl-3 text-sm font-normal">{user.name}</span>
          </button>
        </form>
      </div>
    </div>
  );
}

function AccountMenu({ user, selfOnly }: { user: ShellUser; selfOnly: boolean }) {
  return (
    <RowMenu
      label={`${user.name}, account menu`}
      row={{
        className:
          'flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-left text-sm font-medium text-muted hover:bg-surface-2 hover:text-ink',
        content: (
          <>
            <span className="min-w-0 flex-1 truncate">{user.name}</span>
            <ChevronDownIcon className="size-4 shrink-0" />
          </>
        ),
      }}
    >
      {(selfOnly ? [PLACES.signIn, PLACES.help] : [PLACES.settings]).map((entry) => (
        <RowMenuLink key={entry.href} href={entry.href}>
          {entry.label}
        </RowMenuLink>
      ))}
      {/* A native post to a route, so signing out works before the page has loaded its scripts. */}
      <form action="/api/auth/logout" method="post" role="none">
        <button type="submit" role="menuitem" tabIndex={-1} className={MENU_ITEM_CLASS}>
          Sign out
        </button>
      </form>
    </RowMenu>
  );
}
