import { requireAdmin } from '@/lib/auth/session';
import { listAudit } from '@/lib/audit';
import { EmptyState } from '@/components/ui/EmptyState';
import { TableWrap } from '@/components/ui/Table';
import { PLACES } from '@/lib/places';
import { SettingsFrame } from '../parts';

export const dynamic = 'force-dynamic';

const ACTION_LABEL: Record<string, string> = {
  delete_item: 'Deleted a bill, loan or warranty',
  delete_receipt: 'Deleted a receipt',
  undo_import: 'Undid an import',
  set_local_ai: 'Changed local AI',
  forget_ai_suggestions: 'Forgot AI suggestions',
};

/** Read-only. Not a security log: it holds no request data (src/lib/audit.ts says why). */
export default async function AuditPage() {
  await requireAdmin();
  const rows = listAudit();
  return (
    <SettingsFrame
      title="Audit log"
      description="What was deleted, undone or switched, and who did it. Newest first."
      back={PLACES.advanced}
      wide
    >
        {rows.length === 0 ? (
          <EmptyState
            title="Nobody has deleted anything yet."
            noAction="A record of what people did; there is nothing to start from here, and the way back is above."
          />
        ) : (
          <TableWrap bare responsive>
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Who</th>
                <th scope="col">What</th>
                <th scope="col">Which</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td className="whitespace-nowrap" data-label="When">{row.at.slice(0, 16).replace('T', ' ')}</td>
                  <td data-label="Who">{row.userName}</td>
                  <td data-label="What">{ACTION_LABEL[row.action] ?? row.action}</td>
                  {/* v1.15.0 (responsive rows): "Which" names the specific thing this row is
                      about -- an item, an import, an entity#id -- which is what actually tells
                      one deletion apart from another when When/Who/What repeat across rows. No
                      cell-stack-amount: nothing here is money. */}
                  <td className="cell-stack-headline" data-label="Which">{row.detail ?? `${row.entity} #${row.entityId}`}</td>
                </tr>
              ))}
            </tbody>
          </TableWrap>
        )}
    </SettingsFrame>
  );
}
