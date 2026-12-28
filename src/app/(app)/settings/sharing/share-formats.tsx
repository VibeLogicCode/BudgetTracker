'use client';

import { useState } from 'react';
import { buttonClass } from '@/components/ui/Button';
import type { ProfilesExportRow } from '@/lib/packs';
import { Section } from '../parts';
import { FileChooser, PickList, SaveFileLink, useSharedFile } from './shared-file';

interface FormatsPreview {
  totalProfiles: number;
  willRename: { from: string; to: string }[];
}

const formats = (n: number) => `${n} format${n === 1 ? '' : 's'}`;

export function ShareFormats({ rows }: { rows: ProfilesExportRow[] }) {
  const [picked, setPicked] = useState<number[]>(() => rows.map((row) => row.profileId));
  const incoming = useSharedFile<FormatsPreview>('/api/packs/profiles/import');

  const toggle = (id: number) => setPicked((now) => (now.includes(id) ? now.filter((other) => other !== id) : [...now, id]));

  return (
    <Section title="Bank file formats" description="Only the bank’s name and which column holds what.">
      {rows.length > 0 ? (
        <PickList
          items={rows.map((row) => ({ id: row.profileId, name: row.name, detail: row.isBuiltin ? 'Came with the app' : 'Yours' }))}
          isPicked={(id) => picked.includes(id)}
          onToggle={toggle}
        />
      ) : (
        <p className="text-muted">There are no formats to share yet.</p>
      )}
      <SaveFileLink href={`/api/packs/profiles/export?ids=${picked.join(',')}`} count={picked.length}>
        Save {formats(picked.length)} to a file
      </SaveFileLink>

      <FileChooser
        label="Bring in a formats file"
        busy={incoming.busy}
        error={incoming.error}
        notice={incoming.notice}
        onChoose={(file) => void incoming.choose(file)}
      />
      {incoming.preview ? (
        <div className="flex flex-col items-start gap-3 rounded-lg bg-surface-2 p-4">
          <p>
            {formats(incoming.preview.totalProfiles)} in the file.
            {incoming.preview.willRename.length > 0
              ? ` These names are taken here, so they get a new one: ${incoming.preview.willRename
                  .map(({ from, to }) => `${from} becomes ${to}`)
                  .join(', ')}.`
              : ''}
          </p>
          <button
            type="button"
            disabled={incoming.busy}
            className={buttonClass('primary')}
            onClick={() =>
              void incoming.add({}, (answer) => `Added ${formats(Array.isArray(answer.added) ? answer.added.length : 0)}.`)
            }
          >
            Add {formats(incoming.preview.totalProfiles)}
          </button>
        </div>
      ) : null}
    </Section>
  );
}
