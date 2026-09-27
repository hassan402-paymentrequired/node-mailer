import crypto from 'crypto';
import dns from 'dns/promises';
import fs from 'fs';
import nodemailer from 'nodemailer';
import db from '../config/database';
import domainValidationService from './domainValidationService';
import { applyEmailTracking } from './emailTrackingService';
import { recordEmailSendEvent } from './laravelInternalClient';
import planQuotaService from './planQuotaService';
import { smtpLogService } from './outboundStorage';
import type { ParsedEmail } from '../types/email';
import type {
  OutboundAttachment,
  OutboundHeader,
  OutboundSendPayload,
  OutboundSendResult,
} from '../types/outbound';
import { extractEmailAddresses, normalizeFromAddress } from '../utils/emailAddresses';
import { formatOutboundDeliveryError } from '../utils/deliveryErrors';
import { forwardableHeaders } from '../utils/forwardableHeaders';
import logger from '../utils/logger';
import { ulid } from 'ulid';
import { v4 as uuidv4 } from 'uuid';

const BOUNCE_DOMAIN = process.env.BOUNCE_ADDRESS_DOMAIN || 'app.mailvoidr.com';
const MESSAGE_ID_DOMAIN = (process.env.MAILVOIDR_DOMAIN || 'mailvoidr.com').toLowerCase();
const DKIM_SELECTOR = process.env.DKIM_SELECTOR || 'mail';
const DKIM_KEY_PATH = process.env.DKIM_PRIVATE_KEY_PATH || '';


/**
 * Forward client headers byte-for-byte (prepared) so folding and encoding survive.
 * Repeated headers fall back to a plain list, which nodemailer re-encodes.
 */
function toNodemailerHeaders(
  headers: OutboundHeader[] | undefined,
): Record<string, string[] | { prepared: boolean; value: string }> {
  const grouped = new Map<string, string[]>();

  for (const { key, value } of headers ?? []) {
    grouped.set(key, [...(grouped.get(key) ?? []), value]);
  }

  return Object.fromEntries(
    [...grouped].map(([key, values]) => [
      key,
      values.length === 1
        ? { prepared: true, value: values[0] }
        : values.map((value) => value.replace(/\r?\n[ \t]+/g, ' ')),
    ]),
  );
}

class OutboundSendService {
  private dkimPrivateKey: string | null = null;

  constructor() {
    this.loadDkimKey();
  }

  private loadDkimKey(): void {
    if (!DKIM_KEY_PATH) {
      logger.warn('DKIM_PRIVATE_KEY_PATH not set — outbound mail will not be DKIM signed');

      return;
    }

    try {
      const key = fs.readFileSync(DKIM_KEY_PATH, 'utf8').trim();

      if (!this.validateDkimPrivateKey(key)) {
        logger.error('DKIM private key loaded but failed signing test — mail will not be DKIM signed', {
          path: DKIM_KEY_PATH,
          hint: 'Key must be PEM RSA (-----BEGIN RSA PRIVATE KEY----- or -----BEGIN PRIVATE KEY-----)',
        });
        this.dkimPrivateKey = null;

        return;
      }

      this.dkimPrivateKey = key;
      logger.info('DKIM private key loaded for outbound sending', {
        path: DKIM_KEY_PATH,
        selector: DKIM_SELECTOR,
      });
    } catch (error: any) {
      logger.warn('Failed to load DKIM private key', { error: error.message, path: DKIM_KEY_PATH });
    }
  }

  /** Nodemailer silently skips DKIM if crypto.sign fails — validate at startup. */
  private validateDkimPrivateKey(key: string): boolean {
    try {
      const signer = crypto.createSign('RSA-SHA256');
      signer.update('mailvoidr-dkim-check');
      signer.sign(key, 'base64');

      return true;
    } catch {
      return false;
    }
  }

  private dkimOptions(dkimDomain: string) {
    if (!this.dkimPrivateKey) {
      return undefined;
    }

    return {
      domainName: dkimDomain,
      keySelector: DKIM_SELECTOR,
      privateKey: this.dkimPrivateKey,
    };
  }

  async send(payload: OutboundSendPayload): Promise<OutboundSendResult> {
    logger.info('[mail.send] Outbound send started', {
      emailSendId: payload.emailSendId,
      userId: payload.userId,
      from: payload.fromAddress,
      to: payload.to,
      source: payload.source,
    });

    const fromAddress = normalizeFromAddress(payload.fromAddress);
    const to = payload.to.map((address) => address.toLowerCase());
    const cc = (payload.cc ?? []).map((address) => address.toLowerCase());
    const bcc = (payload.bcc ?? []).map((address) => address.toLowerCase());
    const allRecipients = [...new Set([...to, ...cc, ...bcc])];

    if (!fromAddress || to.length === 0) {
      throw new Error('Invalid from or to address');
    }

    const emailSendId = payload.emailSendId ?? ulid();
    const existingSend = payload.emailSendId
      ? await db('email_sends').where({ id: emailSendId }).first()
      : null;

    if (!existingSend) {
      if (!(await domainValidationService.isFromAddressAllowed(
        payload.userId,
        fromAddress,
        payload.ipAddress,
        payload.sendingAccountId,
      ))) {
        throw new Error('Sender domain is not verified. Verify your domain or whitelist your server IP.');
      }
    }

    if (payload.emailSendId && !existingSend) {
      throw new Error('Email send record not found');
    }

    if (existingSend && Number(existingSend.user_id) !== payload.userId) {
      throw new Error('Email send does not belong to this user');
    }

    if (existingSend && existingSend.status !== 'queued') {
      throw new Error('Email send already processed');
    }

    const workspaceId = existingSend?.workspace_id ?? (await planQuotaService.resolveWorkspaceId(payload.userId));

    // New SMTP submissions only — Laravel dashboard/API relay already rate-limited
    // and arrives with an existing email_sends row.
    if (!existingSend) {
      await planQuotaService.assertSendRateLimit(workspaceId);
    }

    await planQuotaService.assertCanSend(workspaceId, allRecipients.length);

    const suppressed = await domainValidationService.findSuppressedRecipients(
      payload.userId,
      allRecipients,
    );

    if (suppressed.length > 0) {
      throw new Error(`Recipient suppressed: ${suppressed.join(', ')}`);
    }

    const messageId = payload.messageId || existingSend?.message_id || `<${uuidv4()}@${MESSAGE_ID_DOMAIN}>`;
    const returnPath = existingSend?.return_path || `bounce+${emailSendId}@${BOUNCE_DOMAIN}`;
    const verifiedDomainId =
      existingSend?.verified_domain_id ??
      (await domainValidationService.findVerifiedDomainId(payload.userId, fromAddress));

    const isSmtpPath = payload.source === 'smtp';
    const rawHtml = payload.html?.trim() ? payload.html : undefined;
    const hasHtml = Boolean(rawHtml);
    const trackingEntitled = isSmtpPath && hasHtml
      ? await planQuotaService.hasFeature(workspaceId, 'tracking')
      : false;
    const trackOpens = hasHtml && trackingEntitled;
    const trackClicks = hasHtml && trackingEntitled;
    let htmlForDelivery = rawHtml;

    if (isSmtpPath && hasHtml && (trackOpens || trackClicks)) {
      htmlForDelivery = applyEmailTracking(emailSendId, rawHtml!, {
        trackOpens,
        trackClicks,
      });
    }

    if (!existingSend) {
      await db('email_sends').insert({
        id: emailSendId,
        user_id: payload.userId,
        workspace_id: workspaceId,
        verified_domain_id: verifiedDomainId,
        from_address: fromAddress,
        to_addresses: JSON.stringify(to),
        cc: cc.length ? JSON.stringify(cc) : null,
        bcc: bcc.length ? JSON.stringify(bcc) : null,
        subject: payload.subject || '(No Subject)',
        html_body: isSmtpPath ? (htmlForDelivery ?? null) : null,
        text_body: isSmtpPath ? (payload.text ?? null) : null,
        track_opens: isSmtpPath ? trackOpens : false,
        track_clicks: isSmtpPath ? trackClicks : false,
        status: 'queued',
        message_id: messageId,
        return_path: returnPath,
        source: payload.source,
        credits_used: 0,
        queued_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      });

      if (isSmtpPath) {
        await recordEmailSendEvent(emailSendId, 'queued', { source: payload.source });
      }
    }

    try {
      await this.deliver({
        userId: payload.userId,
        fromAddress,
        fromName: payload.fromName,
        to,
        cc,
        bcc,
        subject: payload.subject,
        html: htmlForDelivery ?? payload.html,
        text: payload.text,
        replyTo: payload.replyTo,
        attachments: payload.attachments,
        headers: forwardableHeaders(payload.headers),
        messageId,
        returnPath,
      });

      await db('email_sends').where({ id: emailSendId }).update({
        status: 'sent',
        credits_used: allRecipients.length,
        sent_at: new Date(),
        updated_at: new Date(),
      });

      await smtpLogService.write({
        userId: payload.userId,
        status: 'success',
        command: 'SEND',
        response: messageId,
        ipAddress: payload.ipAddress,
      });

      const emailUsage = await planQuotaService.emailUsage(workspaceId);

      logger.info('[mail.send] Outbound email sent', {
        emailSendId,
        userId: payload.userId,
        fromAddress,
        to,
        messageId,
      });

      if (isSmtpPath) {
        await recordEmailSendEvent(emailSendId, 'sent', { message_id: messageId });
        await recordEmailSendEvent(emailSendId, 'delivered');
      }

      return {
        emailSendId,
        messageId,
        returnPath,
        emailUsage,
      };
    } catch (error: any) {
      const deliveryError = formatOutboundDeliveryError(error, {
        fromAddress,
        recipientDomain: to[0]?.split('@')[1],
      });

      logger.error('[mail.send] Outbound send failed', {
        emailSendId,
        userId: payload.userId,
        error: deliveryError,
        rawError: error.message,
      });

      await db('email_sends').where({ id: emailSendId }).update({
        status: 'failed',
        error_message: deliveryError,
        updated_at: new Date(),
      });

      await smtpLogService.write({
        userId: payload.userId,
        status: 'failed',
        command: 'SEND',
        ipAddress: payload.ipAddress,
        error: deliveryError,
      });

      if (isSmtpPath) {
        await recordEmailSendEvent(emailSendId, 'failed', { error: deliveryError });
      }

      throw new Error(deliveryError);
    }
  }

  async sendFromParsedEmail(
    userId: number,
    parsed: Pick<
      ParsedEmail,
      'from' | 'to' | 'cc' | 'bcc' | 'replyTo' | 'subject' | 'htmlBody' | 'textBody' | 'messageId' | 'rawHeaders' | 'attachments'
    >,
    ipAddress?: string,
    sendingAccountId?: string,
    envelopeRecipients: string[] = [],
  ): Promise<OutboundSendResult> {
    const to = extractEmailAddresses(parsed.to);
    const cc = extractEmailAddresses(parsed.cc);
    const bcc = extractEmailAddresses(parsed.bcc);

    // Bcc recipients only exist in the SMTP envelope (RCPT TO), never in the headers.
    const listed = new Set([...to, ...cc, ...bcc]);
    const envelopeOnly = envelopeRecipients
      .map((address) => address.toLowerCase())
      .filter((address) => !listed.has(address));

    return this.send({
      userId,
      fromAddress: parsed.from,
      to,
      cc,
      bcc: [...new Set([...bcc, ...envelopeOnly])],
      subject: parsed.subject,
      html: parsed.htmlBody,
      text: parsed.textBody,
      replyTo: parsed.replyTo,
      attachments: parsed.attachments?.map((attachment) => ({
        filename: attachment.filename,
        contentType: attachment.contentType,
        content: attachment.content,
        cid: attachment.cid,
        contentDisposition: attachment.contentDisposition === 'inline' ? 'inline' : 'attachment',
      })),
      headers: parsed.rawHeaders,
      messageId: parsed.messageId,
      source: 'smtp',
      ipAddress,
      sendingAccountId,
    });
  }

  private async deliver(options: {
    userId: number;
    fromAddress: string;
    fromName?: string;
    to: string[];
    cc: string[];
    bcc: string[];
    subject: string;
    html?: string;
    text?: string;
    replyTo?: string;
    attachments?: OutboundAttachment[];
    headers?: OutboundHeader[];
    messageId: string;
    returnPath: string;
  }): Promise<void> {
    const dkimDomain = await domainValidationService.resolveDkimSigningDomain(
      options.userId,
      options.fromAddress,
    );
    const dkim = this.dkimOptions(dkimDomain);

    if (dkim) {
      logger.info('DKIM signing enabled for delivery', {
        from: options.fromAddress,
        dkimDomain,
        selector: DKIM_SELECTOR,
      });
    } else {
      logger.warn('DKIM signing skipped for delivery', { from: options.fromAddress });
    }

    const uniqueDomains = [
      ...new Set(
        [...options.to, ...options.cc, ...options.bcc].map(
          (address) => address.split('@')[1],
        ),
      ),
    ];

    const errors: Error[] = [];

    for (const recipientDomain of uniqueDomains) {
      const recipientsOnDomain = [...options.to, ...options.cc, ...options.bcc].filter(
        (address) => address.split('@')[1] === recipientDomain,
      );

      try {
        const transporter = await this.createMxTransporter(recipientDomain, dkimDomain);

        await transporter.sendMail({
          from: options.fromName
            ? { name: options.fromName, address: options.fromAddress }
            : options.fromAddress,
          to: options.to.filter((address) => address.split('@')[1] === recipientDomain),
          cc: options.cc.filter((address) => address.split('@')[1] === recipientDomain),
          bcc: options.bcc.filter((address) => address.split('@')[1] === recipientDomain),
          subject: options.subject,
          html: options.html,
          text: options.text,
          replyTo: options.replyTo,
          attachments: options.attachments,
          messageId: options.messageId,
          envelope: {
            from: options.returnPath,
            to: recipientsOnDomain,
          },
          headers: {
            ...toNodemailerHeaders(options.headers),
            'Return-Path': options.returnPath,
          },
        });

        transporter.close();
      } catch (error: any) {
        errors.push(error);
        logger.error('MX delivery failed', {
          recipientDomain,
          fromAddress: options.fromAddress,
          error: error.message,
        });
      }
    }

    if (errors.length > 0) {
      throw new Error(
        formatOutboundDeliveryError(errors[0], {
          fromAddress: options.fromAddress,
          recipientDomain: uniqueDomains[0],
        }),
      );
    }
  }

  private async createMxTransporter(recipientDomain: string, dkimDomain: string) {
    let mxHost: string;

    try {
      const mxRecords = await dns.resolveMx(recipientDomain);

      if (!mxRecords?.length) {
        throw new Error(`No MX records found for ${recipientDomain}`);
      }

      mxRecords.sort((a, b) => a.priority - b.priority);
      mxHost = mxRecords[0].exchange.replace(/\.$/, '');
    } catch (error: any) {
      throw new Error(`MX lookup failed for ${recipientDomain}: ${error.message}`);
    }

    return nodemailer.createTransport({
      host: mxHost,
      port: 25,
      secure: false,
      name: BOUNCE_DOMAIN,
      tls: {
        rejectUnauthorized: false,
      },
      dkim: this.dkimOptions(dkimDomain) ?? undefined, 
    });
  }
}

export default new OutboundSendService();
