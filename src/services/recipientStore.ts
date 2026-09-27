import { ulid } from 'ulid';
import db from '../config/database';

export type RecipientType = 'to' | 'cc' | 'bcc';
export type RecipientStatus = 'pending' | 'deferred' | 'delivered' | 'failed' | 'bounced';

/** What one delivery attempt learned about one recipient. */
export interface RecipientOutcome {
  address: string;
  status: 'delivered' | 'deferred' | 'failed';
  smtpCode?: number;
  response?: string;
  /** Raw error, kept for building the human-readable send error. */
  error?: any;
}

export interface RecipientRow {
  address: string;
  type: RecipientType;
  status: RecipientStatus;
}

/** Recipients still waiting for a (re)try. */
export const isPending = (row: RecipientRow) => row.status === 'pending' || row.status === 'deferred';

const TABLE = 'email_send_recipients';

/**
 * Mirrors EmailSend::createRecipientRows() in Laravel: one pending row per unique
 * address (To wins over Cc over Bcc); existing rows are left alone.
 */
export async function ensureRecipientRows(
  emailSendId: string,
  recipients: { to: string[]; cc: string[]; bcc: string[] },
): Promise<void> {
  const rows = new Map<string, Record<string, unknown>>();
  const now = new Date();

  for (const type of ['to', 'cc', 'bcc'] as const) {
    for (const address of recipients[type]) {
      if (!rows.has(address)) {
        rows.set(address, {
          id: ulid(),
          email_send_id: emailSendId,
          address,
          type,
          status: 'pending',
          attempts: 0,
          created_at: now,
          updated_at: now,
        });
      }
    }
  }

  if (rows.size > 0) {
    await db(TABLE).insert([...rows.values()]).onConflict(['email_send_id', 'address']).ignore();
  }
}

export async function listRecipientRows(emailSendId: string): Promise<RecipientRow[]> {
  return db(TABLE).where({ email_send_id: emailSendId }).select('address', 'type', 'status');
}

export async function applyRecipientOutcomes(
  emailSendId: string,
  outcomes: RecipientOutcome[],
): Promise<void> {
  const now = new Date();

  for (const outcome of outcomes) {
    await db(TABLE)
      .where({ email_send_id: emailSendId, address: outcome.address })
      .update({
        status: outcome.status,
        smtp_code: outcome.smtpCode ?? null,
        last_response: outcome.response?.slice(0, 2000) ?? null,
        attempts: db.raw('attempts + 1'),
        ...(outcome.status === 'delivered' ? { delivered_at: now } : {}),
        ...(outcome.status === 'failed' ? { failed_at: now } : {}),
        updated_at: now,
      });
  }
}

/** Give up on recipients still waiting (SMTP submissions have no retry queue). */
export async function failPendingRecipients(emailSendId: string, reason: string): Promise<void> {
  const now = new Date();

  await db(TABLE)
    .where({ email_send_id: emailSendId })
    .whereIn('status', ['pending', 'deferred'])
    .update({ status: 'failed', last_response: reason.slice(0, 2000), failed_at: now, updated_at: now });
}

/**
 * Mark one recipient bounced. Returns false when it was already bounced or the send
 * has no recipient rows (sent before per-recipient tracking existed).
 */
export async function markRecipientBounced(
  emailSendId: string,
  address: string,
  response: string,
): Promise<boolean> {
  const updated = await db(TABLE)
    .where({ email_send_id: emailSendId, address })
    .whereNot('status', 'bounced')
    .update({
      status: 'bounced',
      // Bounce reports carry enhanced codes (5.1.1), not SMTP reply codes.
      smtp_code: null,
      last_response: response.slice(0, 2000),
      bounced_at: new Date(),
      updated_at: new Date(),
    });

  return updated > 0;
}
