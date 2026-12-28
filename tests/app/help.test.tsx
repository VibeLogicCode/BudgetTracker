// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import HelpPage from '@/app/(app)/help/page';
import { PLACES } from '@/lib/places';

const viewer = vi.hoisted(() => ({
  current: { id: 1, name: 'Alex', username: 'alex', role: 'admin', visibility: 'household' } as Record<string, unknown>,
}));
vi.mock('@/lib/auth/session', () => ({ requireUser: async () => viewer.current }));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

afterEach(() => {
  cleanup();
  viewer.current = { ...viewer.current, role: 'admin', visibility: 'household' };
});

async function open(over: Record<string, unknown> = {}) {
  viewer.current = { ...viewer.current, ...over };
  const { container } = render(await HelpPage());
  return { container, text: (container.textContent ?? '').replace(/\s+/g, ' ').trim() };
}

const headings = () => screen.getAllByRole('heading', { level: 2 }).map((node) => node.textContent);

describe('Help', () => {
  it('is one short page, with nothing folded away', async () => {
    const { container } = await open();
    const words = [...container.querySelectorAll('h1, h2, p, li, dt, dd')]
      .map((node) => node.textContent ?? '')
      .join(' ')
      .split(/\s+/)
      .filter(Boolean).length;
    expect(words).toBeLessThan(900);
    // A closed <details> stays closed on paper, and printing is how a person keeps a copy.
    expect(container.querySelector('details')).toBeNull();
  });

  it('holds the monthly routine, Review, Next time, undo, the places and the words', async () => {
    await open();
    expect(headings()).toEqual([
      'Once a month',
      'How Review works',
      'How Next time works',
      'Taking something back',
      'What each place is for',
      'Where to find it in Settings',
      'Words used here',
    ]);
    expect(screen.getAllByRole('term').map((node) => node.textContent)).toEqual(
      expect.arrayContaining(['Left to spend', 'Next time', 'Suggested', 'Transfer', 'Shared']),
    );
  });

  it('names a place only by its own name, linked to its own address', async () => {
    await open();
    const byHref = new Map(Object.values(PLACES).map((place) => [place.href, place.label]));
    const links = screen.getAllByRole('link');
    expect(links.length).toBeGreaterThan(10);
    for (const link of links) expect(link.textContent).toBe(byHref.get(link.getAttribute('href') ?? ''));
  });

  it('says how long Undo lasts', async () => {
    expect((await open()).text).toContain('For 15 minutes, Undo puts things back');
  });

  it('leaves out of a member’s page what only an admin can open', async () => {
    await open({ role: 'member' });
    const hrefs = screen.getAllByRole('link').map((link) => link.getAttribute('href'));
    expect(hrefs).toContain(PLACES.notifications.href);
    for (const place of [PLACES.backups, PLACES.people, PLACES.advanced, PLACES.rules]) expect(hrefs).not.toContain(place.href);
  });

  it('tells a member who sees only their own things about nothing else', async () => {
    const { text } = await open({ role: 'member', visibility: 'self' });
    expect(headings()).toEqual(['What you can do', 'Words used here']);
    const allowed = [PLACES.home.href, PLACES.transactions.href, PLACES.signIn.href];
    for (const link of screen.getAllByRole('link')) expect(allowed).toContain(link.getAttribute('href'));
    expect(text).not.toMatch(/left to spend|household|review/i);
  });
});

describe('the print stylesheet', () => {
  const css = fs.readFileSync(path.join(root, 'src/app/globals.css'), 'utf8');
  const block = css.slice(css.indexOf('@media print'));

  it('hides the rail and the phone bar, and gives their room back to the page', () => {
    expect(css).toContain('@media print');
    expect(block).toMatch(/\[data-app-chrome\][^}]*display:\s*none/);
    expect(block).toMatch(/\.app-frame[^}]*padding:\s*0/);
  });
});
