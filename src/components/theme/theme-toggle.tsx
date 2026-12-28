'use client';

import { useEffect, useState } from 'react';
import { applyTheme, readStoredTheme, storeTheme, type ThemePreference } from './theme';

const OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'Device' },
];

/**
 * Light, dark, or whatever the device uses. The page already has the right colours before this
 * draws (ThemeScript); it starts at 'system' so the first render matches the server's, then reads
 * the stored choice.
 */
export function ThemeToggle() {
  const [preference, setPreference] = useState<ThemePreference>('system');

  useEffect(() => {
    setPreference(readStoredTheme());
  }, []);

  // Following the device means following it live, not just at page load.
  useEffect(() => {
    if (preference !== 'system' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyTheme('system');
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [preference]);

  function choose(next: ThemePreference) {
    setPreference(next);
    storeTheme(next);
    applyTheme(next);
  }

  return (
    <div role="group" aria-label="Light or dark" className="flex flex-wrap gap-x-6">
      {OPTIONS.map(({ value, label }) => (
        <button
          key={value}
          type="button"
          onClick={() => choose(value)}
          aria-pressed={preference === value}
          className={`inline-flex min-h-11 min-w-11 items-center border-b-2 py-1.5 text-md sm:min-h-0 sm:min-w-0 ${
            preference === value
              ? 'border-accent-text font-semibold text-ink'
              : 'border-transparent font-medium text-muted hover:text-ink'
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
