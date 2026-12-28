'use client';

import { useState, type ReactNode } from 'react';
import { buttonClass, type ButtonSize, type ButtonVariant } from '@/components/ui/Button';

/** A button that opens one dialog. The dialog is mounted only while it is open, so each opening starts fresh. */
export function DialogButton({
  dialog,
  variant = 'secondary',
  size = 'md',
  className = '',
  ariaLabel,
  children,
}: {
  dialog: (close: () => void) => ReactNode;
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
  /** Where the visible words repeat down a list: starts with them, then names the row. */
  ariaLabel?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" aria-haspopup="dialog" aria-label={ariaLabel} onClick={() => setOpen(true)} className={buttonClass(variant, size, className)}>
        {children}
      </button>
      {open ? dialog(() => setOpen(false)) : null}
    </>
  );
}
