'use client';

import { RowMenu, RowMenuButton, RowMenuDivider, RowMenuLink } from '@/components/ui/RowMenu';

export interface ActionMenuItem {
  label: string;
  /** Give one of `onSelect` or `href`. */
  onSelect?: () => void;
  href?: string;
  /** `href` is a file to fetch, not a page: a plain link, so nothing prefetches it. */
  download?: boolean;
  /** Takes something away for good. Drawn red, last, under a divider, wherever it was given. */
  danger?: boolean;
}

/** A labelled button that opens a short list of actions. */
export function ActionMenu({
  label,
  subject,
  primary = false,
  size = 'sm',
  items,
}: {
  label: string;
  /** What the menu acts on, read after the label: "More" for "Visa". Needed where a list repeats it. */
  subject?: string;
  /** Filled, for a screen whose one main action is this menu. */
  primary?: boolean;
  /** `md` in a page head, where the buttons beside it are that tall. */
  size?: 'sm' | 'md';
  items: readonly ActionMenuItem[];
}) {
  const safe = items.filter((item) => !item.danger);
  const danger = items.filter((item) => item.danger);
  return (
    <RowMenu label={subject ? `${label} for ${subject}` : label} trigger={label} primary={primary} size={size}>
      {safe.map(menuItem)}
      {safe.length > 0 && danger.length > 0 ? <RowMenuDivider /> : null}
      {danger.map(menuItem)}
    </RowMenu>
  );
}

function menuItem({ label, onSelect, href, download, danger }: ActionMenuItem) {
  return href !== undefined ? (
    <RowMenuLink key={label} href={href} download={download} danger={danger}>
      {label}
    </RowMenuLink>
  ) : (
    <RowMenuButton key={label} onSelect={() => onSelect?.()} danger={danger}>
      {label}
    </RowMenuButton>
  );
}
