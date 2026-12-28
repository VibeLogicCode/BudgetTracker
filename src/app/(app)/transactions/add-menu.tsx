'use client';

import { useEffect, useState } from 'react';
import { QuickAddTransaction, type QuickAddProps } from '@/components/QuickAddTransaction';
import { ActionMenu } from '@/components/ui/ActionMenu';
import { RowDialog } from '@/components/ui/RowDialog';
import { PLACES } from '@/lib/places';
import { useSay } from '@/components/ui/Said';
import { deleteTransactionAction } from './actions';

/** The address the phone's home-screen shortcut opens (src/app/manifest.ts). */
const TYPE_ONE_IN = '#quick-add';

/** `primary` where adding is the page's main action; on Review that is Accept. */
export function AddMenu({ primary, ...form }: QuickAddProps & { primary: boolean }) {
  const say = useSay();
  const [typing, setTyping] = useState(false);

  useEffect(() => {
    if (window.location.hash !== TYPE_ONE_IN) return;
    // Taken off again, so going back or reloading does not ask a second time.
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    setTyping(true);
  }, []);

  function added({ name, rowId }: { name: string; rowId: number | null }) {
    setTyping(false);
    const undo = async (_previous: object, fields: FormData) => {
      const { error } = await deleteTransactionAction(fields);
      return error === undefined ? { message: 'Undone' } : { error };
    };
    say(`${name} added.`, rowId === null ? undefined : { action: undo, fields: { transactionId: rowId } });
  }

  return (
    <>
      <ActionMenu
        label="Add"
        primary={primary}
        size="md"
        items={[
          { label: 'Import statements', href: PLACES.import.href },
          { label: 'Type one in', onSelect: () => setTyping(true) },
        ]}
      />
      {typing ? (
        <RowDialog dialogId="type-one-in" title="Type one in" onClose={() => setTyping(false)} maxWidthClassName="max-w-lg">
          <QuickAddTransaction {...form} onCancel={() => setTyping(false)} onAdded={added} />
        </RowDialog>
      ) : null}
    </>
  );
}
