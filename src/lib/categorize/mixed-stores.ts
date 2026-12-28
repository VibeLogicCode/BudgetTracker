import { wordBoundaryTokens } from './normalize';

/**
 * Stores that sell a bit of everything, so one category is never right for all of it. They ask on
 * every purchase until a person says what a store does next time, or has a rule of their own that
 * covers it. A preset or imported pack's rule never settles one.
 *
 * Spellings are compared by whole words, the way banks print them, so RONA never claims RONALD'S
 * and LOWES never claims FLOWERS. `whole` compares the entire text, for a name short enough to be
 * someone else's first word. `except` names a different business that only starts the same way.
 */
interface MixedStore {
  name: string;
  words: readonly string[];
  whole?: readonly string[];
  except?: readonly string[];
}

export const MIXED_STORES: readonly MixedStore[] = [
  {
    name: 'Amazon',
    words: ['AMAZON', 'AMZN', 'AMZ MKTP'],
    except: ['AMAZON PRIME', 'AMZN PRIME', 'AMAZON MUSIC', 'AMAZON WEB SERVICES'],
  },
  { name: 'Walmart', words: ['WALMART', 'WAL-MART', 'WAL MART'], except: ['WALMART MASTERCARD'] },
  { name: 'Costco', words: ['COSTCO'], except: ['COSTCO GAS', 'COSTCO GASOLINE'] },
  {
    name: 'Real Canadian Superstore',
    words: ['REAL CANADIAN SUPERSTORE', 'REAL CDN SUPERSTORE', 'RC SUPERSTORE', 'ATLANTIC SUPERSTORE', 'RCSS'],
    whole: ['SUPERSTORE'],
  },
  { name: 'Giant Tiger', words: ['GIANT TIGER'] },
  {
    name: 'Canadian Tire',
    words: ['CANADIAN TIRE', 'CDN TIRE'],
    except: ['CANADIAN TIRE GAS', 'CDN TIRE GAS', 'CANADIAN TIRE BANK', 'CANADIAN TIRE MASTERCARD'],
  },
  { name: 'Home Depot', words: ['HOME DEPOT'] },
  { name: 'Home Hardware', words: ['HOME HARDWARE'] },
  { name: "Lowe's", words: ["LOWE'S", 'LOWES'] },
  { name: 'Rona', words: [], whole: ['RONA'] },
  { name: 'Canac', words: ['CANAC'] },
  { name: 'Patrick Morin', words: [], whole: ['PATRICK MORIN'] },
  { name: 'Shoppers Drug Mart', words: ['SHOPPERS DRUG MART', 'SHOPPERSDRUGMART'] },
  { name: 'London Drugs', words: ['LONDON DRUGS'] },
  { name: 'Rexall', words: ['REXALL'] },
  { name: 'Pharmaprix', words: ['PHARMAPRIX'] },
  { name: 'Jean Coutu', words: ['JEAN COUTU'] },
  {
    // Money to a person or through a middleman: the text never says what it was for.
    name: 'E-transfer',
    words: [
      'E-TRANSFER',
      'E-TFR',
      'E-TRF',
      'E-TRNSFR',
      'ETRANSFER',
      'ETFR',
      'ETRF',
      'ETRNSFR',
      'EMAIL TRANSFER',
      'EMAIL MONEY TRANSFER',
      'VIREMENT INTERAC',
      'INTERAC VIREMENT',
    ],
  },
  { name: 'PayPal', words: ['PAYPAL'] },
];

interface Compiled {
  name: string;
  words: string[][];
  whole: Set<string>;
  except: string[][];
}

const COMPILED: readonly Compiled[] = MIXED_STORES.map((store) => ({
  name: store.name,
  words: store.words.map((text) => wordBoundaryTokens(text)),
  whole: new Set((store.whole ?? []).map((text) => wordBoundaryTokens(text).join(' '))),
  except: (store.except ?? []).map((text) => wordBoundaryTokens(text)),
}));

/** Where `needle` starts as a run of whole words in `words`, or -1. */
function runAt(words: readonly string[], needle: readonly string[]): number {
  for (let start = 0; needle.length > 0 && start + needle.length <= words.length; start += 1) {
    if (needle.every((word, offset) => words[start + offset] === word)) return start;
  }
  return -1;
}

/**
 * The mixed store a text names, or null. `false` when the text names one of the exceptions, which
 * the caller must not widen again through the store's display name.
 */
function lookUp(text: string): string | false | null {
  const words = wordBoundaryTokens(text);
  const joined = words.join(' ');
  for (const store of COMPILED) {
    if (store.except.some((needle) => runAt(words, needle) !== -1)) return false;
    if (store.whole.has(joined) || store.words.some((needle) => runAt(words, needle) !== -1)) return store.name;
  }
  return null;
}

/**
 * Is a purchase one from a mixed store? Asked of the bank's text first and of the store's key
 * second, so a spelling the household renamed to Walmart asks like any other Walmart. An exception
 * in the text settles it: Amazon Prime shares Amazon's display name and still files by its own rule.
 */
export function isMixedPurchase(normalizedMerchant: string, storeKey: string): boolean {
  const byText = lookUp(normalizedMerchant);
  if (byText === false) return false;
  return byText !== null || isMixedStore(storeKey);
}

/** Is the store itself on the list, whatever one purchase's text says? */
export function isMixedStore(storeKey: string): boolean {
  return typeof lookUp(storeKey) === 'string';
}
