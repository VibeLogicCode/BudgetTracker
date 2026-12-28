import { describe, it, expect } from 'vitest';
import { NAV, activeNavItem, bottomNav, visibleNav } from '@/components/app-shell/nav';
import { PLACES } from '@/lib/places';
import type { Viewer } from '@/lib/auth/viewer';

const adult: Viewer = { id: 1, role: 'member', visibility: 'household' };
const kid: Viewer = { id: 5, role: 'member', visibility: 'self' };
const admin: Viewer = { id: 1, role: 'admin', visibility: 'self' };

const labels = (items: { label: string }[]) => items.map((item) => item.label);

describe('visibleNav', () => {
  it('gives an adult the five places, then Settings and Help', () => {
    expect(labels(visibleNav(adult))).toEqual([
      'Home',
      'Transactions',
      'Budget',
      'Bills & loans',
      'Reports',
      'Settings',
      'Help',
    ]);
  });

  it('gives a self-only member Home and Transactions', () => {
    expect(labels(visibleNav(kid))).toEqual(['Home', 'Transactions']);
  });

  it('never narrows an admin, even one whose row says self', () => {
    expect(visibleNav(admin)).toEqual(NAV);
  });

  it('takes every label and address from PLACES', () => {
    for (const item of NAV) {
      expect({ label: item.label, href: item.href }).toEqual({
        label: PLACES[item.id].label,
        href: PLACES[item.id].href,
      });
    }
  });
});

describe('bottomNav', () => {
  it('puts four places on the bar and the rest under More', () => {
    const { items, more } = bottomNav(adult);
    expect(labels(items)).toEqual(['Home', 'Transactions', 'Budget', 'Bills & loans']);
    expect(labels(more)).toEqual(['Reports', 'Settings', 'Help']);
  });

  it('leaves a self-only member nothing under More', () => {
    const { items, more } = bottomNav(kid);
    expect(labels(items)).toEqual(['Home', 'Transactions']);
    expect(more).toEqual([]);
  });

  it('shows every visible place exactly once', () => {
    for (const viewer of [adult, kid, admin]) {
      const { items, more } = bottomNav(viewer);
      expect([...items, ...more]).toEqual(visibleNav(viewer));
    }
  });
});

describe('activeNavItem', () => {
  it.each([
    ['/dashboard', 'home'],
    ['/transactions', 'transactions'],
    ['/import', 'transactions'],
    ['/budgets', 'budget'],
    ['/bills/12', 'bills'],
    ['/reports', 'reports'],
    ['/settings/backups', 'settings'],
    ['/help', 'help'],
  ])('%s belongs to %s', (pathname, id) => {
    expect(activeNavItem(pathname)?.id).toBe(id);
  });

  it('matches whole path segments only', () => {
    expect(activeNavItem('/billsomething')).toBeUndefined();
  });
});
