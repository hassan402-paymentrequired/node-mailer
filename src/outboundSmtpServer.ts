import { SMTPServer } from 'smtp-server';
import type { SMTPServerSession, SMTPServerDataStream, SMTPServerOptions } from 'smtp-server';
import emailParser from './services/emailParser';
import domainValidationService from './services/domainValidationService';
import outboundSendService from './services/outboundSendService';
import planQuotaService from './services/planQuotaService';
import { sendingAccountStorage, smtpLogService } from './services/outboundStorage';
import { extractEmailAddresses, normalizeFromAddress } from './utils/emailAddresses';
import {
  isSandboxUsername,
  sandboxCredentialsOnLivePortMessage,
} from './utils/smtpCredentialHints';
import logger from './utils/logger';
import { smtpLimits } from './config/smtpLimits';
import { loadSmtpTlsOptions } from './config/smtpTlsOptions';




declare module 'smtp-server' {
  interface SMTPServerSession {
    sendingUserId?: number;
    sendingAccountId?: string;
    /** Workspace the SMTP login belongs to. Mail, quota and suppressions use it. */
    sendingWorkspaceId?: string;
    outboundFromAddress?: string;
    outboundRecipients?: string[];
  }
}

function smtpError(message: string, responseCode: number): Error {
  return Object.assign(new Error(message), { responseCode });
}

export function createOutboundSmtpServerOptions(): SMTPServerOptions {
  return {
    authOptional: false,
    banner: 'Mailvoidr Live SMTP',
    secure: false,
    ...loadSmtpTlsOptions(),
    size: smtpLimits.maxMessageBytes,
    maxClients: smtpLimits.maxClients,

    onConnect(session, callback) {
      logger.info('Outbound SMTP client connected', {
        remoteAddress: session.remoteAddress,
        sessionId: session.id,
      });
      callback();
    },

    async onAuth(auth, session, callback) {
      if (!auth?.username || !auth?.password) {
        return callback(new Error('Authentication required'));
      }

      try {
        const account = await sendingAccountStorage.authenticate(auth.username, auth.password);

        if (!account) {
          const authError = isSandboxUsername(auth.username)
            ? sandboxCredentialsOnLivePortMessage()
            : 'Invalid username or password for live SMTP (port 2525). Use the username and password from Dashboard → SMTP → Live tab.';

          await smtpLogService.write({
            status: 'failed',
            command: 'AUTH',
            ipAddress: session.remoteAddress,
            error: authError,
          });

          return callback(new Error(authError));
        }

        if (
          account.workspaceId
          && !(await planQuotaService.canAccessWorkspace(account.userId, account.workspaceId))
        ) {
          return callback(new Error('You no longer have access to the workspace for these SMTP credentials'));
        }

        session.sendingUserId = account.userId;
        session.sendingAccountId = account.id;
        session.sendingWorkspaceId = account.workspaceId;

        return callback(null, { user: { userId: account.userId } });
      } catch {
        return callback(new Error('Authentication failed'));
      }
    },

    async onMailFrom(address, session, callback) {
      const fromAddress = normalizeFromAddress(address.address);

      if (!session.sendingUserId) {
        return callback(new Error('Authentication required'));
      }

      try {
        // Sign-in is only checked once, so a connection left open must not outlive a suspension.
        if (!(await sendingAccountStorage.isActive(session.sendingAccountId))) {
          return callback(smtpError('Live sending is switched off for this account', 535));
        }

        if (
          session.sendingWorkspaceId
          && !(await planQuotaService.canAccessWorkspace(session.sendingUserId, session.sendingWorkspaceId))
        ) {
          return callback(smtpError('You no longer have access to the workspace for these SMTP credentials', 535));
        }

        if (!(await domainValidationService.isFromAddressAllowed(
          session.sendingWorkspaceId ?? (await planQuotaService.resolveWorkspaceId(session.sendingUserId)),
          fromAddress,
          session.remoteAddress,
          session.sendingAccountId,
        ))) {
          await smtpLogService.write({
            userId: session.sendingUserId,
            status: 'failed',
            command: 'MAIL FROM',
            ipAddress: session.remoteAddress,
            error: 'Sender domain is not verified and IP is not whitelisted',
          });

          return callback(new Error('Sender domain is not verified. Verify your domain or whitelist your server IP.'));
        }

        if (!(await planQuotaService.hasQuotaRemaining(session.sendingUserId, session.sendingWorkspaceId))) {
          await smtpLogService.write({
            userId: session.sendingUserId,
            status: 'failed',
            command: 'MAIL FROM',
            ipAddress: session.remoteAddress,
            error: 'Monthly email plan limit reached',
          });

          return callback(new Error('Monthly email plan limit reached'));
        }

        session.outboundFromAddress = fromAddress;
        session.outboundRecipients = [];

        return callback();
      } catch (error: any) {
        return callback(new Error(error.message || 'Failed to validate sender'));
      }
    },

    async onRcptTo(address, session, callback) {
      if (!session.sendingUserId) {
        return callback(new Error('Authentication required'));
      }

      const recipient = address.address.toLowerCase();
      session.outboundRecipients = [...(session.outboundRecipients ?? []), recipient];

      try {
        const suppressed = await domainValidationService.findSuppressedRecipients(
          session.sendingUserId,
          [recipient],
          session.sendingWorkspaceId,
        );

        if (suppressed.length > 0) {
          return callback(new Error(`Recipient suppressed: ${recipient}`));
        }

        return callback();
      } catch (error: any) {
        return callback(new Error(error.message || 'Failed to validate recipient'));
      }
    },

    async onData(stream: SMTPServerDataStream, session: SMTPServerSession, callback) {
      if (!session.sendingUserId) {
        return callback(new Error('Authentication required'));
      }

      try {
        // Keep cid: links so inline images go out as related parts, not data: URIs.
        const parsed = await emailParser.parseEmail(stream, {
          keepCidLinks: true,
          maxBytes: smtpLimits.maxMessageBytes,
        });
        const fromAddress = normalizeFromAddress(parsed.from);
        const expectedFrom = session.outboundFromAddress;

        if (expectedFrom && fromAddress !== expectedFrom) {
          return callback(smtpError('From address does not match MAIL FROM', 550));
        }

        const envelopeRecipients = session.outboundRecipients ?? [];
        const parsedRecipients = extractEmailAddresses(parsed.to);

        if (envelopeRecipients.length === 0 && parsedRecipients.length === 0) {
          return callback(smtpError('No recipients specified', 554));
        }

        await outboundSendService.sendFromParsedEmail(
          session.sendingUserId,
          parsed,
          session.remoteAddress,
          session.sendingAccountId,
          envelopeRecipients,
          session.sendingWorkspaceId,
        );

        return callback();
      } catch (error: any) {
        const message = error?.message || 'Failed to send email';

        logger.error('Outbound SMTP send failed', {
          userId: session.sendingUserId,
          error: message,
        });

        // smtp-server answers DATA errors with 450 (try again) unless told otherwise, which
        // made clients retry permanent failures. Only deferrals and rate limits are temporary.
        const responseCode =
          error?.responseCode ?? (/rate limit/i.test(message) ? 451 : 550);

        return callback(smtpError(message, responseCode));
      }
    },

    onClose(session: SMTPServerSession, callback?: (err?: Error | null) => void) {
      logger.info('Outbound SMTP client disconnected', { sessionId: session.id });

      if (typeof callback === 'function') {
        callback();
      }
    },
  };
}

export function createOutboundSmtpServer(): SMTPServer {
  return new SMTPServer(createOutboundSmtpServerOptions());
}
