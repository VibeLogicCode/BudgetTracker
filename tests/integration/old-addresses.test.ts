import fs from 'node:fs';
import path from 'node:path';
import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match';
import { prepareDestination } from 'next/dist/shared/lib/router/utils/prepare-destination';
import { describe, it, expect } from 'vitest';
import { OLD_ADDRESSES } from '@/lib/old-addresses';

/** Every page address the app serves, route groups removed: "/bills/[id]". */
const PAGES = fs
  .readdirSync(path.join(process.cwd(), 'src/app'), { recursive: true, encoding: 'utf8' })
  .map((file) => file.replaceAll('\\', '/'))
  .filter((file) => /(^|\/)page\.tsx$/.test(file))
  .map((file) => `/${file.replace(/(^|\/)page\.tsx$/, '').replace(/\([^)]*\)\//g, '')}`);

const isPage = (pathname: string) =>
  PAGES.some((page) => new RegExp(`^${page.replace(/\[\w+\]/g, '[^/]+')}$`).test(pathname));

/** One redirect, matched and rewritten by Next's own code. Null when nothing matches. */
function hop(address: string): string | null {
  const url = new URL(address, 'http://app.test');
  for (const { source, destination } of OLD_ADDRESSES) {
    const params = getPathMatch(source, { strict: true, removeUnnamedParams: true })(url.pathname);
    if (!params) continue;
    const { parsedDestination } = prepareDestination({
      appendParamsToQuery: false,
      destination,
      params,
      query: Object.fromEntries(url.searchParams),
    });
    const query = new URLSearchParams({
      ...Object.fromEntries(url.searchParams),
      ...(parsedDestination.query as Record<string, string>),
    }).toString();
    return `${parsedDestination.pathname}${query ? `?${query}` : ''}`;
  }
  return null;
}

/** Each source as a visitor would type it. */
const VISITS = OLD_ADDRESSES.map(({ source }) => source.replace(':id', '7'));

describe('old addresses', () => {
  it.each(VISITS)('%s reaches a page in one hop', (visit) => {
    const landed = hop(visit)!;
    expect(landed).not.toBeNull();
    const { pathname } = new URL(landed, 'http://app.test');
    expect(isPage(pathname)).toBe(true);
    expect(hop(landed)).toBeNull();
  });

  it.each(VISITS)('%s keeps the query string it came with', (visit) => {
    const landed = new URL(hop(`${visit}?from=bookmark`)!, 'http://app.test');
    expect(landed.searchParams.get('from')).toBe('bookmark');
    expect(isPage(landed.pathname)).toBe(true);
    expect(hop(`${landed.pathname}${landed.search}`)).toBeNull();
  });

  it('carries the id across, and does not read "new" as one', () => {
    expect(hop('/warranties/7')).toBe('/bills/7');
    expect(hop('/warranties/new')).toBe('/bills/new?kind=warranty');
  });

  it('never redirects away from a page that exists', () => {
    const shadowed = PAGES.map((page) => page.replace(/\[\w+\]/g, '7')).filter((page) => hop(page) !== null);
    expect(shadowed).toEqual([]);
  });

  it('can tell a missing page', () => {
    expect(isPage('/warranties')).toBe(false);
    expect(isPage('/bills/7')).toBe(true);
  });
});
