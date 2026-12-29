import Link from 'next/link';

export interface TabItem {
  href: string;
  label: string;
  /** How much waits behind the tab. Zero shows nothing. */
  count?: number;
}

/** The views of one page. Each is an address of its own, so these are links, not ARIA tabs. */
export function Tabs({
  label,
  items,
  current,
}: {
  /** The accessible name of the set, e.g. the page's own name. */
  label: string;
  items: readonly TabItem[];
  /** The `href` of the open tab. */
  current: string;
}) {
  return (
    <nav aria-label={label}>
      <ul className="flex flex-wrap gap-x-6">
        {items.map((item) => {
          const open = item.href === current;
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                aria-current={open ? 'page' : undefined}
                className={`inline-flex min-h-11 min-w-11 items-center gap-1.5 border-b-2 py-1.5 text-md whitespace-nowrap sm:min-h-0 sm:min-w-0 ${
                  open
                    ? 'border-accent-text font-semibold text-ink'
                    : 'border-transparent font-medium text-muted hover:text-ink'
                }`}
              >
                {item.label}
                {item.count ? (
                  <>
                    {' '}
                    <b className="tabnum font-semibold text-accent-text">{item.count}</b>
                  </>
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
