import type { Metadata, Viewport } from 'next';
import localFont from 'next/font/local';
import { headers } from 'next/headers';
import { ThemeScript } from '@/components/theme/theme-script';
import './globals.css';

/*
 * Libre Franklin, from files in this repository (see fonts/LICENSE.txt), so nothing is fetched from
 * outside at build or run time. Two files, each limited to the characters it holds, so the second is
 * downloaded only when a name needs it. The fallbacks are in globals.css, after both.
 */
const franklin = localFont({
  src: './fonts/libre-franklin-latin-wght-normal.woff2',
  variable: '--font-franklin',
  weight: '100 900',
  display: 'swap',
  adjustFontFallback: false,
  declarations: [
    {
      prop: 'unicode-range',
      value:
        'U+20-7E, U+A0-AC, U+AE-FF, U+131, U+152-153, U+1FA-1FB, U+22A-22D, U+2BB-2BC, U+2C6, U+2DA, U+2DC, U+300-304, U+308-30A, U+323, U+327, U+1E08-1E09, U+1E2E-1E2F, U+1E4C-1E4F, U+1EA0-1EA1, U+1EA4-1EAD, U+1EB8-1EB9, U+1EBE-1EC7, U+1ECC-1ECD, U+1ED0-1ED9, U+2009, U+200B, U+2013-2014, U+2018-201A, U+201C-201E, U+2022, U+2026, U+2032-2033, U+2039-203A, U+2044, U+20AC, U+2122, U+2212, U+2215',
    },
  ],
});

const franklinExt = localFont({
  src: './fonts/libre-franklin-latin-ext-wght-normal.woff2',
  variable: '--font-franklin-ext',
  weight: '100 900',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [
    {
      prop: 'unicode-range',
      value:
        'U+20, U+A0, U+100-130, U+132-151, U+154-17E, U+18F, U+192, U+1A0-1A1, U+1AF-1B0, U+1C4-1CC, U+1E6-1E7, U+1EA-1EB, U+1F1-1F5, U+1FA-21B, U+22A-22D, U+230-233, U+237, U+259, U+2B9-2BA, U+2BC, U+2BE-2BF, U+2C7-2CC, U+2DD, U+300-301, U+303-304, U+308-309, U+323, U+1E08-1E09, U+1E0C-1E0F, U+1E14-1E17, U+1E1C-1E1D, U+1E20-1E21, U+1E24-1E25, U+1E2A-1E2B, U+1E2E-1E2F, U+1E36-1E37, U+1E3A-1E3B, U+1E42-1E49, U+1E4C-1E53, U+1E5A-1E5B, U+1E5E-1E69, U+1E6C-1E6F, U+1E78-1E7B, U+1E80-1E85, U+1E8E-1E8F, U+1E92-1E93, U+1E97, U+1E9E, U+1EF2-1EF9, U+2020, U+20A1, U+20A3-20A4, U+20A6-20A7, U+20A9, U+20AB, U+20AD-20AE, U+20B1-20B2, U+20B4-20B5, U+20B8-20BA, U+20BC-20BD, U+2113',
    },
  ],
});

export const metadata: Metadata = {
  title: 'Budget Tracker',
  description: 'Self-hosted household budget tracker',
  // src/app/manifest.ts compiles to this exact route (Next's metadata-route convention).
  manifest: '/manifest.webmanifest',
  // Installability only (a ruling 9) — no service worker, no offline mode, no
  // install-prompt UI. iOS reads `icons.apple` for its home-screen icon rather than the
  // manifest's icons array, so it is pointed at the same generated file separately here.
  appleWebApp: {
    title: 'Budget Tracker',
    statusBarStyle: 'default',
  },
  icons: {
    apple: '/icons/apple-touch-icon.png',
    // 2026-09-15: without this the browser falls back to /favicon.ico, which this app does not
    // ship -- so every page load logged a 404 and the tab showed the browser's blank sheet. The
    // PWA icons were always here; nothing pointed the tab at one.
    icon: '/icons/icon-192.png',
  },
};

/**
 * Both themes are real, so the browser chrome should track whichever is on.
 *
 * v1.12.1 (item AY / UX-11): `viewportFit: 'cover'` is the half of the safe-area fix that lives
 * here. The manifest declares display: standalone and the root layout sets appleWebApp, so adding
 * this app to an iPhone home screen launches it chromeless -- and without viewport-fit=cover, iOS
 * letterboxes it instead of handing the app the insets. The other half is the env(safe-area-inset-*)
 * padding on the page and the phone bar in AppShell.tsx; neither half works alone.
 */
export const viewport: Viewport = {
  viewportFit: 'cover',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#11131a' },
  ],
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Reading the per-request nonce (set by src/middleware.ts) opts this route into
  // dynamic rendering, which the nonce-based CSP requires: a statically pre-rendered
  // page would ship scripts nonced at build time that could never match a fresh
  // per-request nonce in the response's Content-Security-Policy header.
  const nonce = (await headers()).get('x-nonce') ?? undefined;

  return (
    // suppressHydrationWarning: ThemeScript deliberately mutates <html>'s class and
    // color-scheme before React hydrates, so the attributes it finds will not match
    // the ones the server sent. That mismatch is the whole point — it is what stops
    // the wrong theme flashing — and it is confined to this one element.
    <html lang="en" className={`${franklin.variable} ${franklinExt.variable}`} suppressHydrationWarning>
      <head>
        <ThemeScript nonce={nonce} />
      </head>
      <body>{children}</body>
    </html>
  );
}
