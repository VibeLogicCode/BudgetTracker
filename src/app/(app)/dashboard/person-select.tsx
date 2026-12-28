'use client';

import { useRouter } from 'next/navigation';
import { selectClass } from '@/components/ui/form';
import { PLACES } from '@/lib/places';

/** Whose money Home is about. It applies at once and keeps the month. */
export function PersonSelect({ person, people, month }: { person: number | null; people: { id: number; name: string }[]; month: string | null }) {
  const router = useRouter();
  return (
    <select
      aria-label="Whose money"
      value={person ?? ''}
      className={`${selectClass} max-w-48`}
      onChange={(event) => {
        const query = new URLSearchParams({ ...(month === null ? {} : { month }), ...(event.target.value === '' ? {} : { person: event.target.value }) }).toString();
        router.push(query === '' ? PLACES.home.href : `${PLACES.home.href}?${query}`, { scroll: false });
      }}
    >
      <option value="">Everyone</option>
      {people.map((one) => (
        <option key={one.id} value={one.id}>
          {one.name}
        </option>
      ))}
    </select>
  );
}
