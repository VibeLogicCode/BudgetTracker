/**
 * Every place in the app: its name and its address. The navigation and any sentence that says where
 * something is read it from here, so a place cannot have two names. Plain data, safe in the browser.
 */
export type PlaceId =
  | 'home'
  | 'transactions'
  | 'review'
  | 'all'
  | 'import'
  | 'budget'
  | 'goals'
  | 'bills'
  | 'loans'
  | 'warranties'
  | 'reports'
  | 'settings'
  | 'help'
  | 'signIn'
  | 'rules'
  | 'accounts'
  | 'people'
  | 'categories'
  | 'backups'
  | 'notifications'
  | 'advanced';

export interface Place {
  label: string;
  href: string;
}

export const PLACES: Readonly<Record<PlaceId, Place>> = {
  home: { label: 'Home', href: '/dashboard' },

  transactions: { label: 'Transactions', href: '/transactions' },
  review: { label: 'Review', href: '/transactions?review=1' },
  all: { label: 'All', href: '/transactions?tab=all' },
  import: { label: 'Add transactions', href: '/import' },

  budget: { label: 'Budget', href: '/budgets' },
  goals: { label: 'Goals', href: '/budgets?tab=goals' },

  bills: { label: 'Bills & loans', href: '/bills' },
  loans: { label: 'Loans', href: '/bills?tab=loans' },
  warranties: { label: 'Warranties', href: '/bills?tab=warranties' },

  reports: { label: 'Reports', href: '/reports' },

  settings: { label: 'Settings', href: '/settings' },
  signIn: { label: 'Name and password', href: '/settings/sign-in' },
  notifications: { label: 'What I am told about', href: '/settings/notifications' },
  people: { label: 'People', href: '/settings/users' },
  accounts: { label: 'Accounts', href: '/settings/accounts' },
  categories: { label: 'Categories', href: '/settings/categories' },
  rules: { label: 'Remembered rules', href: '/settings/merchant-rules' },
  backups: { label: 'Backups', href: '/settings/backups' },
  advanced: { label: 'Advanced', href: '/settings/advanced' },

  help: { label: 'Help', href: '/help' },
};
