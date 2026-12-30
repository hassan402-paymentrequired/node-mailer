import type { Server as SocketIOServer } from 'socket.io';
import type { SMTPServerSession, SMTPServerDataStream, SMTPServerOptions } from 'smtp-server';
import { SMTPServer } from 'smtp-server';
import './types/inboundSmtp';
import emailParser from './services/emailParser';
import emailStorage from './services/emailStorage';
import {
  deliverBounceEmail,
  deliverInboxEmail,
  deliverVirtualEmail,
  resolveVirtualRecipient,
} from './services/inboundEmailDelivery';
import { deliverToSupportInbox } from './services/supportInboxDelivery';
import { deliverSupportReply } from './services/supportReplyDelivery';
import { parseBounceRecipient } from './utils/bounceAddress';
import { isSupportInbox } from './utils/supportInbox';
import { isSupportReplyAddress } from './utils/supportReplyAddress';
import {
  isLiveUsername,
  liveCredentialsOnSandboxPortMessage,
} from './utils/smtpCredentialHints';
import logger from './utils/logger';
import { smtpLimits } from './config/smtpLimits';
import { loadSmtpTlsOptions } from './config/smtpTlsOptions';

/** Accept any credentials and route by recipient only — local development, never production. */
const authBypass = process.env.SMTP_SANDBOX_AUTH_BYPASS === 'true';

if (authBypass) {
  logger.warn('SMTP_SANDBOX_AUTH_BYPASS=true — sandbox SMTP accepts any credentials');
}
export function createInboundSmtpServerOptions(io: SocketIOServer): SMTPServerOptions {
  return {
    authOptional: true,
    banner: 'Mailvoidr Sandbox SMTP',
    secure: false,
    ...loadSmtpTlsOptions(),
    size: smtpLimits.maxMessageBytes,
    maxClients: smtpLimits.maxClients,

    onConnect(session, callback) {
      logger.info('SMTP client connected', {
        remoteAddress: session.remoteAddress,
        sessionId: session.id,
      });
      callback();
    },

    async onAuth(auth, session, callback) {
      if (authBypass || !auth?.username || !auth?.password) {
        logger.debug('SMTP authentication skipped - will route by TO address');
        return callback(null, { user: {} });
      }

      try {
        const inboxId = await emailStorage.authenticateInbox(auth.username, auth.password);

        if (!inboxId) {
          const authError = isLiveUsername(auth.username)
            ? liveCredentialsOnSandboxPortMessage()
            : 'Invalid username or password for sandbox inbox (port 587). Check credentials in Dashboard → SMTP → Test tab.';

          return callback(new Error(authError));
        }

        session.inboxId = inboxId;

        return callback(null, { user: { inboxId } });
      } catch {
        return callback(new Error('Authentication failed'));
      }
    },

    onMailFrom(address, session, callback) {
      // One connection can carry several emails. Only the signed-in inbox stays the same.
      session.supportReplyAddress = undefined;
      session.supportInbox = undefined;
      session.isBounce = undefined;
      session.bounceEmailSendId = undefined;
      session.virtualEmailId = undefined;
      session.isVirtualEmail = undefined;
      session.isAnonymous = undefined;
      logger.debug('MAIL FROM', { address: address.address });
      callback();
    },

    async onRcptTo(address, session, callback) {
      const recipientAddress = address.address.toLowerCase();
      logger.debug('RCPT TO', { address: recipientAddress });

      // Someone signed in to a sandbox is testing. Their email is caught there, whoever it is for.
      const forInbox = isSupportInbox(recipientAddress) && !session.inboxId;
      const forSupport = forInbox || isSupportReplyAddress(recipientAddress);

      // Mail for support travels alone. The sending server delivers any other recipient right after.
      if (session.supportReplyAddress || session.supportInbox || (forSupport && session.envelope.rcptTo.length > 0)) {
        return callback(Object.assign(new Error('Too many recipients, send the rest separately'), { responseCode: 452 }));
      }

      if (isSupportReplyAddress(recipientAddress)) {
        session.supportReplyAddress = recipientAddress;
        return callback();
      }

      if (forInbox) {
        session.supportInbox = recipientAddress;
        return callback();
      }

      try {
        const bounceRoute = parseBounceRecipient(recipientAddress);

        if (bounceRoute) {
          session.isBounce = true;
          session.bounceEmailSendId = bounceRoute.emailSendId;

          logger.info('Bounce VERP address accepted', {
            recipientAddress,
            emailSendId: bounceRoute.emailSendId,
          });

          return callback();
        }

        if (await resolveVirtualRecipient(recipientAddress, session)) {
          return callback();
        }

        if (session.inboxId) {
          logger.debug('Using authenticated inbox', { inboxId: session.inboxId });
          return callback();
        }

        logger.warn('Unknown recipient address', { recipientAddress });
        return callback(new Error('Unknown recipient address'));
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to process recipient';
        logger.error('Error in onRcptTo', { error: message, recipientAddress });
        return callback(new Error(message));
      }
    },

    async onData(
      stream: SMTPServerDataStream,
      session: SMTPServerSession,
      callback: (err?: Error | null) => void,
    ) {
      try {
        logger.info('📩 Receiving email', {
          sessionId: session.id,
          remoteAddress: session.remoteAddress,
        });

        const parsedEmail = await emailParser.parseEmail(stream, { maxBytes: smtpLimits.maxMessageBytes });

        if (session.supportReplyAddress) {
          await deliverSupportReply(session, parsedEmail);
          return callback();
        }

        if (session.supportInbox) {
          await deliverToSupportInbox(session, parsedEmail);
          return callback();
        }

        if (session.isBounce && session.bounceEmailSendId) {
          await deliverBounceEmail(session.bounceEmailSendId, parsedEmail);
          return callback();
        }

        if (!parsedEmail.messageId || !parsedEmail.from || !parsedEmail.to) {
          logger.error('Invalid email structure', {
            hasMessageId: !!parsedEmail.messageId,
            hasFrom: !!parsedEmail.from,
            hasTo: !!parsedEmail.to,
          });
          return callback(new Error('Invalid email format'));
        }

        if (session.virtualEmailId && session.isVirtualEmail) {
          await deliverVirtualEmail(session, parsedEmail, io);
          return callback();
        }

        if (!session.inboxId) {
          logger.warn('Email received without valid routing', {
            sessionId: session.id,
            hasInboxId: !!session.inboxId,
            hasVirtualEmailId: !!session.virtualEmailId,
          });
          return callback(new Error('No valid routing found for this email'));
        }

        await deliverInboxEmail(session, parsedEmail, io);
        callback();
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to process email';
        const stack = error instanceof Error ? error.stack : undefined;

        logger.error('❌ Failed to process email', {
          error: message,
          stack,
          sessionId: session.id,
          inboxId: session.inboxId,
        });

        // Keep explicit reply codes (552 too large); anything else stays generic.
        const responseCode = (error as { responseCode?: number })?.responseCode;
        callback(
          responseCode
            ? Object.assign(new Error(message), { responseCode })
            : new Error('Failed to process email'),
        );
      }
    },

    onClose(session: SMTPServerSession, callback?: (err?: Error | null) => void) {
      logger.info('SMTP client disconnected', { sessionId: session.id });
      if (typeof callback === 'function') {
        callback();
      }
    },
  };
}

export function createInboundSmtpServer(io: SocketIOServer): SMTPServer {
  return new SMTPServer(createInboundSmtpServerOptions(io));
}
