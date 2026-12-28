import { desc, eq } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { auditLog, users } from '@/db/schema';
import { nowIso } from '@/lib/clock';

/**
 * v1.13.0 ruling R3: a minimal, append-only record of the three destructive operations a household
 * member can perform. There is deliberately NO update and NO delete in this module, and
 * tests/ops/visibility-invariants.test.ts greps the whole of src/ to keep it that way.
 *
 * This is NOT a security log. It stores no request body, no IP (sessions already carries that) and
 * no secret -- one short sentence at most. R3 says keep it small, and a log that grows a payload
 * column is a log that eventually holds a card number.
 */
/**
 * 2026-09-13: 'delete_transaction' joins the three. audit_log.action carries a LENGTH check and
 * never a value enum (drizzle/0013_household_scope.sql:40, which says why), so a new action needs
 * no migration -- only this union and whatever writes it.
 */
/**
 * v1.61.0: 'keep_duplicate' and 'dismiss_duplicate', the two Needs review decisions on a possible
 * duplicate (src/lib/import/set-aside.ts). Both name the set_aside_rows record.
 */
/**
 * v1.62.0: 'undo_bulk_action', a person taking back their own change (src/lib/changes.ts). It names
 * `transactions` with the smallest restored id, or
 * `merchant_rules` with the smallest rule id when only rules came back. An undone answer about a
 * possible duplicate names its `set_aside_rows` record instead.
 */
/**
 * v1.64.0: 'set_local_ai' (turning local AI on, changing its address or model, turning it off) and
 * 'forget_ai_suggestions'. Both name `settings` with entity id 0, and the detail names the model and
 * the server's host and port only, never a full address (src/lib/ai/config.ts).
 */
/**
 * v1.64.1: the admin changes that were not recorded. 'reset_password', 'reset_mfa', 'set_user_active',
 * 'set_visibility' and 'set_can_sign_in' name `users` and the affected person's id; 'forget_connection'
 * names `simplefin_connections`; 'stage_restore' and 'set_retention' name `settings` with entity id 0.
 * Each detail is a short phrase with no secret, and appendAudit cuts it to AUDIT_DETAIL_MAX.
 */
export type AuditAction =
  | 'reset_password'
  | 'reset_mfa'
  | 'set_user_active'
  | 'set_visibility'
  | 'set_can_sign_in'
  | 'forget_connection'
  | 'stage_restore'
  | 'set_retention'
  | 'delete_item'
  | 'delete_receipt'
  | 'undo_import'
  | 'delete_transaction'
  | 'keep_duplicate'
  | 'dismiss_duplicate'
  | 'undo_bulk_action'
  | 'set_local_ai'
  | 'forget_ai_suggestions';

/** The longest detail a row keeps; the rest is cut. */
export const AUDIT_DETAIL_MAX = 200;

export function appendAudit(input: {
  userId: number;
  action: AuditAction;
  entity: string;
  entityId: number;
  detail?: string | null;
  at?: string;
}): number {
  const row = getDb()
    .insert(auditLog)
    .values({
      at: input.at ?? nowIso(),
      userId: input.userId,
      action: input.action,
      entity: input.entity,
      entityId: input.entityId,
      detail: input.detail === undefined || input.detail === null ? null : input.detail.slice(0, AUDIT_DETAIL_MAX),
    })
    .returning({ id: auditLog.id })
    .get();
  return row.id;
}

export interface AuditRow {
  id: number;
  at: string;
  userId: number;
  userName: string;
  action: string;
  entity: string;
  entityId: number;
  detail: string | null;
}

/** Newest first. Read by the admin page at /settings/audit and by nothing else. */
export function listAudit(limit = 200): AuditRow[] {
  return getDb()
    .select({
      id: auditLog.id,
      at: auditLog.at,
      userId: auditLog.userId,
      userName: users.name,
      action: auditLog.action,
      entity: auditLog.entity,
      entityId: auditLog.entityId,
      detail: auditLog.detail,
    })
    .from(auditLog)
    .innerJoin(users, eq(users.id, auditLog.userId))
    .orderBy(desc(auditLog.at), desc(auditLog.id))
    .limit(Math.min(1000, Math.max(1, limit)))
    .all();
}
