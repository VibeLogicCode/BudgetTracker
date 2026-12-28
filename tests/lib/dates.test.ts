import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  DATE_FORMATS,
  addDaysIso,
  addMonths,
  addMonthsClamped,
  currentMonth,
  dayLabel,
  daysBetweenIso,
  isDateFormat,
  isIsoDate,
  isMonthKey,
  localDateOf,
  localDateTimeOf,
  localHour,
  localWeekday,
  monthEnd,
  monthLabel,
  monthOf,
  monthRange,
  monthStart,
  monthsBetween,
  parseDateString,
  resolveEffectiveMonth,
  spanLabel,
  todayIso,
  wholeMonthsUntil,
} from '@/lib/dates';

describe('parseDateString', () => {
  it('parses every supported format', () => {
    expect(parseDateString('03/14/2026', 'MM/DD/YYYY')).toBe('2026-03-14');
    expect(parseDateString('14/03/2026', 'DD/MM/YYYY')).toBe('2026-03-14');
    expect(parseDateString('2026-03-14', 'YYYY-MM-DD')).toBe('2026-03-14');
    expect(parseDateString('2026/03/14', 'YYYY/MM/DD')).toBe('2026-03-14');
    expect(parseDateString('03/14/26', 'MM/DD/YY')).toBe('2026-03-14');
    expect(parseDateString('14/03/26', 'DD/MM/YY')).toBe('2026-03-14');
    expect(parseDateString('14-Mar-2026', 'DD-MMM-YYYY')).toBe('2026-03-14');
    expect(parseDateString('Mar 14, 2026', 'MMM DD, YYYY')).toBe('2026-03-14');
    expect(parseDateString('26-May-26', 'DD-MMM-YY')).toBe('2026-05-26');
    expect(parseDateString('2026-03-14 09:30', 'YYYY-MM-DD HH:mm')).toBe('2026-03-14');
  });

  it('parses D/DD MMM YYYY (space-separated) under the existing DD-MMM-YYYY format', () => {
    // The DD-MMM-YYYY regex already accepts a space as the separator and 1-2 digit days
    // (src/lib/import/presets.ts documents the same fact for
    // the Amex Canada preset's real "02 Mar 2026" export), so 'D MMM YYYY' / 'DD MMM YYYY'
    // need no separate format literal — this is that coverage made explicit.
    expect(parseDateString('2 Mar 2026', 'DD-MMM-YYYY')).toBe('2026-03-02');
    expect(parseDateString('02 Mar 2026', 'DD-MMM-YYYY')).toBe('2026-03-02');
    expect(parseDateString('14 Mar 2026', 'DD-MMM-YYYY')).toBe('2026-03-14');
  });

  it('parses DD-MMM-YY (Excel-rewritten two-digit-year dates)', () => {
    expect(parseDateString('26-May-26', 'DD-MMM-YY')).toBe('2026-05-26');
    expect(parseDateString('2-Jan-08', 'DD-MMM-YY')).toBe('2008-01-02');
    expect(parseDateString('14 Mar 26', 'DD-MMM-YY')).toBe('2026-03-14');
  });

  it('pivots two-digit years the same way for DD-MMM-YY as MM/DD/YY: 00-69 -> 2000-2069, 70-99 -> 1900-1999', () => {
    // Both two-digit-year formats share one pivot rule (documented next to buildIso's
    // callers in dates.ts). Test both sides of the 69/70 boundary for each format.
    expect(parseDateString('01-Jan-69', 'DD-MMM-YY')).toBe('2069-01-01');
    expect(parseDateString('01-Jan-70', 'DD-MMM-YY')).toBe('1970-01-01');
    expect(parseDateString('01/01/69', 'MM/DD/YY')).toBe('2069-01-01');
    expect(parseDateString('01/01/70', 'MM/DD/YY')).toBe('1970-01-01');
  });

  it('parses YYYY-MM-DD HH:mm by taking the date and ignoring the time (banks emit this)', () => {
    expect(parseDateString('2026-03-14 09:30', 'YYYY-MM-DD HH:mm')).toBe('2026-03-14');
    expect(parseDateString('2026-12-31 23:59', 'YYYY-MM-DD HH:mm')).toBe('2026-12-31');
    expect(parseDateString('2026-03-14 9:05', 'YYYY-MM-DD HH:mm')).toBe('2026-03-14');
    // Rejects a bare date (no time) and a malformed time under this specific format —
    // callers who have a bare YYYY-MM-DD column should keep using that format instead.
    expect(parseDateString('2026-03-14', 'YYYY-MM-DD HH:mm')).toBeNull();
    expect(parseDateString('2026-03-14 09', 'YYYY-MM-DD HH:mm')).toBeNull();
  });

  it('tolerates padding and single-digit components', () => {
    expect(parseDateString(' 3/4/2026 ', 'MM/DD/YYYY')).toBe('2026-03-04');
    expect(parseDateString('2026-3-4', 'YYYY-MM-DD')).toBe('2026-03-04');
  });

  it('rejects impossible calendar dates instead of rolling them over', () => {
    expect(parseDateString('02/30/2026', 'MM/DD/YYYY')).toBeNull();
    expect(parseDateString('13/01/2026', 'MM/DD/YYYY')).toBeNull();
    expect(parseDateString('00/01/2026', 'MM/DD/YYYY')).toBeNull();
  });

  it('accepts a real leap day and rejects a fake one', () => {
    expect(parseDateString('02/29/2024', 'MM/DD/YYYY')).toBe('2024-02-29');
    expect(parseDateString('02/29/2026', 'MM/DD/YYYY')).toBeNull();
  });

  it('returns null for blank, garbage, or unknown formats', () => {
    expect(parseDateString('', 'MM/DD/YYYY')).toBeNull();
    expect(parseDateString('not a date', 'MM/DD/YYYY')).toBeNull();
    expect(parseDateString('2026-03-14', 'NOPE/FORMAT')).toBeNull();
  });

  it('never mutates its input into a different timezone day', () => {
    // The parser is pure string math; no Date construction in local time.
    expect(parseDateString('01/01/2026', 'MM/DD/YYYY')).toBe('2026-01-01');
    expect(parseDateString('12/31/2026', 'MM/DD/YYYY')).toBe('2026-12-31');
  });

  it('exposes the format list used by the mapping wizard', () => {
    expect(DATE_FORMATS).toContain('MM/DD/YYYY');
    // 'DD-MMM-YY' and 'YYYY-MM-DD HH:mm' were added to the original 7 formats;
    // 'YYYYMMDD' was added in v1.13.0 Task 9 for the BMO (UNVERIFIED) preset and OFX;
    // 'DD/MM/YY' so a day-first file with two-digit years can be read, and asked about.
    expect(DATE_FORMATS).toHaveLength(11);
    expect(DATE_FORMATS).toContain('DD-MMM-YY');
    expect(DATE_FORMATS).toContain('YYYY-MM-DD HH:mm');
    expect(DATE_FORMATS).toContain('YYYYMMDD');
    expect(isDateFormat('MM/DD/YYYY')).toBe(true);
    expect(isDateFormat('DD-MMM-YY')).toBe(true);
    expect(isDateFormat('YYYY-MM-DD HH:mm')).toBe(true);
    expect(isDateFormat('YYYYMMDD')).toBe(true);
    expect(isDateFormat('MM-DD-YYYY')).toBe(false);
  });

  it('parses YYYYMMDD (v1.13.0 Task 9: OFX DTPOSTED / BMO preset), rejecting a short string', () => {
    expect(parseDateString('20260803', 'YYYYMMDD')).toBe('2026-08-03');
    expect(parseDateString('2026080', 'YYYYMMDD')).toBeNull();
  });
});

describe('month arithmetic', () => {
  it('validates shapes', () => {
    expect(isIsoDate('2026-03-14')).toBe(true);
    expect(isIsoDate('2026-13-01')).toBe(false);
    expect(isIsoDate('2026-3-1')).toBe(false);
    expect(isMonthKey('2026-03')).toBe(true);
    expect(isMonthKey('2026-3')).toBe(false);
    expect(isMonthKey('2026-13')).toBe(false);
  });

  it('extracts, bounds and shifts months', () => {
    expect(monthOf('2026-03-14')).toBe('2026-03');
    expect(monthStart('2026-03')).toBe('2026-03-01');
    expect(monthEnd('2026-03')).toBe('2026-03-31');
    expect(monthEnd('2026-02')).toBe('2026-02-28');
    expect(monthEnd('2024-02')).toBe('2024-02-29');
    expect(monthEnd('2026-04')).toBe('2026-04-30');
    expect(addMonths('2026-03', 1)).toBe('2026-04');
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2026-01', -1)).toBe('2025-12');
    expect(addMonths('2026-01', -13)).toBe('2024-12');
    expect(addMonths('2026-03', 0)).toBe('2026-03');
  });

  it('counts months between keys', () => {
    expect(monthsBetween('2026-01', '2026-01')).toBe(0);
    expect(monthsBetween('2026-01', '2026-04')).toBe(3);
    expect(monthsBetween('2026-04', '2026-01')).toBe(-3);
    expect(monthsBetween('2025-11', '2026-02')).toBe(3);
  });

  it('builds inclusive month ranges', () => {
    expect(monthRange('2026-01', '2026-04')).toEqual(['2026-01', '2026-02', '2026-03', '2026-04']);
    expect(monthRange('2026-01', '2026-01')).toEqual(['2026-01']);
    expect(monthRange('2026-04', '2026-01')).toEqual([]);
  });

  it('computes whole months until a target date with a floor of 1', () => {
    expect(wholeMonthsUntil('2026-08-15', '2026-12-01')).toBe(4);
    expect(wholeMonthsUntil('2026-08-15', '2026-09-01')).toBe(1);
    expect(wholeMonthsUntil('2026-08-15', '2026-08-31')).toBe(1);
    expect(wholeMonthsUntil('2026-08-15', '2026-01-01')).toBe(1);
  });
});

describe('timezone-aware today', () => {
  it('uses the configured zone, not the process zone', () => {
    // 2026-03-15T02:30Z is still 2026-03-14 in Toronto (UTC-4 in March).
    const instant = new Date('2026-03-15T02:30:00.000Z');
    expect(todayIso(instant, 'America/Toronto')).toBe('2026-03-14');
    expect(todayIso(instant, 'UTC')).toBe('2026-03-15');
    expect(currentMonth(new Date('2026-04-01T02:30:00.000Z'), 'America/Toronto')).toBe('2026-03');
    expect(currentMonth(new Date('2026-04-01T02:30:00.000Z'), 'UTC')).toBe('2026-04');
  });
});

describe('resolveEffectiveMonth', () => {
  it('picks the newest candidate at or before the viewed month', () => {
    expect(resolveEffectiveMonth(['2026-01', '2026-05', '2026-03'], '2026-04')).toBe('2026-03');
    expect(resolveEffectiveMonth(['2026-01', '2026-04'], '2026-04')).toBe('2026-04');
  });

  it('returns null when every candidate is in the future', () => {
    expect(resolveEffectiveMonth(['2026-05', '2026-06'], '2026-04')).toBeNull();
    expect(resolveEffectiveMonth([], '2026-04')).toBeNull();
  });
});

describe('addMonthsClamped (spec §3.6)', () => {
  // The eight worked examples from the spec, verbatim.
  it.each([
    ['2026-01-31', 1, '2026-02-28'],
    ['2024-01-31', 1, '2024-02-29'],
    ['2024-02-29', 12, '2025-02-28'],
    ['2026-03-31', 1, '2026-04-30'],
    ['2026-08-31', 6, '2027-02-28'],
    ['2026-01-31', 12, '2027-01-31'],
    ['2026-08-16', 24, '2028-08-16'],
    ['2026-12-31', 1, '2027-01-31'],
  ])('%s + %i months = %s', (from, months, expected) => {
    expect(addMonthsClamped(from, months)).toBe(expected);
  });

  it('differs from Date.prototype.setMonth, which overflows (the regression this rule prevents)', () => {
    const overflowed = new Date(Date.UTC(2026, 0, 31));
    overflowed.setUTCMonth(overflowed.getUTCMonth() + 1);
    expect(overflowed.toISOString().slice(0, 10)).toBe('2026-03-03');
    expect(addMonthsClamped('2026-01-31', 1)).toBe('2026-02-28');
  });

  it('handles negative deltas (used for the 20-year suggestion floor)', () => {
    expect(addMonthsClamped('2026-08-16', -240)).toBe('2006-08-16');
    expect(addMonthsClamped('2026-01-15', -1)).toBe('2025-12-15');
  });

  it('never returns an invalid calendar date across 1–120 months from every day of 2024–2027', () => {
    for (let year = 2024; year <= 2027; year += 1) {
      for (let month = 1; month <= 12; month += 1) {
        for (let day = 1; day <= 31; day += 1) {
          const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
          if (!isIsoDate(iso)) continue;
          for (let months = 1; months <= 120; months += 1) {
            expect(isIsoDate(addMonthsClamped(iso, months)), `${iso} + ${months}`).toBe(true);
          }
        }
      }
    }
  });
});

describe('addDaysIso / daysBetweenIso', () => {
  it('crosses month, year and leap boundaries without a Date object', () => {
    expect(addDaysIso('2026-08-16', 60)).toBe('2026-10-15');
    expect(addDaysIso('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDaysIso('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDaysIso('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDaysIso('2026-01-01', -1)).toBe('2025-12-31');
    expect(addDaysIso('2026-08-16', 0)).toBe('2026-08-16');
  });

  it('round-trips against daysBetweenIso', () => {
    expect(daysBetweenIso('2026-08-16', '2026-10-15')).toBe(60);
    expect(daysBetweenIso('2026-08-16', '2026-08-16')).toBe(0);
    expect(daysBetweenIso('2026-08-16', '2026-08-15')).toBe(-1);
    expect(daysBetweenIso('2024-02-28', '2024-03-01')).toBe(2);
  });
});

describe('monthLabel', () => {
  it('spells out a month key for headings', () => {
    expect(monthLabel('2026-08')).toBe('August 2026');
    expect(monthLabel('2026-01')).toBe('January 2026');
    expect(monthLabel('2025-12')).toBe('December 2025');
  });

  it('never shifts the month the way a synthesised Date would', () => {
    // '2026-03-01T00:00Z' is still February in Toronto; a lookup table cannot slip.
    expect(monthLabel('2026-03')).toBe('March 2026');
  });

  it('hands back anything that is not a month key untouched', () => {
    expect(monthLabel('')).toBe('');
    expect(monthLabel('2026-13')).toBe('2026-13');
    expect(monthLabel('2026-08-16')).toBe('2026-08-16');
  });
});

describe('client-graph boundary', () => {
  it('never imports from @/lib/env, which pulls in node:fs/path/crypto and breaks the client webpack build', () => {
    // src/lib/dates.ts is reachable from client components (budgets-client.tsx,
    // new-warranty-client.tsx). @/lib/env statically imports node builtins for its
    // SECRET_KEY-file resolution, and tree-shaking happens AFTER module resolution — so
    // importing anything from it, even a single constant, fails the client build outright.
    // dates.ts must get TZ resolution from the fs-free @/lib/env-tz instead. This is a
    // regression test for that exact failure mode (see src/lib/env-tz.ts's docblock).
    const source = fs.readFileSync(path.join(process.cwd(), 'src/lib/dates.ts'), 'utf8');
    expect(source).not.toMatch(/from ['"]@\/lib\/env['"]/);
  });
});

describe('MUST-6.5: local wall-clock components', () => {
  it('localHour uses hourCycle h23, so midnight is 0 and not 24', () => {
    // 2026-08-17T04:30:00Z is 00:30 in Toronto (EDT, UTC-4).
    expect(localHour(new Date('2026-08-17T04:30:00Z'), 'America/Toronto')).toBe(0);
    expect(localHour(new Date('2026-08-17T04:30:00Z'), 'UTC')).toBe(4);
    expect(localHour(new Date('2026-08-17T23:59:00Z'), 'UTC')).toBe(23);
    expect(localHour(new Date('2026-08-17T12:00:00Z'), 'America/Toronto')).toBe(8);
  });

  it('localWeekday is 0 = Sunday .. 6 = Saturday, in the given zone', () => {
    // 2026-08-17 is a Monday.
    expect(localWeekday(new Date('2026-08-17T12:00:00Z'), 'America/Toronto')).toBe(1);
    expect(localWeekday(new Date('2026-08-16T12:00:00Z'), 'UTC')).toBe(0);
    expect(localWeekday(new Date('2026-08-22T12:00:00Z'), 'UTC')).toBe(6);
    // 2026-08-17T02:00:00Z is still Sunday evening in Toronto.
    expect(localWeekday(new Date('2026-08-17T02:00:00Z'), 'America/Toronto')).toBe(0);
  });
});

/** Spec 2026-10-06 §2.3. "expected Oct 12, nothing since": a day, with the year only when it is not this one. */
describe('dayLabel', () => {
  it('names the month and day, and the year only outside today’s', () => {
    expect(dayLabel('2026-10-12', '2026-10-06')).toBe('Oct 12');
    expect(dayLabel('2026-09-01', '2026-10-06')).toBe('Sep 1');
    expect(dayLabel('2025-11-03', '2026-10-06')).toBe('Nov 3, 2025');
  });

  it('hands back anything that is not a date untouched', () => {
    expect(dayLabel('not-a-date', '2026-10-06')).toBe('not-a-date');
  });
});

describe('spanLabel', () => {
  it('ends with the year, and says it twice only when the two days differ in it', () => {
    expect(spanLabel('2026-07-01', '2026-12-31')).toBe('Jul 1 to Dec 31, 2026');
    expect(spanLabel('2025-11-01', '2026-04-30')).toBe('Nov 1, 2025 to Apr 30, 2026');
  });
});

describe('localDateOf / localDateTimeOf: a stored instant in the household zone', () => {
  // 03:30 UTC on the 10th is 23:30 on the 9th in Toronto (EDT, UTC-4).
  const INSTANT = '2026-03-10T03:30:00.000Z';

  it('reads the household date, not the UTC one', () => {
    expect(localDateOf(INSTANT, 'America/Toronto')).toBe('2026-03-09');
    expect(localDateOf(INSTANT, 'UTC')).toBe('2026-03-10');
  });

  it('reads the household date and time as YYYY-MM-DD HH:mm', () => {
    expect(localDateTimeOf(INSTANT, 'America/Toronto')).toBe('2026-03-09 23:30');
    expect(localDateTimeOf(INSTANT, 'UTC')).toBe('2026-03-10 03:30');
  });

  it('writes midnight as 00:00, never 24:00', () => {
    expect(localDateTimeOf('2026-03-10T04:00:00.000Z', 'America/Toronto')).toBe('2026-03-10 00:00');
  });
});
