import { describe, it, expect } from 'vitest';
import type { MerchantRuleRecord } from '@/lib/categorize/rules';
import { isMixedPurchase, isMixedStore, MIXED_STORES } from '@/lib/categorize/mixed-stores';
import { normalizeMerchant } from '@/lib/categorize/normalize';
import { purchaseAsks, rulesOfStore, storeIsSettled, storeKey, storeName, storeRuleFor } from '@/lib/categorize/stores';

let nextId = 0;
function rule(over: Partial<MerchantRuleRecord>): MerchantRuleRecord {
  nextId += 1;
  return {
    id: nextId,
    pattern: 'X',
    matchType: 'exact',
    ruleKind: 'category',
    categoryId: null,
    renameTo: null,
    createdBy: 1,
    hitCount: 0,
    lastUsedAt: null,
    createdAt: '2026-03-01T00:00:00.000Z',
    lastModifiedBy: null,
    disabledAt: null,
    packSource: null,
    packVersion: null,
    installedAt: null,
    amountMinCents: null,
    amountMaxCents: null,
    attributedUserId: null,
    corrections: 0,
    switchedFrom: null,
    decidedAt: null,
    categoryArchived: false,
    ...over,
  };
}
const rename = (pattern: string, renameTo: string, matchType: 'exact' | 'contains' | 'word' = 'contains') =>
  rule({ pattern, renameTo, matchType, ruleKind: 'rename' });
const ctxOf = (...rules: MerchantRuleRecord[]) => ({ rules });

describe('storeKey: which spellings are one store', () => {
  it('drops the order code after a star, and a rename joins the rest', () => {
    const ctx = ctxOf(rename('AMAZON', 'Amazon'), rename('AMZN MKTP', 'Amazon'));
    const keys = ['AMAZON.CA*AB1CD2EF3', 'AMAZON.CA*QW2ER3TY4', 'AMZN MKTP CA'].map((text) => storeKey(text, ctx));
    expect(keys).toEqual(['AMAZON', 'AMAZON', 'AMAZON']);
    expect(storeName('AMZN MKTP CA', ctx)).toBe('Amazon');
  });

  it('without a rename, two order codes are still one store', () => {
    const ctx = ctxOf();
    expect(storeKey('AMAZON.CA*AB1CD2EF3', ctx)).toBe('AMAZON.CA');
    expect(storeKey('AMAZON.CA*QW2ER3TY4', ctx)).toBe('AMAZON.CA');
    expect(storeName('AMAZON.CA*AB1CD2EF3', ctx)).toBe('AMAZON.CA');
  });

  it('keeps the store named after a star', () => {
    const ctx = ctxOf();
    for (const text of ['PAYFLOW *HOBBYHUT', 'SQ *BISTRO54', 'SQ *AB1CD2 CAFE', 'TST* CORNER CAFE 2', 'PAYPAL *STREAMBOX4U2', 'CORNER *SHOP4U']) {
      expect(storeKey(text, ctx), text).toBe(text);
    }
  });

  it('a masked reference is not part of an e-transfer', () => {
    const ctx = ctxOf();
    expect(storeKey('E-TRANSFER ***AB1', ctx)).toBe('E-TRANSFER');
    expect(storeKey('E-TRANSFER ***QXZ', ctx)).toBe('E-TRANSFER');
  });

  it('two stores that start the same way stay two', () => {
    const ctx = ctxOf();
    expect(storeKey('SUBWAY', ctx)).not.toBe(storeKey('SUBWAYS TRANSIT PASS', ctx));
  });

  it('is upper case and trimmed, the way a rule stores its text', () => {
    expect(storeKey('PINE BKRY', ctxOf(rename('PINE BKRY', ' Pine Street Bakery ')))).toBe('PINE STREET BAKERY');
  });

  it('an empty text is no store', () => {
    const ctx = ctxOf(rule({ pattern: '', categoryId: 3 }));
    expect(storeKey('', ctx)).toBe('');
    expect(storeRuleFor('', -100, ctx)).toBeNull();
    expect(rulesOfStore('', ctx)).toEqual([]);
    expect(storeIsSettled('', ctx)).toBe(false);
  });

  it('a text that is nothing but a star and a code keeps its text', () => {
    expect(storeKey('*AB1CD2EF3', ctxOf())).toBe('*AB1CD2EF3');
    expect(storeKey('***AB1', ctxOf())).toBe('***AB1');
  });
});

describe('the mixed stores', () => {
  const asks = (raw: string) => isMixedPurchase(normalizeMerchant(raw), normalizeMerchant(raw));

  it('knows the spellings banks print', () => {
    for (const raw of [
      'AMZN MKTP CA*RT4XY9083',
      'AMAZON.CA*AB1CD2EF3 AMAZON.CA ON',
      'WAL-MART SUPERCENTER#1042 ORILLIA ON',
      'WALMART.CA',
      'COSTCO WHOLESALE W1234',
      'REAL CDN SUPERSTORE #1520',
      'RCSS 1024',
      'GIANT TIGER #42',
      'CDN TIRE STORE #00123',
      'THE HOME DEPOT #7001',
      'HOME HARDWARE',
      "LOWE'S #3012",
      'LOWES #3012',
      'RONA',
      'CANAC',
      'PATRICK MORIN',
      'SHOPPERS DRUG MART #12',
      'LONDON DRUGS 44',
      'REXALL #1210',
      'PHARMAPRIX #55',
      'JEAN COUTU #230',
      'INTERAC E-TRANSFER SENT',
      'SEND E-TFR ***AB1',
      'E-TRANSFER ***LL9',
      'VIREMENT INTERAC',
      'PAYPAL *HOBBYHUT',
      'PAYPAL',
    ]) {
      expect(asks(raw), raw).toBe(true);
    }
  });

  it('does not take a store that only starts or ends the same way', () => {
    for (const raw of [
      "RONALD'S DINER",
      'RONA CAFE AND GRILL',
      'CORNER FLOWERS',
      'AMAZONIA GRILL',
      'COSTCUTTER',
      'CANACO TOOLS',
      'FURNITURE SUPERSTORE',
      'HOME HARDWOOD FLOORS',
      'TRANSFER STATION CAFE',
      'AMAZON PRIME',
      'COSTCO GAS W1234',
      'CANADIAN TIRE GAS BAR',
    ]) {
      expect(asks(raw), raw).toBe(false);
    }
  });

  it('covers the 17 stores, e-transfers and PayPal, and each one knows itself by name', () => {
    expect(MIXED_STORES).toHaveLength(19);
    for (const store of MIXED_STORES) expect(isMixedStore(store.name.toUpperCase()), store.name).toBe(true);
  });

  it('a spelling the household renamed to a mixed store asks too, an exception does not', () => {
    const ctx = ctxOf(rename('WMT SUPERCTR', 'Walmart'), rename('AMAZON', 'Amazon'));
    expect(purchaseAsks('WMT SUPERCTR', -100, ctx)).toBe(true);
    expect(purchaseAsks('AMAZON PRIME', -100, ctx)).toBe(false);
  });
});

describe('storeRuleFor: the one rule a person set for a store', () => {
  const amazon = rename('AMAZON', 'Amazon');

  it('a rule on the store answers for every spelling', () => {
    const set = rule({ pattern: 'AMAZON', categoryId: 7 });
    const ctx = ctxOf(amazon, rename('AMZN MKTP', 'Amazon'), set);
    expect(storeRuleFor('AMZN MKTP CA', -100, ctx)?.id).toBe(set.id);
    expect(storeRuleFor('AMAZON.CA*QW2ER3TY4', -100, ctx)?.id).toBe(set.id);
  });

  it('a rule on another spelling settles the store but never decides', () => {
    const old = rule({ pattern: 'AMAZON.CA*AB1CD2EF3', categoryId: 7 });
    const ctx = ctxOf(amazon, old);
    expect(storeRuleFor('AMAZON.CA*AB1CD2EF3', -100, ctx)?.id).toBe(old.id);
    expect(storeRuleFor('AMAZON.CA*QW2ER3TY4', -100, ctx)).toBeNull();
    expect(storeIsSettled('AMAZON', ctx)).toBe(true);
    expect(rulesOfStore('AMAZON', ctx).map((row) => row.id)).toEqual([old.id]);
  });

  it('asking wins, then an amount window, then the exact text, then the store', () => {
    const onStore = rule({ pattern: 'MAPLE INSURE', categoryId: 1 });
    const onText = rule({ pattern: 'MAPLE INSURE CO', categoryId: 2 });
    const window = rule({ pattern: 'MAPLE INSURE CO', categoryId: 3, amountMinCents: 12_000, amountMaxCents: 15_000 });
    const tighter = rule({ pattern: 'MAPLE INSURE CO', categoryId: 4, amountMinCents: 13_000, amountMaxCents: 14_000 });
    const named = rename('MAPLE INSURE CO', 'Maple Insure', 'exact');
    const decide = (cents: number, ...rules: MerchantRuleRecord[]) => storeRuleFor('MAPLE INSURE CO', cents, ctxOf(named, ...rules))?.categoryId;
    expect(decide(-13_500, onStore, onText, window, tighter)).toBe(4);
    expect(decide(-12_500, onStore, onText, window, tighter)).toBe(3);
    expect(decide(-5_000, onStore, onText, window)).toBe(2);
    expect(decide(-5_000, onStore)).toBe(1);
    const ask = rule({ pattern: 'MAPLE INSURE', ruleKind: 'always_ask' });
    expect(storeRuleFor('MAPLE INSURE CO', -13_500, ctxOf(named, onText, window, ask))?.id).toBe(ask.id);
  });

  it('a rule that is off, points at an archived category or came with a preset pack is not a person’s answer', () => {
    for (const over of [{ disabledAt: '2026-03-02' }, { categoryArchived: true }, { packSource: 'canadian-merchants' }]) {
      const ctx = ctxOf(rule({ pattern: 'PINE BAKERY', categoryId: 5, ...over }));
      expect(storeRuleFor('PINE BAKERY', -100, ctx)).toBeNull();
      expect(storeIsSettled('PINE BAKERY', ctx)).toBe(false);
    }
  });
});
