'use client';

import { categoryOptionGroups, type CategoryLike } from '@/lib/category-order';

/** The household's categories in their own order, sub-categories under their parent. */
export function CategorySelect({
  id,
  label,
  categories,
  value,
  empty,
  onPick,
  className = 'field-control',
}: {
  id?: string;
  /** The accessible name, when no visible label points at `id`. */
  label?: string;
  categories: CategoryLike[];
  value: number | null;
  /** The first option, for no category. */
  empty: string;
  onPick: (categoryId: number | null) => void;
  className?: string;
}) {
  return (
    <select
      id={id}
      aria-label={label}
      value={value ?? ''}
      onChange={(event) => onPick(event.target.value === '' ? null : Number(event.target.value))}
      className={className}
    >
      <option value="">{empty}</option>
      <CategoryOptions categories={categories} current={value} />
    </select>
  );
}

/** The options alone, for a list that offers something else as well. An archived category is only there while it is `current`. */
export function CategoryOptions({ categories, current }: { categories: CategoryLike[]; current: number | null }) {
  const option = (one: { id: number; label: string; disabled?: boolean }) => (
    <option key={one.id} value={one.id} disabled={one.disabled}>
      {one.label}
    </option>
  );
  return categoryOptionGroups(categories, { kind: 'assign', current }).map((group) =>
    group.label === null ? (
      group.options.map(option)
    ) : (
      <optgroup key={group.label} label={group.label}>
        {group.options.map(option)}
      </optgroup>
    ),
  );
}
