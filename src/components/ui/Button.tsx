import type { ButtonHTMLAttributes } from 'react';

/** `text` is a plain accent-coloured word for a small action beside something: Undo, Close, Clear. */
export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost' | 'text';
export type ButtonSize = 'sm' | 'md' | 'lg';

/**
 * Class builder shared by <Button>, <SubmitButton> and any <Link> that needs to
 * look like a button. Exported so a link never has to re-describe the styling
 * by hand and drift from it.
 */
export function buttonClass(variant: ButtonVariant = 'primary', size: ButtonSize = 'md', extra = ''): string {
  const sizeClass = size === 'md' ? '' : `btn--${size}`;
  return ['btn', `btn--${variant}`, sizeClass, extra].filter(Boolean).join(' ');
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export function Button({ variant = 'primary', size = 'md', className = '', type = 'button', ...rest }: ButtonProps) {
  return <button type={type} className={buttonClass(variant, size, className)} {...rest} />;
}
