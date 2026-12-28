import {
  BillsIcon,
  BudgetsIcon,
  DashboardIcon,
  InfoIcon,
  ReportsIcon,
  SettingsIcon,
  TransactionsIcon,
  type IconProps,
} from '@/components/icons';
import { isSelfScoped, type Viewer } from '@/lib/auth/viewer';
import { PLACES, type PlaceId } from '@/lib/places';

export interface NavItem {
  id: PlaceId;
  href: string;
  label: string;
  Icon: (props: IconProps) => React.ReactElement;
  /** Other addresses that belong to this place, so it stays marked while one of them is open. */
  also: readonly string[];
}

const place = (id: PlaceId, Icon: NavItem['Icon'], also: readonly string[] = []): NavItem => ({
  id,
  ...PLACES[id],
  Icon,
  also,
});

/** Every place in the navigation, in order. `visibleNav` narrows it to one person. */
export const NAV: readonly NavItem[] = [
  place('home', DashboardIcon),
  place('transactions', TransactionsIcon, ['/import']),
  place('budget', BudgetsIcon, ['/goals']),
  place('bills', BillsIcon, ['/warranties', '/insights']),
  place('reports', ReportsIcon),
  place('settings', SettingsIcon),
  place('help', InfoIcon),
];

/** A self-only member has two places; everything else they need is in the account menu. */
const SELF_ONLY_PLACES: readonly PlaceId[] = ['home', 'transactions'];

/** Five tabs fit a 390 px phone, and the fifth is More. */
const PHONE_BAR_PLACES = 4;

export function visibleNav(viewer: Viewer): NavItem[] {
  return isSelfScoped(viewer) ? NAV.filter((item) => SELF_ONLY_PLACES.includes(item.id)) : [...NAV];
}

/** What the phone bar shows, and what goes under its More button. */
export function bottomNav(viewer: Viewer): { items: NavItem[]; more: NavItem[] } {
  const visible = visibleNav(viewer);
  return { items: visible.slice(0, PHONE_BAR_PLACES), more: visible.slice(PHONE_BAR_PLACES) };
}

/** The place a page belongs to: `/bills/12` is Bills & loans, `/import` is Transactions. */
export function activeNavItem(pathname: string): NavItem | undefined {
  return NAV.find((item) =>
    [item.href, ...item.also].some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)),
  );
}
