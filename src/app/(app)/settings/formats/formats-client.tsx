'use client';

import Link from 'next/link';
import { useState } from 'react';
import { ColumnChooser } from '@/components/ColumnChooser';
import { ActionMenu, type ActionMenuItem } from '@/components/ui/ActionMenu';
import { buttonClass } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { completeMapping, type ColumnDraft } from '@/lib/import/columns';
import type { ImportMapping } from '@/lib/import/mapping';
import type { ProfileRecord, ProfileUsage } from '@/lib/import/presets';
import { PLACES } from '@/lib/places';
import { factLine } from '../fact-line';
import { Row, Rows, RowText, SettingsFrame } from '../parts';
import { FormDialog, useRowActions } from '../row-actions';
import { deleteProfileAction, saveProfileMappingAction, setProfileActiveAction } from './actions';

export type BankFormat = ProfileRecord & { usage: ProfileUsage };

const TITLE = 'Bank file formats';

const accounts = (n: number) => `${n} account${n === 1 ? '' : 's'}`;

function detailOf(format: BankFormat): string {
  return factLine([
    format.isActive ? null : 'off',
    format.institution === format.name ? null : format.institution,
    format.isBuiltin ? 'came with the app' : 'yours',
    format.usage.accounts > 0 ? `used by ${accounts(format.usage.accounts)}` : null,
  ]);
}

function whatDeletingDoes({ accounts: inUse, imports }: ProfileUsage): string {
  const parts = [
    inUse > 0 ? `${accounts(inUse)} will need another format` : null,
    imports > 0 ? `${imports} past import${imports === 1 ? '' : 's'} will no longer say which format was used` : null,
  ].filter((part) => part !== null);
  return parts.length > 0 ? `${parts.join(', and ')}.` : 'Nothing uses it.';
}

/** Files are not kept, so a format is edited as a list of its columns. */
const NO_FILE: string[][] = [];

type OpenDialog = { kind: 'edit' | 'off' | 'delete'; format: BankFormat };

export function FormatsClient({ formats }: { formats: BankFormat[] }) {
  const { run, say, errorLine, note } = useRowActions();
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const close = () => setDialog(null);

  const menuFor = (format: BankFormat): ActionMenuItem[] => {
    const turn = (isActive: '0' | '1') => run(setProfileActiveAction, { profileId: format.id, isActive });
    return [
      ...(format.mapping === null ? [] : [{ label: 'Edit…', onSelect: () => setDialog({ kind: 'edit', format }) }]),
      !format.isActive
        ? { label: 'Turn on', onSelect: () => turn('1') }
        : format.usage.accounts > 0
          ? { label: 'Turn off…', onSelect: () => setDialog({ kind: 'off', format }) }
          : { label: 'Turn off', onSelect: () => turn('0') },
      ...(format.isBuiltin ? [] : [{ label: 'Delete…', danger: true, onSelect: () => setDialog({ kind: 'delete', format }) }]),
    ];
  };

  return (
    <SettingsFrame
      title={TITLE}
      description={
        formats.length === 0
          ? undefined
          : 'A format says which column of a bank’s file holds the date, the store and the amount. Turn off the banks you do not use.'
      }
      back={PLACES.advanced}
    >
      {errorLine}
      {formats.length === 0 ? (
        <EmptyState
          title="No formats yet"
          action={
            <Link href={PLACES.import.href} className={buttonClass('primary')}>
              {PLACES.import.label}
            </Link>
          }
        >
          One is saved the first time you add a file from a bank.
        </EmptyState>
      ) : (
        <Rows label={TITLE}>
          {formats.map((format) => (
            <Row key={format.id}>
              <span className="min-w-0 flex-1">
                <RowText title={format.name} detail={detailOf(format)} />
                {format.mapping === null ? (
                  <span className="block text-sm text-negative-soft-fg">
                    Its columns can no longer be read ({format.mappingError}).{' '}
                    {format.isBuiltin ? 'Set the bank up again.' : 'Delete it and set the bank up again.'}
                  </span>
                ) : null}
              </span>
              <ActionMenu label="More" subject={format.name} items={menuFor(format)} />
            </Row>
          ))}
        </Rows>
      )}

      {dialog?.kind === 'edit' && dialog.format.mapping !== null ? (
        <EditFormat key={dialog.format.id} format={dialog.format} mapping={dialog.format.mapping} onClose={close} onDone={say} />
      ) : null}
      {dialog?.kind === 'off' ? (
        <FormDialog
          dialogId="format-off"
          title={`Turn off ${dialog.format.name}?`}
          description={`${accounts(dialog.format.usage.accounts)} ${dialog.format.usage.accounts === 1 ? 'uses' : 'use'} it. Importing for ${
            dialog.format.usage.accounts === 1 ? 'that account' : 'those accounts'
          } will ask for a format until it is on again.`}
          action={setProfileActiveAction}
          fields={{ profileId: dialog.format.id, isActive: '0' }}
          submitLabel="Turn off"
          onClose={close}
          onDone={say}
        />
      ) : null}
      {dialog?.kind === 'delete' ? (
        <FormDialog
          dialogId="format-delete"
          title={`Delete ${dialog.format.name}?`}
          description={`This cannot be undone. ${whatDeletingDoes(dialog.format.usage)}`}
          action={deleteProfileAction}
          fields={{ profileId: dialog.format.id }}
          submitLabel="Delete"
          danger
          onClose={close}
          onDone={say}
        />
      ) : null}
      {note}
    </SettingsFrame>
  );
}

function EditFormat({
  format,
  mapping: saved,
  onClose,
  onDone,
}: {
  format: BankFormat;
  mapping: ImportMapping;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [draft, setDraft] = useState<ColumnDraft>(saved);
  return (
    <FormDialog
      dialogId="format-edit"
      title={`Edit ${format.name}`}
      description={format.isBuiltin ? 'This one came with the app, so your changes are saved as a copy.' : undefined}
      action={saveProfileMappingAction}
      fields={{ profileId: format.id, mapping: JSON.stringify(completeMapping(draft) ?? draft) }}
      wide
      onClose={onClose}
      onDone={onDone}
    >
      <ColumnChooser rows={NO_FILE} draft={draft} onChange={setDraft} />
    </FormDialog>
  );
}
