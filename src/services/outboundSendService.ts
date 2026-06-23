import dns from 'dns/promises';
import fs from 'fs';
import net from 'net';
import nodemailer from 'nodemailer';
import db from '../config/database';
import domainValidationService from './domainValidationService';
import { sendCreditService, smtpLogService } from './outboundStorage';
import type { OutboundSendPayload, OutboundSendResult } from '../types/outbound';
import { extractEmailAddresses, normalizeFromAddress } from '../utils/emailAddresses';
import logger from '../utils/logger';
import { ulid } from 'ulid';
import { v4 as uuidv4 } from 'uuid';

const BOUNCE_DOMAIN = process.env.BOUNCE_ADDRESS_DOMAIN || 'app.mailvoidr.com';
const DKIM_SELECTOR = process.env.DKIM_SELECTOR || 'mail';
const DKIM_KEY_PATH = process.env.DKIM_PRIVATE_KEY_PATH || '';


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
      this.dkimPrivateKey = fs.readFileSync(DKIM_KEY_PATH, 'utf8');
      logger.info('DKIM private key loaded for outbound sending');
    } catch (error: any) {
      logger.warn('Failed to load DKIM private key', { error: error.message });
    }
  }

  async send(payload: OutboundSendPayload): Promise<OutboundSendResult> {
    const fromAddress = normalizeFromAddress(payload.fromAddress);
    const to = payload.to.map((address) => address.toLowerCase());
    const cc = (payload.cc ?? []).map((address) => address.toLowerCase());
    const bcc = (payload.bcc ?? []).map((address) => address.toLowerCase());
    const allRecipients = [...new Set([...to, ...cc, ...bcc])];

    if (!fromAddress || to.length === 0) {
      throw new Error('Invalid from or to address');
    }

    if (!(await domainValidationService.isFromAddressAllowed(payload.userId, fromAddress))) {
      throw new Error('Sender domain is not verified');
    }

    if (!(await sendCreditService.canSend(payload.userId))) {
      throw new Error('Insufficient send credits');
    }

    const suppressed = await domainValidationService.findSuppressedRecipients(
      payload.userId,
      allRecipients,
    );

    if (suppressed.length > 0) {
      throw new Error(`Recipient suppressed: ${suppressed.join(', ')}`);
    }

    const emailSendId = payload.emailSendId ?? ulid();
    const existingSend = payload.emailSendId
      ? await db('email_sends').where({ id: emailSendId }).first()
      : null;

    if (payload.emailSendId && !existingSend) {
      throw new Error('Email send record not found');
    }

    if (existingSend && Number(existingSend.user_id) !== payload.userId) {
      throw new Error('Email send does not belong to this user');
    }

    if (existingSend && existingSend.status !== 'queued') {
      throw new Error('Email send already processed');
    }

    const messageId = payload.messageId || existingSend?.message_id || `<${uuidv4()}@${BOUNCE_DOMAIN}>`;
    const returnPath = existingSend?.return_path || `bounce+${emailSendId}@${BOUNCE_DOMAIN}`;
    const workspaceId = existingSend?.workspace_id ?? (await this.resolveWorkspaceId(payload.userId));
    const verifiedDomainId =
      existingSend?.verified_domain_id ??
      (await domainValidationService.findVerifiedDomainId(payload.userId, fromAddress));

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
        status: 'queued',
        message_id: messageId,
        return_path: returnPath,
        source: payload.source,
        credits_used: 0,
        queued_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      });
    }

    try {
      await this.deliver({
        fromAddress,
        to,
        cc,
        bcc,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
        messageId,
        returnPath,
      });

      await sendCreditService.deduct(payload.userId, emailSendId);

      await db('email_sends').where({ id: emailSendId }).update({
        status: 'sent',
        credits_used: 1,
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

      const creditsRemaining = await sendCreditService.getTotalAvailable(payload.userId);

      logger.info('Outbound email sent', {
        emailSendId,
        userId: payload.userId,
        fromAddress,
        to,
        messageId,
      });

      return {
        emailSendId,
        messageId,
        returnPath,
        creditsRemaining,
      };
    } catch (error: any) {
      await db('email_sends').where({ id: emailSendId }).update({
        status: 'failed',
        error_message: error.message,
        updated_at: new Date(),
      });

      await smtpLogService.write({
        userId: payload.userId,
        status: 'failed',
        command: 'SEND',
        ipAddress: payload.ipAddress,
        error: error.message,
      });

      throw error;
    }
  }

  async sendFromParsedEmail(
    userId: number,
    parsed: {
      from: string;
      to: string;
      cc?: string;
      bcc?: string;
      subject: string;
      htmlBody?: string;
      textBody?: string;
      messageId: string;
    },
    ipAddress?: string,
  ): Promise<OutboundSendResult> {
    return this.send({
      userId,
      fromAddress: parsed.from,
      to: extractEmailAddresses(parsed.to),
      cc: extractEmailAddresses(parsed.cc),
      bcc: extractEmailAddresses(parsed.bcc),
      subject: parsed.subject,
      html: parsed.htmlBody,
      text: parsed.textBody,
      messageId: parsed.messageId,
      source: 'smtp',
      ipAddress,
    });
  }

  private async deliver(options: {
    fromAddress: string;
    to: string[];
    cc: string[];
    bcc: string[];
    subject: string;
    html?: string;
    text?: string;
    messageId: string;
    returnPath: string;
  }): Promise<void> {
    const dkimDomain = domainValidationService.dkimSigningDomain(options.fromAddress);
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
          from: options.fromAddress,
          to: options.to.filter((address) => address.split('@')[1] === recipientDomain),
          cc: options.cc.filter((address) => address.split('@')[1] === recipientDomain),
          bcc: options.bcc.filter((address) => address.split('@')[1] === recipientDomain),
          subject: options.subject,
          html: options.html,
          text: options.text,
          messageId: options.messageId,
          envelope: {
            from: options.returnPath,
            to: recipientsOnDomain,
          },
          headers: {
            'Return-Path': options.returnPath,
          },
        });

        transporter.close();
      } catch (error: any) {
        errors.push(error);
        logger.error('MX delivery failed', {
          recipientDomain,
          error: error.message,
        });
      }
    }

    if (errors.length > 0) {
      throw errors[0];
    }
  }

  /**
   * Open a TCP connection to the MX host over IPv6.
   * IPv4 outbound :25 is blocked on our host; nodemailer must not receive a raw IP as `host`
   * (it triggers invalid DNS lookups). We connect by address and pass the socket + hostname.
   */
  private async connectMxOverIpv6(mxHostname: string, port = 25): Promise<{ socket: net.Socket; ipv6: string }> {
    const normalizedHost = mxHostname.replace(/\.$/, '');
    const addresses = await dns.resolve6(normalizedHost);

    if (!addresses?.length) {
      throw new Error(`No IPv6 address found for MX host ${normalizedHost}`);
    }

    const ipv6 = addresses[0];

    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const connection = net.connect({ host: ipv6, port, family: 6 });
      connection.once('connect', () => resolve(connection));
      connection.once('error', reject);
    });

    return { socket, ipv6 };
  }

  private async createMxTransporter(
    recipientDomain: string,
    dkimDomain: string,
  ) {
    try {
      const mxRecords = await dns.resolveMx(recipientDomain);

      if (!mxRecords?.length) {
        throw new Error(`No MX records found for ${recipientDomain}`);
      }

      mxRecords.sort((a, b) => a.priority - b.priority);
      const mxHostname = mxRecords[0].exchange.replace(/\.$/, '');
      const { socket, ipv6 } = await this.connectMxOverIpv6(mxHostname);

      logger.info('MX delivery via IPv6', { recipientDomain, mxHostname, ipv6 });

      return nodemailer.createTransport({
        host: mxHostname,
        port: 25,
        secure: false,
        name: BOUNCE_DOMAIN,
        connection: socket,
        connectionTimeout: 30000,
        greetingTimeout: 30000,
        socketTimeout: 60000,
        tls: {
          rejectUnauthorized: false,
          servername: mxHostname,
        },
        ...(this.dkimPrivateKey
          ? {
              dkim: {
                domainName: dkimDomain,
                keySelector: DKIM_SELECTOR,
                privateKey: this.dkimPrivateKey,
              },
            }
          : {}),
      });
    } catch (error: any) {
      throw new Error(`MX lookup failed for ${recipientDomain}: ${error.message}`);
    }
  }

  private async resolveWorkspaceId(userId: number): Promise<string | null> {
    const user = await db('users').where({ id: userId }).first('selected_workspace_id');

    if (user?.selected_workspace_id) {
      return user.selected_workspace_id as string;
    }

    const workspace = await db('workspaces').where({ owner_id: userId }).first('id');

    return workspace?.id ?? null;
  }
}

export default new OutboundSendService();
