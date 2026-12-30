import crypto from 'crypto';
import express from 'express';
import type { Request, Response } from 'express';
import outboundSendService from './services/outboundSendService';
import type { RecipientOutcome } from './services/recipientStore';
import { DeliveryDeferredError, DeliveryFailedError } from './utils/deliveryErrors';
import { normalizeMessageType } from './utils/messageType';
import { attachmentsFromRelayBody } from './utils/relayAttachments';
import { headersFromRelayBody } from './utils/relayHeaders';
import logger from './utils/logger';

const INTERNAL_RELAY_SECRET = process.env.INTERNAL_RELAY_SECRET || '';

/** Constant-time comparison so response timing can't reveal the secret. */
function secretMatches(given: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();

  return crypto.timingSafeEqual(a, b);
}

function authenticateInternal(req: Request, res: Response, next: () => void) {
  if (!INTERNAL_RELAY_SECRET) {
    res.status(503).json({ success: false, error: 'Internal relay not configured' });

    return;
  }

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';

  if (!secretMatches(token, INTERNAL_RELAY_SECRET)) {
    res.status(401).json({ success: false, error: 'Unauthorized' });

    return;
  }

  next();
}

/** This attempt's result per recipient, for SendEmailJob to turn into events. */
function optionalRelayId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }

  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }

  return undefined;
}

function serializeRecipients(recipients: RecipientOutcome[]) {
  return recipients.map((recipient) => ({
    address: recipient.address,
    status: recipient.status,
    smtp_code: recipient.smtpCode ?? null,
    response: recipient.response ?? null,
  }));
}

export function createInternalRelayApp() {
  const app = express();

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'mailvoidr-internal-relay' });
  });

  // The secret is checked before the body is read, so only Laravel can send large ones (attachments).
  app.post('/relay', authenticateInternal, express.json({ limit: '60mb' }), async (req, res) => {
    const startedAt = Date.now();

    try {
      const body = req.body ?? {};
      const {
        user_id,
        email_send_id,
        from,
        from_name,
        to,
        cc,
        bcc,
        subject,
        html,
        text,
        message_id,
        reply_to,
      } = body;
      const headers = headersFromRelayBody(body);
      const attachments = attachmentsFromRelayBody(body);
      const workspaceId = optionalRelayId(body.workspace_id);
      // Absent message_type stays unset so a value already stored on email_sends is kept.
      const messageType = body.message_type == null ? undefined : normalizeMessageType(body.message_type);

      logger.info('[mail.send] Internal relay request', {
        emailSendId: email_send_id,
        userId: user_id,
        workspaceId,
        messageType: messageType ?? 'unspecified',
        from,
        to,
        hasHtml: Boolean(html),
        hasText: Boolean(text),
        headerNames: headers.map((header) => header.key),
        attachments: attachments.length,
      });

      if (!user_id || !from || !to || !Array.isArray(to) || to.length === 0) {
        logger.warn('[mail.send] Internal relay validation failed', {
          emailSendId: email_send_id,
          userId: user_id,
          from,
          to,
        });

        res.status(422).json({ success: false, error: 'user_id, from, and to[] are required' });

        return;
      }

      const result = await outboundSendService.send({
        userId: Number(user_id),
        emailSendId: email_send_id,
        fromAddress: from,
        fromName: from_name,
        to,
        cc,
        bcc,
        subject: subject || '(No Subject)',
        html,
        text,
        replyTo: reply_to || undefined,
        messageId: message_id,
        attachments,
        headers,
        workspaceId,
        messageType,
        source: 'api',
        ipAddress: req.ip,
      });

      logger.info('[mail.send] Internal relay success', {
        emailSendId: result.emailSendId,
        userId: user_id,
        messageId: result.messageId,
        durationMs: Date.now() - startedAt,
      });

      res.status(200).json({
        success: true,
        id: result.emailSendId,
        message_id: result.messageId,
        email_usage: result.emailUsage,
        recipients: serializeRecipients(result.recipients),
      });
    } catch (error: any) {
      if (error instanceof DeliveryDeferredError) {
        logger.warn('[mail.send] Internal relay send deferred', {
          error: error.message,
          durationMs: Date.now() - startedAt,
        });

        res.status(503).json({
          success: false,
          retryable: true,
          error: error.message,
          recipients: serializeRecipients(error.recipients),
        });

        return;
      }

      logger.error('[mail.send] Internal relay send failed', {
        error: error.message,
        durationMs: Date.now() - startedAt,
      });

      const status = error.message?.includes('plan limit') || error.message?.includes('credits') ? 402 : 422;

      res.status(status).json({
        success: false,
        error: error.message || 'Send failed',
        recipients: error instanceof DeliveryFailedError ? serializeRecipients(error.recipients) : [],
      });
    }
  });

  return app;
}
