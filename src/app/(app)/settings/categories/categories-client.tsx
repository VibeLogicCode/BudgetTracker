'use client';

import { useEffect, useState } from 'react';
import { ActionMenu } from '@/components/ui/ActionMenu';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureButton } from '@/components/ui/Disclosure';
import { Field, inputClass, selectClass } from '@/components/ui/form';
import type { CategoryRecord } from '@/lib/categories';
import { orderedCategoryRows } from '@/lib/category-order';
import { PLACES } from '@/lib/places';
import { RowText, SettingsFrame } from '../parts';
import { FormDialog, useRowActions } from '../row-actions';
import { archiveCategoryAction, createCategoryAction, updateCategoryAction } from './actions';

interface CategoryGroup {
  parent: CategoryRecord;
  children: CategoryRecord[];
}

function groupCategories(categories: CategoryRecord[]): CategoryGroup[] {
  const groups: CategoryGroup[] = [];
  for (const { row, depth } of orderedCategoryRows(categories)) {
    if (depth === 0) groups.push({ parent: row, children: [] });
    else groups[groups.length - 1].children.push(row);
  }
  return groups;
}

const OPEN_GROUPS_KEY = 'settings:categoryGroups';

/** Which groups are open, kept in this browser. Storage that is blocked or holds nonsense only means they start closed. */
function useOpenGroups(groupIds: number[]) {
  const [openIds, setOpenIds] = useState<ReadonlySet<number>>(() => new Set());

  useEffect(() => {
    try {
      const saved: unknown = JSON.parse(window.localStorage.getItem(OPEN_GROUPS_KEY) ?? '[]');
      if (!Array.isArray(saved)) return;
      const known = saved.filter((id): id is number => typeof id === 'number' && groupIds.includes(id));
      if (known.length > 0) setOpenIds(new Set(known));
    } catch {
      // All closed is a correct page.
    }
    // Once: reading again on every render would undo the clicks written below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = (id: number) => {
    const next = new Set(openIds);
    if (!next.delete(id)) next.add(id);
    setOpenIds(next);
    try {
      window.localStorage.setItem(OPEN_GROUPS_KEY, JSON.stringify([...next]));
    } catch {
      // Not remembered for next time; the click still worked.
    }
  };

  return { isOpen: (id: number) => openIds.has(id), toggle };
}

function detailOf(category: CategoryRecord, childCount: number): string {
  return [
    category.isArchived ? 'Archived' : null,
    category.isIncome ? 'Income' : null,
    childCount > 0 ? `${childCount} inside` : null,
    category.taxRelevant ? 'In the tax year report' : null,
  ]
    .filter((part) => part !== null)
    .join(' · ');
}

const rowId = (id: number) => `category-row-${id}`;

export function CategoriesClient({ categories }: { categories: CategoryRecord[] }) {
  const { run, say, errorLine, note } = useRowActions();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<CategoryRecord | null>(null);

  const groups = groupCategories(categories);
  const open = useOpenGroups(groups.filter((group) => group.children.length > 0).map((group) => group.parent.id));

  const row = (category: CategoryRecord, children: CategoryRecord[], hidden: boolean) => {
    const isChild = category.parentId !== null;
    const isOpen = open.isOpen(category.id);
    return (
      <li
        key={category.id}
        id={rowId(category.id)}
        hidden={hidden}
        className={`flex min-h-14 items-center gap-3 border-b border-line px-0.5 py-2 [&[hidden]]:hidden ${isChild ? 'pl-9' : ''}`}
      >
        {children.length > 0 ? (
          <DisclosureButton
            open={isOpen}
            onToggle={() => open.toggle(category.id)}
            controls={children.map((child) => rowId(child.id)).join(' ')}
            label={`${isOpen ? 'Hide' : 'Show'} what is inside ${category.name}`}
            className="min-w-11 justify-center sm:min-w-6"
          />
        ) : null}
        <RowText title={category.name} detail={detailOf(category, children.length) || undefined} />
        <ActionMenu
          label="More"
          subject={category.name}
          items={[
            { label: 'Edit…', onSelect: () => setEditing(category) },
            {
              label: category.isArchived ? 'Bring back' : 'Archive',
              onSelect: () => run(archiveCategoryAction, { categoryId: category.id, archived: category.isArchived ? '0' : '1' }),
            },
          ]}
        />
      </li>
    );
  };

  return (
    <SettingsFrame
      title={PLACES.categories.label}
      description="An archived category leaves the lists you pick from. Past transactions keep it."
      actions={
        <button type="button" className={buttonClass('primary')} onClick={() => setAdding(true)}>
          Add category
        </button>
      }
    >
      {errorLine}
      <ul aria-label={PLACES.categories.label} className="border-t border-line">
        {groups.flatMap((group) => [
          row(group.parent, group.children, false),
          ...group.children.map((child) => row(child, [], !open.isOpen(group.parent.id))),
        ])}
      </ul>

      {adding ? (
        <FormDialog
          dialogId="add-category"
          title="Add category"
          action={createCategoryAction}
          submitLabel="Add category"
          onClose={() => setAdding(false)}
          onDone={say}
        >
          <Field label="Name">
            <input name="name" required maxLength={60} className={inputClass} />
          </Field>
          <Field label="Inside">
            <select name="parentId" className={selectClass}>
              <option value="">Nothing, it is a group of its own</option>
              {categories
                .filter((category) => category.parentId === null && !category.isArchived)
                .map((parent) => (
                  <option key={parent.id} value={parent.id}>
                    {parent.name}
                  </option>
                ))}
            </select>
          </Field>
        </FormDialog>
      ) : null}

      {editing ? (
        <FormDialog
          key={editing.id}
          dialogId="edit-category"
          title={`Edit ${editing.name}`}
          action={updateCategoryAction}
          fields={{ categoryId: editing.id }}
          onClose={() => setEditing(null)}
          onDone={say}
        >
          <Field label="Name">
            <input name="name" required maxLength={60} defaultValue={editing.name} className={inputClass} />
          </Field>
          <label className="flex min-h-11 items-center gap-2.5 text-ink">
            <input type="checkbox" name="taxRelevant" defaultChecked={editing.taxRelevant} />
            Show it in the tax year report
          </label>
        </FormDialog>
      ) : null}
      {note}
    </SettingsFrame>
  );
}
