import db from '../config/database';
import type { ParsedEmail } from '../types/email';
import { parseBounceFromEmail } from './bounceParser';
import { recordEmailSendEvent } from './laravelInternalClient';
import { listRecipientRows, markRecipientBounced } from './recipientStore';
import { isUnknownColumn } from '../utils/mysqlErrors';
import logger from '../utils/logger';
import { ulid } from 'ulid';

class BounceHandler {
  async process(emailSendId: string, parsed: ParsedEmail): Promise<void> {
    const emailSend = await db('email_sends').where({ id: emailSendId }).first();

    if (!emailSend) {
      logger.warn('Bounce received for unknown email send', { emailSendId });

      return;
    }

    const bounce = parseBounceFromEmail(parsed);
    const recipientRows = await listRecipientRows(emailSendId);
    const knownRecipients = recipientRows.length
      ? recipientRows.map((row) => row.address)
      : this.parseJsonArray(emailSend.to_addresses);
    const bouncedRecipient =
      bounce.recipient?.toLowerCase() ??
      (knownRecipients.length === 1 ? knownRecipients[0] : null);

    const errorMessage = [
      bounce.statusCode ? `Status ${bounce.statusCode}` : null,
      bounce.diagnostic,
    ]
      .filter(Boolean)
      .join(' — ') || 'Delivery failed';

    let sendBounced: boolean;

    if (recipientRows.length > 0) {
      if (bouncedRecipient && !(await markRecipientBounced(emailSendId, bouncedRecipient, errorMessage))) {
        logger.info('Duplicate or unknown-recipient bounce ignored', { emailSendId, recipient: bouncedRecipient });

        return;
      }

      // The send as a whole only counts as bounced once nobody it reached still has it.
      const after = await listRecipientRows(emailSendId);
      sendBounced =
        after.some((row) => row.status === 'bounced') && !after.some((row) => row.status === 'delivered');
    } else {
      // Sent before per-recipient tracking: one bounce settles the send.
      if (emailSend.status === 'bounced') {
        logger.info('Duplicate bounce ignored', { emailSendId });

        return;
      }

      sendBounced = true;
    }

    await db('email_sends').where({ id: emailSendId }).update({
      ...(sendBounced ? { status: 'bounced' } : {}),
      error_message: errorMessage,
      bounced_at: new Date(),
      updated_at: new Date(),
    });

    if (bounce.isHardBounce && bouncedRecipient) {
      await this.suppressRecipient(
        emailSend.user_id as number,
        bouncedRecipient,
        emailSendId,
        (emailSend.workspace_id as string | null | undefined) ?? null,
      );
    }

    logger.info('Bounce processed', {
      emailSendId,
      userId: emailSend.user_id,
      isHardBounce: bounce.isHardBounce,
      recipient: bouncedRecipient,
      statusCode: bounce.statusCode,
    });

    await recordEmailSendEvent(emailSendId, 'bounced', {
      error: errorMessage,
      recipient: bouncedRecipient,
      is_hard_bounce: bounce.isHardBounce,
      status_code: bounce.statusCode ?? null,
    });
  }

  private async suppressRecipient(
    userId: number,
    emailAddress: string,
    sourceSendId: string,
    workspaceId: string | null,
  ): Promise<void> {
    const existing = await this.findSuppression(userId, emailAddress, workspaceId);

    if (existing) {
      return;
    }

    const row: Record<string, unknown> = {
      id: ulid(),
      user_id: userId,
      email_address: emailAddress,
      reason: 'hard_bounce',
      source_send_id: sourceSendId,
      created_at: new Date(),
      updated_at: new Date(),
    };

    if (workspaceId) {
      row.workspace_id = workspaceId;
    }

    try {
      await db('suppressions').insert(row);
    } catch (error) {
      if (row.workspace_id && isUnknownColumn(error, 'workspace_id')) {
        delete row.workspace_id;
        await db('suppressions').insert(row);

        return;
      }

      throw error;
    }
  }

  private async findSuppression(userId: number, emailAddress: string, workspaceId: string | null) {
    try {
      const query = db('suppressions').where({ email_address: emailAddress });

      if (workspaceId) {
        query.where((builder: any) => {
          builder.where('workspace_id', workspaceId).orWhere((legacy: any) => {
            legacy.where('user_id', userId).whereNull('workspace_id');
          });
        });
      } else {
        query.where({ user_id: userId });
      }

      return await query.first();
    } catch (error) {
      if (workspaceId && isUnknownColumn(error, 'workspace_id')) {
        return db('suppressions').where({ user_id: userId, email_address: emailAddress }).first();
      }

      throw error;
    }
  }

  private parseJsonArray(value: unknown): string[] {
    if (Array.isArray(value)) {
      return value.map(String);
    }

    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);

        return Array.isArray(parsed) ? parsed.map(String) : [];
      } catch {
        return [];
      }
    }

    return [];
  }
}

export default new BounceHandler();
