import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import nextConfig from '../../next.config';
import { OLD_ADDRESSES } from '@/lib/old-addresses';
import { PLACES } from '@/lib/places';

/** Pages a later part of the redesign creates. Empty once every page exists. */
const PENDING: readonly string[] = [];

const pathOf = (address: string) => address.split(/[?#]/)[0];

/** `/bills/:id` is served by `bills/[id]/page.tsx`. */
function hasPage(address: string): boolean {
  const folder = pathOf(address).replace(/:(\w+)/g, '[$1]');
  return fs.existsSync(path.join(process.cwd(), 'src/app/(app)', folder, 'page.tsx'));
}

const isPending = (address: string) =>
  PENDING.some((pending) => pathOf(address) === pending || pathOf(address).startsWith(`${pending}/`));

describe('places', () => {
  it('names each place once, by a unique address', () => {
    const hrefs = Object.values(PLACES).map((place) => place.href);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it('every address has a page', () => {
    const missing = Object.values(PLACES)
      .map((place) => place.href)
      .filter((href) => !hasPage(href) && !isPending(href));
    expect(missing).toEqual([]);
  });

  it('tells a real page from a missing one', () => {
    expect(hasPage('/transactions?review=1')).toBe(true);
    expect(hasPage('/nowhere')).toBe(false);
  });
});

describe('old addresses', () => {
  it('every destination has a page', () => {
    const missing = OLD_ADDRESSES.map((entry) => entry.destination).filter(
      (destination) => !hasPage(destination) && !isPending(destination),
    );
    expect(missing).toEqual([]);
  });

  it('no source is also a destination, so a redirect never chains or loops', () => {
    const sources = new Set(OLD_ADDRESSES.map((entry) => entry.source));
    const chained = OLD_ADDRESSES.filter((entry) => sources.has(pathOf(entry.destination)));
    expect(chained).toEqual([]);
  });

  it('lists each source once', () => {
    const sources = OLD_ADDRESSES.map((entry) => entry.source);
    expect(new Set(sources).size).toBe(sources.length);
  });

  it('sends /review to the Review tab', () => {
    expect(OLD_ADDRESSES).toContainEqual({ source: '/review', destination: PLACES.review.href });
  });

  it('sends the old column wizard to Add transactions, which reads a new bank in place', () => {
    expect(OLD_ADDRESSES).toContainEqual({ source: '/import/wizard', destination: PLACES.import.href });
  });

  it('sends the old goals pages to the Goals tab', () => {
    for (const source of ['/goals', '/goals/new']) expect(OLD_ADDRESSES).toContainEqual({ source, destination: PLACES.goals.href });
  });

  it('sends each old bills, loans and insights address to its new page', () => {
    const to = (source: string) => OLD_ADDRESSES.find((entry) => entry.source === source)?.destination;
    expect(to('/warranties')).toBe('/bills');
    expect(to('/warranties/new')).toBe('/bills/new?kind=warranty');
    expect(to('/warranties/:id')).toBe('/bills/:id');
    expect(to('/insights')).toBe('/bills');
    expect(to('/insights/recurring')).toBe('/bills');
    expect(to('/settings/item-types')).toBe('/settings');
    // First match wins, and "new" also looks like an id.
    const order = OLD_ADDRESSES.map((entry) => entry.source);
    expect(order.indexOf('/warranties/new')).toBeLessThan(order.indexOf('/warranties/:id'));
  });

  it('is what the server redirects by, and never permanently', async () => {
    const redirects = await nextConfig.redirects?.();
    expect(redirects).toEqual(OLD_ADDRESSES.map((entry) => ({ ...entry, permanent: false })));
  });
});
