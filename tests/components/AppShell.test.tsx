// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { AppShell, type ShellUser } from '@/components/app-shell/AppShell';

const nav = { pathname: '/dashboard' };
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }));

afterEach(() => {
  cleanup();
  document.body.style.overflow = '';
  nav.pathname = '/dashboard';
});

const adult: ShellUser = { id: 1, name: 'Ada Lovelace', role: 'member', visibility: 'household' };
const kid: ShellUser = { id: 2, name: 'Byron', role: 'member', visibility: 'self' };

function shell(user: ShellUser = adult, reviewCount = 0) {
  const { container } = render(
    <AppShell user={user} reviewCount={reviewCount}>
      <p>content</p>
    </AppShell>,
  );
  const rail = container.querySelector('aside') as HTMLElement;
  const bar = container.querySelector('[data-phone-bar]') as HTMLElement;
  return { container, rail, bar };
}

/** What the links read as, without the count. */
const linkNames = (root: HTMLElement) =>
  within(root)
    .getAllByRole('link')
    .map((link) => link.querySelector('[data-label]')?.textContent)
    .filter(Boolean);

describe('the rail', () => {
  it('lists the five places, then Settings and Help', () => {
    const { rail } = shell();
    expect(linkNames(rail)).toEqual([
      'Home',
      'Transactions',
      'Budget',
      'Bills & loans',
      'Reports',
      'Settings',
      'Help',
    ]);
  });

  it('shows a self-only member two places', () => {
    const { rail } = shell(kid);
    expect(linkNames(rail)).toEqual(['Home', 'Transactions']);
  });

  it('marks the place the page belongs to, deeper addresses included', () => {
    nav.pathname = '/settings/backups';
    const { rail } = shell();
    const current = within(rail).getAllByRole('link', { current: 'page' });
    expect(current.map((link) => link.textContent)).toEqual(['Settings']);
  });
});

describe('the phone bar', () => {
  it('holds four places and More', () => {
    const { bar } = shell();
    expect(linkNames(bar)).toEqual(['Home', 'Transactions', 'Budget', 'Bills & loans']);
    expect(within(bar).getByRole('button', { name: 'More' })).toBeTruthy();
  });

  it('has no More for a self-only member', () => {
    const { bar } = shell(kid);
    expect(linkNames(bar)).toEqual(['Home', 'Transactions']);
    expect(within(bar).queryByRole('button')).toBeNull();
  });

  it('More opens a dialog with Reports, Settings, Help and Sign out', () => {
    const { bar } = shell();
    const more = within(bar).getByRole('button', { name: 'More' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const dialog = screen.getByRole('dialog', { name: 'More' });
    expect(linkNames(dialog)).toEqual(['Reports', 'Settings', 'Help']);
    const signOut = within(dialog).getByRole('button', { name: /^Sign out/ });
    expect(signOut.closest('form')?.getAttribute('action')).toBe('/api/auth/logout');
    expect(signOut.closest('form')?.getAttribute('method')).toBe('post');
  });

  it('Escape closes More and gives focus back to its button', () => {
    const { bar } = shell();
    const more = within(bar).getByRole('button', { name: 'More' });
    more.focus();
    fireEvent.click(more);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it('choosing a place closes More', () => {
    const { bar } = shell();
    fireEvent.click(within(bar).getByRole('button', { name: 'More' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('link', { name: 'Help' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('More is current while one of its places is open', () => {
    nav.pathname = '/reports';
    const { bar } = shell();
    expect(within(bar).getByRole('button', { name: 'More' }).getAttribute('aria-current')).toBe('true');
    expect(within(bar).queryByRole('link', { current: 'page' })).toBeNull();
  });
});

describe('the count of rows waiting', () => {
  it('sits on Transactions, in the rail and on the phone bar', () => {
    const { rail, bar } = shell(adult, 12);
    for (const root of [rail, bar]) {
      expect(within(root).getByRole('link', { name: 'Transactions, 12 to review' })).toBeTruthy();
    }
  });

  it('is absent at nothing waiting', () => {
    const { rail } = shell(adult, 0);
    expect(within(rail).getByRole('link', { name: 'Transactions' })).toBeTruthy();
  });

  it('is absent for a self-only member, whatever the count', () => {
    const { container } = shell(kid, 12);
    expect(container.textContent).not.toContain('12');
  });
});

describe('the account menu', () => {
  it('names the person and holds Settings and Sign out', () => {
    const { rail } = shell();
    const trigger = within(rail).getByRole('button', { name: 'Ada Lovelace, account menu' });
    fireEvent.click(trigger);
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual(['Settings', 'Sign out']);
    expect(items[1].closest('form')?.getAttribute('action')).toBe('/api/auth/logout');
  });

  it('is on the phone too for a self-only member, with their own sign-in page and Help', () => {
    const { container } = shell(kid);
    const triggers = within(container).getAllByRole('button', { name: 'Byron, account menu' });
    expect(triggers).toHaveLength(2);
    fireEvent.click(triggers[1]);
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual(['Name and password', 'Help', 'Sign out']);
    expect(items[0].getAttribute('href')).toBe('/settings/sign-in');
  });
});

describe('the frame', () => {
  it('has no header, no theme switch and one way past the navigation', () => {
    const { container } = shell();
    expect(container.querySelector('header')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Colour theme' })).toBeNull();
    const skip = screen.getByRole('link', { name: 'Skip to content' });
    expect(container.querySelector(skip.getAttribute('href') as string)?.tagName).toBe('MAIN');
  });

  it('keeps clear of the notch, the home indicator and the phone bar', () => {
    const { container, bar } = shell();
    expect(bar.className).toContain('pb-[env(safe-area-inset-bottom)]');
    const main = container.querySelector('main')?.className ?? '';
    expect(main).toContain('pl-[max(1rem,env(safe-area-inset-left))]');
    expect(main).toContain('pr-[max(1rem,env(safe-area-inset-right))]');
    expect(main).toContain('pt-[max(1.125rem,env(safe-area-inset-top))]');
    // --tabbar-h includes the home indicator; see globals.css.
    expect(main).toContain('pb-[calc(var(--tabbar-h)+4.5rem)]');
  });
});
