'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import { RANGE_PRESETS, type RangePresetId, type ResolvedRange } from '@/lib/date-range';

/** The other choices on the page, carried along so changing one does not reset the rest. */
export type Keep = Record<string, string>;

function address(params: Keep): string {
  const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== '')).toString();
  return query ? `/reports?${query}` : '/reports';
}

/**
 * Period and person. A choice applies at once, by a client navigation, so focus stays on the list
 * that was used. Custom dates wait for the button, since one date alone means nothing.
 */
export function Filters({
  range,
  today,
  person,
  people,
  keep,
}: {
  range: ResolvedRange;
  today: string;
  person: string;
  people: { id: number; name: string }[];
  keep: Keep;
}) {
  const router = useRouter();
  const [preset, setPreset] = useState<RangePresetId>(range.preset);
  const [from, setFrom] = useState(range.from);
  const [to, setTo] = useState(range.to);

  const go = (nextPreset: RangePresetId, nextPerson: string) =>
    router.push(
      address({
        ...keep,
        range: nextPreset,
        from: nextPreset === 'custom' ? from : '',
        to: nextPreset === 'custom' ? to : '',
        person: nextPerson,
      }),
      { scroll: false },
    );

  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        go(preset, person);
      }}
    >
      <Field label="Period">
        <select
          value={preset}
          className={selectClass}
          onChange={(event) => {
            const next = event.target.value as RangePresetId;
            setPreset(next);
            if (next !== 'custom') go(next, person);
          }}
        >
          {RANGE_PRESETS.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Person">
        <select value={person} className={selectClass} onChange={(event) => go(range.preset, event.target.value)}>
          <option value="">Everyone</option>
          <option value="unattributed">Shared</option>
          {people.map((one) => (
            <option key={one.id} value={one.id}>
              {one.name}
            </option>
          ))}
        </select>
      </Field>
      {preset === 'custom' ? (
        <>
          <Field label="From">
            <input type="date" value={from} max={today} required className={inputClass} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label="To">
            <input type="date" value={to} required className={inputClass} onChange={(e) => setTo(e.target.value)} />
          </Field>
          <Button type="submit" variant="secondary">
            Show
          </Button>
        </>
      ) : null}
    </form>
  );
}

export function YearPicker({ years, year, keep }: { years: number[]; year: number; keep: Keep }) {
  const router = useRouter();
  return (
    <div className="w-28">
      <select
        aria-label="Year"
        value={year}
        className={selectClass}
        onChange={(event) => router.push(address({ ...keep, taxYear: event.target.value }), { scroll: false })}
      >
        {years.map((one) => (
          <option key={one} value={one}>
            {one}
          </option>
        ))}
      </select>
    </div>
  );
}
