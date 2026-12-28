'use client';

import { useId, useState } from 'react';
import { useAutoSave, type AutoSaveAction } from '@/components/ui/AutoSave';
import { FormError } from '@/components/FormError';

/** One line that is on or off. The whole line is the target, and it saves at once. */
export function SwitchRow({
  name,
  label,
  detail,
  on,
  action,
}: {
  name: string;
  label: string;
  detail: string;
  on: boolean;
  action: AutoSaveAction;
}) {
  const detailId = useId();
  const [checked, setChecked] = useState(on);
  const { save, status, error } = useAutoSave(action, {});

  return (
    <li>
      <label className="flex min-h-14 cursor-pointer items-center gap-3.5 px-0.5 py-2.5 hover:bg-surface-2">
        <span className="min-w-0 flex-1">
          <span className="block font-semibold text-ink">{label}</span>
          <span id={detailId} className="block text-sm text-muted">
            {detail}
          </span>
        </span>
        <input
          type="checkbox"
          role="switch"
          name={name}
          aria-label={label}
          aria-describedby={detailId}
          checked={checked}
          onChange={(event) => {
            const next = event.target.checked;
            setChecked(next);
            save(name, next ? 'on' : null, { onError: () => setChecked(!next) });
          }}
          className="size-5 shrink-0"
        />
      </label>
      <span className="sr-only" role="status">
        {status === 'saved' ? 'Saved' : ''}
      </span>
      <FormError message={error} />
    </li>
  );
}
