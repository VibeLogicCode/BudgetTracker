import { redirect } from 'next/navigation';
import { ActionMenu } from '@/components/ui/ActionMenu';
import { requireUser } from '@/lib/auth/session';
import { listUsers } from '@/lib/auth/users';
import { isSelfScoped } from '@/lib/auth/viewer';
import { rangeParams, resolveRange } from '@/lib/date-range';
import { spanLabel, todayIso } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { PLACES } from '@/lib/places';
import { taxYears } from '@/lib/tax';
import { yearEndPackEstimate } from '@/lib/year-end';
import { Filters } from './filters';
import { InAndOut } from './in-and-out';
import { MonthByMonth } from './month-table';
import { Where, type Grouping } from './where';
import { Worth } from './worth';
import { Year } from './year';

export const dynamic = 'force-dynamic';

export default async function ReportsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const viewer = await requireUser();
  // Every figure here is the household's, or a comparison between its people.
  if (isSelfScoped(viewer)) redirect(PLACES.home.href);
  const params = await searchParams;
  const one = (key: string) => {
    const value = params[key];
    return Array.isArray(value) ? value[0] : value;
  };

  // The server says what today is, in the household's time zone.
  const today = todayIso(new Date(), readEnv().tz);
  const range = resolveRange({
    preset: one('range'),
    from: one('from'),
    to: one('to'),
    today,
    fallback: 'last_6_months',
  })!; // non-null: the fallback is non-null
  const personRaw = one('person');
  const person = personRaw === 'unattributed' || (personRaw !== undefined && /^\d+$/.test(personRaw)) ? personRaw : '';
  const byRaw = one('by');
  const by: Grouping = byRaw === 'merchant' || byRaw === 'person' ? byRaw : 'category';

  // Only a year that has rows is honoured; anything else is the newest.
  const years = taxYears(viewer);
  const askedYear = Number(one('taxYear'));
  const year = years.includes(askedYear) ? askedYear : (years[0] ?? null);

  const rangeQuery: Record<string, string> = { ...rangeParams(range), ...(person ? { person } : {}) };
  const keep: Record<string, string> = { ...rangeQuery, by: by === 'category' ? '' : by, taxYear: one('taxYear') ? String(year ?? '') : '' };
  const hrefFor = (next: Grouping) =>
    `${PLACES.reports.href}?${new URLSearchParams({
      ...rangeQuery,
      ...(keep.taxYear ? { taxYear: keep.taxYear } : {}),
      by: next,
    }).toString()}`;

  const exports = [
    { label: 'Spreadsheet', href: `/api/reports/export?${new URLSearchParams(rangeQuery).toString()}`, download: true },
    ...(year !== null && !yearEndPackEstimate(year, viewer).tooLarge
      ? [{ label: `Year-end pack for ${year}`, href: `/api/reports/year-end?year=${year}`, download: true }]
      : []),
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 sm:items-end">
        <h1 className="mr-auto text-2xl font-semibold tracking-tight text-ink sm:text-display">{PLACES.reports.label}</h1>
        <div className="max-sm:order-last max-sm:w-full">
          <Filters
            key={`${range.from}-${range.to}-${range.preset}`}
            range={range}
            today={today}
            person={person}
            people={listUsers().map((user) => ({ id: user.id, name: user.name }))}
            keep={keep}
          />
        </div>
        <ActionMenu label="Export" size="md" items={exports} />
      </div>
      <p role="status" className="text-sm text-muted">
        {range.preset === 'custom' ? null : `${range.label}, `}
        {spanLabel(range.from, range.to)}
      </p>

      <Where by={by} range={range} person={person} viewer={viewer} hrefFor={hrefFor} />
      <MonthByMonth range={range} today={today} person={person} viewer={viewer} />
      <InAndOut range={range} today={today} person={person} viewer={viewer} />
      <Worth today={today} viewer={viewer} />
      <Year years={years} year={year} today={today} viewer={viewer} keep={keep} />
    </div>
  );
}
