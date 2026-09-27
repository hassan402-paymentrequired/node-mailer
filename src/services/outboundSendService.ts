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
import {
  DeliveryDeferredError,
  formatOutboundDeliveryError,
  isTransientDeliveryError,
} from '../utils/deliveryErrors';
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

interface DeliveryOutcome {
  delivered: string[];
  failures: { domain: string; recipients: string[]; error: any; transient: boolean }[];
}

function parseJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value;
  }

  if (typeof value !== 'string' || value === '') {
    return [];
  }

  try {
    const parsed = JSON.parse(value);

    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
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

    // Relayed sends were quota-checked by Laravel and their row is already counted
    // in monthlyEmailCount — checking again would count them twice.
    if (!existingSend) {
      await planQuotaService.assertCanSend(workspaceId, allRecipients.length);
    }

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

    const alreadyDelivered = parseJsonArray(existingSend?.delivered_recipients);

    const outcome = await this.deliver({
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
      skipRecipients: alreadyDelivered,
    });

    const deliveredRecipients = [...new Set([...alreadyDelivered, ...outcome.delivered])];

    if (outcome.failures.length === 0) {
      await db('email_sends').where({ id: emailSendId }).update({
        status: 'sent',
        credits_used: allRecipients.length,
        delivered_recipients: JSON.stringify(deliveredRecipients),
        error_message: null,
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
        retried: alreadyDelivered.length > 0,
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
    }

    const firstFailure = outcome.failures.find((failure) => !failure.transient) ?? outcome.failures[0];
    const deliveryError = formatOutboundDeliveryError(firstFailure.error, {
      fromAddress,
      recipientDomain: firstFailure.domain,
    });
    const allTransient = outcome.failures.every((failure) => failure.transient);

    // Relayed sends are retried by Laravel's SendEmailJob: keep the row queued and
    // remember who already has it so the retry doesn't send duplicates.
    if (allTransient && existingSend) {
      logger.warn('[mail.send] Outbound send deferred', {
        emailSendId,
        userId: payload.userId,
        error: deliveryError,
        pendingDomains: outcome.failures.map((failure) => failure.domain),
      });

      await db('email_sends').where({ id: emailSendId }).update({
        delivered_recipients: JSON.stringify(deliveredRecipients),
        error_message: deliveryError,
        updated_at: new Date(),
      });

      await smtpLogService.write({
        userId: payload.userId,
        status: 'failed',
        command: 'SEND',
        ipAddress: payload.ipAddress,
        error: `Deferred: ${deliveryError}`,
      });

      throw new DeliveryDeferredError(deliveryError);
    }

    logger.error('[mail.send] Outbound send failed', {
      emailSendId,
      userId: payload.userId,
      error: deliveryError,
      rawError: firstFailure.error.message,
    });

    await db('email_sends').where({ id: emailSendId }).update({
      status: 'failed',
      delivered_recipients: deliveredRecipients.length ? JSON.stringify(deliveredRecipients) : null,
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

    // Nothing is queued on the SMTP path, so a temporary failure where nobody got the
    // mail is answered with 451 — the client's MTA can retry the whole submission.
    if (allTransient && deliveredRecipients.length === 0) {
      throw new DeliveryDeferredError(deliveryError);
    }

    throw new Error(deliveryError);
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
    /** Recipients a previous attempt already delivered to. */
    skipRecipients?: string[];
  }): Promise<DeliveryOutcome> {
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

    const skip = new Set(options.skipRecipients ?? []);
    const pending = (addresses: string[]) => addresses.filter((address) => !skip.has(address));
    const to = pending(options.to);
    const cc = pending(options.cc);
    const bcc = pending(options.bcc);
    const domainOf = (address: string) => address.split('@')[1];
    const uniqueDomains = [...new Set([...to, ...cc, ...bcc].map(domainOf))];

    const outcome: DeliveryOutcome = { delivered: [], failures: [] };

    for (const recipientDomain of uniqueDomains) {
      const onDomain = (addresses: string[]) =>
        addresses.filter((address) => domainOf(address) === recipientDomain);
      const recipientsOnDomain = [...new Set([...onDomain(to), ...onDomain(cc), ...onDomain(bcc)])];
      let transporter: nodemailer.Transporter | undefined;

      try {
        transporter = await this.createMxTransporter(recipientDomain, dkimDomain);

        await transporter.sendMail({
          from: options.fromName
            ? { name: options.fromName, address: options.fromAddress }
            : options.fromAddress,
          // Headers show the full original To/Cc (as on any mail client); who actually
          // receives this copy is decided by the envelope. Bcc never goes in the headers.
          to: options.to,
          cc: options.cc.length ? options.cc : undefined,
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

        outcome.delivered.push(...recipientsOnDomain);
      } catch (error: any) {
        const transient = isTransientDeliveryError(error);

        outcome.failures.push({ domain: recipientDomain, recipients: recipientsOnDomain, error, transient });
        logger.error('MX delivery failed', {
          recipientDomain,
          fromAddress: options.fromAddress,
          error: error.message,
          responseCode: error.responseCode,
          code: error.code,
          transient,
        });
      } finally {
        transporter?.close();
      }
    }

    return outcome;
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
      // Keep the DNS error code so transient lookups (ETIMEOUT, ESERVFAIL) get retried.
      throw Object.assign(new Error(`MX lookup failed for ${recipientDomain}: ${error.message}`), {
        code: error.code,
      });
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
