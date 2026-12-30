import dns from 'dns/promises';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import db from '../config/database';
import domainValidationService from './domainValidationService';
import { applyEmailTracking, trackingBaseUrlForProfile } from './emailTrackingService';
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
import MimeNode from 'nodemailer/lib/mime-node';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';
import {
  DeliveryDeferredError,
  DeliveryFailedError,
  formatOutboundDeliveryError,
  isTransientDeliveryError,
} from '../utils/deliveryErrors';
import mtaStsService, { mtaStsMode, mxMatchesPolicy } from './mtaStsService';
import {
  applyRecipientOutcomes,
  ensureRecipientRows,
  failPendingRecipients,
  isPending,
  listRecipientRows,
  type RecipientOutcome,
} from './recipientStore';
import { forwardableHeaders } from '../utils/forwardableHeaders';
import { isCampaignMessage, normalizeMessageType } from '../utils/messageType';
import logger from '../utils/logger';
import { ulid } from 'ulid';
import { v4 as uuidv4 } from 'uuid';
import { assertCampaignSendCapacity } from './campaignSendCap';
import { dkimOptionsFor, logDkimStartup, resolveSendingProfile, type SendingProfile } from './sendingProfile';

const BOUNCE_DOMAIN = process.env.BOUNCE_ADDRESS_DOMAIN || 'app.mailvoidr.com';
const MESSAGE_ID_DOMAIN = (process.env.MAILVOIDR_DOMAIN || 'mailvoidr.com').toLowerCase();
/** How many MX hosts to try per domain before giving up for this attempt. */
const MAX_MX_HOSTS = 5;
/**
 * Stop starting new connections after this long. Laravel's relay request times out
 * at 120s and retries; delivery still running then could reach recipients twice.
 */
const DELIVERY_BUDGET_MS = 90_000;


/**
 * Forward client headers byte-for-byte (prepared) so folding and encoding survive.
 * Repeated headers fall back to a plain list, which nodemailer re-encodes. So does
 * References: nodemailer can't read a prepared one and sends "<[object> <Object]>".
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
      values.length === 1 && key.toLowerCase() !== 'references'
        ? { prepared: true, value: values[0] }
        : values.map((value) => value.replace(/\r?\n[ \t]+/g, ' ')),
    ]),
  );
}

/** 250 → 250; "451 4.7.1 Try later" → 451. */
function replyCode(response?: string): number | undefined {
  const match = response?.match(/^\s*(\d{3})\b/);

  return match ? Number(match[1]) : undefined;
}

/** The way nodemailer writes an address in its results: x..y@a.com becomes "x..y"@a.com. */
function envelopeAddress(address: string): string {
  const [written] = new MimeNode('text/plain').setEnvelope({ to: [address] }).getEnvelope().to;

  return (written || address).toLowerCase();
}

/**
 * Split one domain's result per recipient. A server can accept some RCPTs and
 * reject others (nodemailer's accepted / rejectedErrors); otherwise the whole
 * domain shares the connection's result.
 */
export function recipientOutcomes(
  recipients: string[],
  // rejectedErrors is set by nodemailer's SMTP connection but missing from its types.
  info: (SMTPTransport.SentMessageInfo & { rejectedErrors?: any[] }) | null,
  error?: any,
): RecipientOutcome[] {
  const rejectedErrors: any[] = info?.rejectedErrors ?? error?.rejectedErrors ?? [];
  const rejectedBy = new Map(rejectedErrors.map((rejection) => [envelopeAddress(String(rejection.recipient)), rejection]));
  const accepted = new Set((info?.accepted ?? []).map((address) => envelopeAddress(String(address))));

  return recipients.map((address) => {
    const written = envelopeAddress(address);
    const rejection = rejectedBy.get(written) ?? error;

    if (!rejection && accepted.has(written)) {
      return {
        address,
        status: 'delivered',
        smtpCode: replyCode(info?.response) ?? 250,
        response: info?.response,
      };
    }

    // In neither list: nodemailer left the address out, so nobody received it.
    const failure = rejection ?? new Error('This address is not valid, so the email was not sent to it.');

    return {
      address,
      status: isTransientDeliveryError(failure) ? 'deferred' : 'failed',
      smtpCode: failure?.responseCode,
      response: failure?.response ?? failure?.message,
      error: failure,
    };
  });
}

class OutboundSendService {
  constructor() {
    logDkimStartup();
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

    const workspaceId =
      (existingSend?.workspace_id as string | undefined) ||
      payload.workspaceId ||
      (await planQuotaService.resolveWorkspaceId(payload.userId));

    if (!existingSend) {
      if (!(await domainValidationService.isFromAddressAllowed(
        workspaceId,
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

    const messageType = normalizeMessageType(payload.messageType ?? existingSend?.message_type);
    const profile = resolveSendingProfile(messageType);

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
      workspaceId,
    );

    if (suppressed.length > 0) {
      throw new Error(`Recipient suppressed: ${suppressed.join(', ')}`);
    }

    if (isCampaignMessage(messageType)) {
      assertCampaignSendCapacity(workspaceId, allRecipients.length);
    }

    const messageId = payload.messageId || existingSend?.message_id || `<${uuidv4()}@${MESSAGE_ID_DOMAIN}>`;
    const returnPath = existingSend?.return_path || `bounce+${emailSendId}@${profile.bounceDomain}`;
    const verifiedDomainId =
      existingSend?.verified_domain_id ??
      (await domainValidationService.findVerifiedDomainId(workspaceId, fromAddress));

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
        baseUrl: trackingBaseUrlForProfile(profile.trackingBaseUrl),
      });
    }

    if (!existingSend) {
      await db('email_sends').insert({
        id: emailSendId,
        user_id: payload.userId,
        workspace_id: workspaceId,
        verified_domain_id: verifiedDomainId,
        from_address: fromAddress,
        from_name: payload.fromName?.slice(0, 255) ?? null,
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

      if (payload.attachments?.length) {
        await this.noteAttachments(emailSendId, payload.attachments);
      }

      if (isSmtpPath) {
        await recordEmailSendEvent(emailSendId, 'queued', { source: payload.source });
      }
    }

    await ensureRecipientRows(emailSendId, { to, cc, bcc });

    // Recipients an earlier attempt already settled (delivered, failed, bounced) are skipped.
    const settled = (await listRecipientRows(emailSendId))
      .filter((row) => !isPending(row))
      .map((row) => row.address);

    const outcomes = await this.deliver({
      workspaceId,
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
      skipRecipients: settled,
      profile,
    });

    await applyRecipientOutcomes(emailSendId, outcomes);

    const problems = outcomes.filter((outcome) => outcome.status !== 'delivered');
    const worst = problems.find((outcome) => outcome.status === 'failed') ?? problems[0];
    const deliveryError = worst
      ? formatOutboundDeliveryError(worst.error ?? new Error(worst.response ?? 'Delivery failed'), {
          fromAddress,
          recipientDomain: worst.address.split('@')[1],
        })
      : null;
    const onlyDeferrals = problems.length > 0 && problems.every((outcome) => outcome.status === 'deferred');

    if (problems.some((outcome) => outcome.status === 'deferred')) {
      // Relayed sends are retried by Laravel's SendEmailJob: keep the row queued.
      if (existingSend) {
        logger.warn('[mail.send] Outbound send deferred', {
          emailSendId,
          userId: payload.userId,
          error: deliveryError,
          deferred: problems.filter((outcome) => outcome.status === 'deferred').map((outcome) => outcome.address),
        });

        await db('email_sends').where({ id: emailSendId }).update({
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

        throw new DeliveryDeferredError(deliveryError!, outcomes);
      }

      // SMTP submissions have no retry queue — what's still waiting has failed.
      await failPendingRecipients(emailSendId, `Not retried: ${deliveryError}`);

      for (const outcome of problems) {
        outcome.status = 'failed';
      }
    }

    const rows = await listRecipientRows(emailSendId);
    const reached = rows.filter((row) => row.status === 'delivered' || row.status === 'bounced').length;

    if (isSmtpPath) {
      await this.recordSmtpRecipientEvents(emailSendId, outcomes, reached > 0 && !existingSend?.sent_at);
    }

    if (reached > 0) {
      await db('email_sends').where({ id: emailSendId }).update({
        status: 'sent',
        credits_used: allRecipients.length,
        // Some recipients may still have failed; the send-level error summarises them.
        error_message: deliveryError,
        sent_at: existingSend?.sent_at ?? new Date(),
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
        failedRecipients: problems.map((outcome) => outcome.address),
      });

      return {
        emailSendId,
        messageId,
        returnPath,
        emailUsage,
        recipients: outcomes,
      };
    }

    logger.error('[mail.send] Outbound send failed', {
      emailSendId,
      userId: payload.userId,
      error: deliveryError,
      rawError: worst?.error?.message,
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
      error: deliveryError ?? 'Delivery failed',
    });

    // On the SMTP path a temporary failure where nobody got the mail is answered with
    // 451 — the client's MTA can retry the whole submission.
    if (!existingSend && onlyDeferrals) {
      throw new DeliveryDeferredError(deliveryError!, outcomes);
    }

    throw new DeliveryFailedError(deliveryError ?? 'Delivery failed', outcomes);
  }

  /**
   * Files of SMTP submissions aren't stored. Noting that there were some stops the
   * dashboard from sending the email again without them.
   */
  private async noteAttachments(emailSendId: string, attachments: OutboundAttachment[]): Promise<void> {
    const noted = attachments.map(({ filename, contentType, content, cid }) => ({
      filename,
      content_type: contentType ?? null,
      content_id: cid ?? null,
      size: content.length,
      path: null,
    }));

    try {
      await db('email_sends').where({ id: emailSendId }).update({ attachments: JSON.stringify(noted) });
    } catch (error: any) {
      // The column is missing until Laravel's migration has run. The email must still go out.
      logger.warn('[mail.send] Could not note the attachments', { emailSendId, error: error.message });
    }
  }

  /** Relayed sends get their events from SendEmailJob; SMTP submissions report here. */
  private async recordSmtpRecipientEvents(
    emailSendId: string,
    outcomes: RecipientOutcome[],
    firstDelivery: boolean,
  ): Promise<void> {
    if (firstDelivery) {
      await recordEmailSendEvent(emailSendId, 'sent');
    }

    for (const outcome of outcomes) {
      await recordEmailSendEvent(emailSendId, outcome.status === 'delivered' ? 'delivered' : 'failed', {
        recipient: outcome.address,
        smtp_code: outcome.smtpCode ?? null,
        response: outcome.response ?? null,
      });
    }
  }

  async sendFromParsedEmail(
    userId: number,
    parsed: Pick<
      ParsedEmail,
      'from' | 'fromName' | 'to' | 'cc' | 'bcc' | 'replyTo' | 'subject' | 'htmlBody' | 'textBody' | 'messageId' | 'rawHeaders' | 'attachments'
    >,
    ipAddress?: string,
    sendingAccountId?: string,
    envelopeRecipients: string[] = [],
    workspaceId?: string,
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
      fromName: parsed.fromName,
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
      workspaceId,
    });
  }

  private async deliver(options: {
    workspaceId: string | null;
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
    profile: SendingProfile;
  }): Promise<RecipientOutcome[]> {
    const dkimDomain = await domainValidationService.resolveDkimSigningDomain(
      options.workspaceId,
      options.fromAddress,
    );
    const dkim = dkimOptionsFor(dkimDomain, options.profile);

    if (dkim) {
      logger.info('DKIM signing enabled for delivery', {
        from: options.fromAddress,
        dkimDomain,
        selector: dkim.keySelector,
        messageType: options.profile.messageType,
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

    const outcomes: RecipientOutcome[] = [];
    const deadline = Date.now() + DELIVERY_BUDGET_MS;

    for (const recipientDomain of uniqueDomains) {
      const onDomain = (addresses: string[]) =>
        addresses.filter((address) => domainOf(address) === recipientDomain);
      const recipientsOnDomain = [...new Set([...onDomain(to), ...onDomain(cc), ...onDomain(bcc)])];

      try {
        const info = await this.sendViaMx(recipientDomain, dkim, deadline, {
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

        outcomes.push(...recipientOutcomes(recipientsOnDomain, info));
      } catch (error: any) {
        logger.error('MX delivery failed', {
          recipientDomain,
          fromAddress: options.fromAddress,
          error: error.message,
          responseCode: error.responseCode,
          code: error.code,
          transient: isTransientDeliveryError(error),
        });

        outcomes.push(...recipientOutcomes(recipientsOnDomain, null, error));
      }
    }

    return outcomes;
  }

  /**
   * Try the domain's mail servers in preference order. A temporary failure (4xx,
   * timeout, refused connection) moves on to the next host; a 5xx is the domain's
   * final answer and stops immediately.
   */
  private async sendViaMx(
    recipientDomain: string,
    dkim: ReturnType<typeof dkimOptionsFor>,
    deadline: number,
    mail: SendMailOptions,
  ): Promise<SMTPTransport.SentMessageInfo> {
    let hosts = await this.resolveMxHosts(recipientDomain);
    const strictTls = await this.applyMtaSts(recipientDomain, hosts);

    if (strictTls) {
      hosts = strictTls.hosts;
    }

    let lastError: any;

    for (const host of hosts) {
      if (Date.now() >= deadline) {
        // Stay inside Laravel's relay timeout; the job retries the rest later.
        throw lastError ?? Object.assign(
          new Error(`Delivery time limit reached before contacting ${recipientDomain}`),
          { code: 'ETIMEDOUT' },
        );
      }

      const transporter = this.createTransporter(host, dkim, Boolean(strictTls));

      try {
        return await transporter.sendMail(mail);
      } catch (caught: any) {
        // Under an enforced MTA-STS policy, a TLS/certificate failure is retried later
        // (the policy or certificate may be fixed) instead of failing permanently.
        const error =
          strictTls && !caught.responseCode && !isTransientDeliveryError(caught)
            ? Object.assign(new Error(`MTA-STS: secure connection to ${host} failed: ${caught.message}`), {
                code: 'EMTASTS',
              })
            : caught;
        lastError = error;

        if (!isTransientDeliveryError(error)) {
          throw error;
        }

        logger.warn('MX host failed temporarily', {
          recipientDomain,
          host,
          error: error.message,
          responseCode: error.responseCode,
          code: error.code,
        });
      } finally {
        transporter.close();
      }
    }

    throw lastError;
  }

  /**
   * Look up the domain's MTA-STS policy (only when MTA_STS_MODE is not `off`).
   * Returns the allowed hosts when an `enforce` policy must be applied, else null.
   */
  private async applyMtaSts(recipientDomain: string, hosts: string[]): Promise<{ hosts: string[] } | null> {
    const mode = mtaStsMode();

    if (mode === 'off') {
      return null;
    }

    const policy = await mtaStsService.policyFor(recipientDomain).catch(() => null);

    if (!policy || policy.mode === 'none') {
      return null;
    }

    const allowed = hosts.filter((host) => mxMatchesPolicy(host, policy.mx));

    if (mode === 'report' || policy.mode === 'testing') {
      if (allowed.length < hosts.length) {
        logger.warn('MTA-STS: MX hosts outside the policy (report only, delivery unchanged)', {
          recipientDomain,
          mode,
          policyMode: policy.mode,
          outside: hosts.filter((host) => !allowed.includes(host)),
          policyMx: policy.mx,
        });
      }

      return null;
    }

    if (allowed.length === 0) {
      throw Object.assign(
        new Error(`MTA-STS: none of ${recipientDomain}'s MX hosts match its published policy`),
        { code: 'EMTASTS' },
      );
    }

    return { hosts: allowed };
  }

  /** Mail hosts for a domain, most preferred first (RFC 5321 §5.1). */
  private async resolveMxHosts(recipientDomain: string): Promise<string[]> {
    const lookupFailed = (error: any) =>
      // Keep the DNS error code so transient lookups (ETIMEOUT, ESERVFAIL) get retried.
      Object.assign(new Error(`MX lookup failed for ${recipientDomain}: ${error.message}`), {
        code: error.code,
      });

    let records: { exchange: string; priority: number }[];

    try {
      records = await dns.resolveMx(recipientDomain);
    } catch (error: any) {
      if (error.code === 'ENODATA') {
        return this.implicitMxHost(recipientDomain);
      }

      throw lookupFailed(error);
    }

    if (records.length === 0) {
      return this.implicitMxHost(recipientDomain);
    }

    // Null MX (RFC 7505): the domain explicitly accepts no mail.
    if (records.length === 1 && records[0].exchange.replace(/\.$/, '') === '') {
      throw new Error(`${recipientDomain} does not accept email (null MX record)`);
    }

    // Equal-priority hosts are shuffled to spread load, as RFC 5321 asks.
    return records
      .map((record) => ({ ...record, tiebreak: Math.random() }))
      .sort((a, b) => a.priority - b.priority || a.tiebreak - b.tiebreak)
      .map((record) => record.exchange.replace(/\.$/, ''))
      .filter(Boolean)
      .slice(0, MAX_MX_HOSTS);
  }

  /** No MX records: the domain itself is the mail host, if it has an address. */
  private async implicitMxHost(recipientDomain: string): Promise<string[]> {
    const [ipv4, ipv6] = await Promise.allSettled([
      dns.resolve4(recipientDomain),
      dns.resolve6(recipientDomain),
    ]);
    const hasAddress = [ipv4, ipv6].some(
      (result) => result.status === 'fulfilled' && result.value.length > 0,
    );

    if (hasAddress) {
      return [recipientDomain];
    }

    const lookupError = [ipv4, ipv6]
      .map((result) => (result.status === 'rejected' ? result.reason : null))
      .find((reason) => reason && isTransientDeliveryError(reason));

    if (lookupError) {
      throw Object.assign(new Error(`Address lookup failed for ${recipientDomain}: ${lookupError.message}`), {
        code: lookupError.code,
      });
    }

    throw new Error(`No MX records found for ${recipientDomain} and it has no address to deliver to`);
  }

  private createTransporter(host: string, dkim: ReturnType<typeof dkimOptionsFor>, strictTls = false) {
    return nodemailer.createTransport({
      host,
      port: 25,
      secure: false,
      name: BOUNCE_DOMAIN,
      // nodemailer defaults (2 min connect, 10 min idle) would blow the relay's time budget.
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
      // Opportunistic STARTTLS without certificate checks (the norm between mail servers),
      // unless an enforced MTA-STS policy requires verified TLS.
      requireTLS: strictTls,
      tls: {
        rejectUnauthorized: strictTls,
      },
      dkim,
    });
  }
}

export default new OutboundSendService();
