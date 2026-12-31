import { requireAdmin } from '@/lib/auth/session';
import { listAudit, type AuditAction } from '@/lib/audit';
import { EmptyState } from '@/components/ui/EmptyState';
import { localTimeLabel } from '@/lib/dates';
import { PLACES } from '@/lib/places';
import { Row, Rows, RowText, SettingsFrame } from '../parts';

export const dynamic = 'force-dynamic';

const ACTION_LABEL: Record<AuditAction, string> = {
  reset_password: 'Reset a password',
  reset_mfa: 'Turned off two-step sign-in for somebody',
  set_user_active: 'Turned a person on or off',
  set_visibility: 'Changed what a person can see',
  set_can_sign_in: 'Changed whether a person can sign in',
  forget_connection: 'Forgot the bank connection',
  stage_restore: 'Restored a backup',
  set_retention: 'Changed how many backups are kept',
  delete_item: 'Deleted a bill, loan or warranty',
  delete_receipt: 'Deleted a receipt',
  undo_import: 'Undid an import',
  delete_transaction: 'Deleted a transaction',
  keep_duplicate: 'Kept a possible duplicate',
  dismiss_duplicate: 'Left out a duplicate',
  undo_bulk_action: 'Took back a change',
  set_local_ai: 'Changed local AI',
  forget_ai_suggestions: 'Forgot AI suggestions',
};

/** A record from a version with more kinds than this one still reads as words. */
function labelOf(action: string): string {
  const words = action.replaceAll('_', ' ');
  return ACTION_LABEL[action as AuditAction] ?? words.charAt(0).toUpperCase() + words.slice(1);
}

/** Read-only. Not a security log: it holds no request data (src/lib/audit.ts says why). */
export default async function AuditPage() {
  await requireAdmin();
  const rows = listAudit();
  const now = new Date();
  return (
    <SettingsFrame
      title="Audit log"
      description="What was deleted, undone or switched, and who did it. Newest first."
      back={PLACES.advanced}
    >
        {rows.length === 0 ? (
          <EmptyState
            title="Nobody has deleted anything yet."
            noAction="A record of what people did; there is nothing to start from here, and the way back is above."
          />
        ) : (
          <Rows label="Audit log">
            {rows.map((row) => (
              <Row key={row.id}>
                <RowText
                  title={labelOf(row.action)}
                  detail={
                    <>
                      {row.detail ? <span className="block text-ink">{row.detail}</span> : null}
                      {row.userName}, {localTimeLabel(row.at, now)}
                    </>
                  }
                />
              </Row>
            ))}
          </Rows>
        )}
    </SettingsFrame>
  );
}
