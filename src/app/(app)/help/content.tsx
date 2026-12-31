import type { PlaceId } from '@/lib/places';

/** What each place in the navigation is for. tests/ops/onboarding-coverage.test.ts wants a line for every one. */
export const PLACE_NOTES: readonly { id: PlaceId; note: string }[] = [
  { id: 'home', note: 'What is left to spend this month, and a short list of what needs you.' },
  { id: 'transactions', note: 'Every purchase, and what waits for you in Review. Search by store, category or amount, and open one to change it.' },
  { id: 'budget', note: 'What you plan to spend, how it is going, and what you are saving for.' },
  { id: 'bills', note: 'What is due and when, what you still owe, and warranties with their receipts.' },
  { id: 'reports', note: 'Where the money went over the months you choose, and what you have and owe.' },
  { id: 'settings', note: 'Accounts, categories, people, backups, and what the app remembers.' },
];

/** Things people look for that sit one step inside Settings. */
export const WHERE_TO_FIND: readonly { id: PlaceId; note: string; adminOnly?: true }[] = [
  { id: 'signIn', note: 'Change your password, or ask for a code from your phone at sign-in.' },
  { id: 'notifications', note: 'Choose which messages you get, and send yourself a summary.' },
  { id: 'rules', note: 'See what the app does with each store, and change it.', adminOnly: true },
  { id: 'people', note: 'Add someone, or help them when they cannot sign in.', adminOnly: true },
  { id: 'backups', note: 'Make a copy of everything, or go back to one.', adminOnly: true },
  { id: 'advanced', note: 'Bank sync, updates, and other things you rarely need.', adminOnly: true },
];

export const WORDS: readonly { word: string; means: string; everyone?: true }[] = [
  {
    word: 'Left to spend',
    means: 'Money coming in this month, less what is spent, bills still due and savings.',
  },
  { word: 'Next time', means: 'What the app does with a store from now on: file it for you, or ask you.' },
  { word: 'Suggested', means: 'What the app suggests. It counts once you accept it.' },
  {
    word: 'Transfer',
    means: 'Money moved between your own accounts, like paying a credit card. Not counted as spending.',
    everyone: true,
  },
  { word: 'Shared', means: 'Belongs to nobody in particular.', everyone: true },
  { word: 'Roll over', means: 'What a category did not spend is added to its budget next month.' },
  { word: 'Owing today', means: 'What is left on a loan: the newest balance you gave, plus interest since then, less payments since then.' },
];
