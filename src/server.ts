import dotenv from 'dotenv';
import express from 'express';
import type { Request, Response } from 'express';
import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { SMTPServer } from 'smtp-server';
import type { SMTPServerSession, SMTPServerDataStream, SMTPServerOptions } from 'smtp-server';
import db from './config/database';
import emailParser from './services/emailParser';
import emailStorage from './services/emailStorage';
import logger from './utils/logger';
import nodemailer from 'nodemailer';
import fs from 'fs';


declare module 'smtp-server' {
  interface SMTPServerSession {
    inboxId?: string; // ULID is a string
    virtualEmailId?: string;
    isVirtualEmail?: boolean;
    isAnonymous?: boolean;
  }
}

dotenv.config();

const app = express();
const httpServer = createServer(app);
const io = new SocketIOServer(httpServer, {
  cors: {
    origin: [
      'https://mailvoidr.com',
      'https://app.mailvoidr.com'
    ],
    methods: ['GET', 'POST']
  },
  transports: [
    'websocket',
    'polling'
  ],
  allowEIO3: true

});

const httpPort = 3000;
const smtpPort = parseInt(process.env.SMTP_PORT || '2525', 10);
/** Inbound MTA port (internet senders use 25). Binding may require root/cap_net_bind_service. */
const smtpInboundEnabled =
  process.env.SMTP_INBOUND_ENABLED === 'true' || process.env.SMTP_INBOUND_ENABLED === '1';
const smtpInboundPort = parseInt(process.env.SMTP_INBOUND_PORT || '25', 10);

io.on('connection', (socket) => {
  logger.info('Client connected to WebSocket', { socketId: socket.id });

  // Handle user room joining for real-time email updates
  socket.on('join-user-room', (userId: string) => {
    const roomName = `user-${userId}`;
    socket.join(roomName);
    logger.info('User joined room', { socketId: socket.id, userId, roomName });
  });

  socket.on('disconnect', () => {
    logger.info('Client disconnected from WebSocket', { socketId: socket.id });
  });
});

app.get('/', (req: Request, res: Response) => {
  res.json({
    status: 'running',
    service: 'Mailer SMTP Server',
    smtpPort,
    smtpInboundEnabled,
    ...(smtpInboundEnabled ? { smtpInboundPort } : {}),
    timestamp: new Date().toISOString(),
  });
});


// SMTP Server Configuration
// Note: authOptional is now true to allow virtual email routing by TO address
// Authentication is still checked in onAuth, but anonymous emails can be routed via onRcptTo
const smtpServer = new SMTPServer({
  authOptional: true, // Allow anonymous for virtual email routing
  banner: 'Mailer SMTP Server ',
  secure: false,
  key: fs.readFileSync("/etc/letsencrypt/live/app.mailvoidr.com/privkey.pem"),
  cert: fs.readFileSync("/etc/letsencrypt/live/app.mailvoidr.com/fullchain.pem"),
  ca: fs.readFileSync("/etc/letsencrypt/live/app.mailvoidr.com/fullchain.pem"),

  onConnect(session, callback) {
    logger.info('SMTP client connected', {
      remoteAddress: session.remoteAddress,
      sessionId: session.id,
    });
    callback();
  },

  async onAuth(auth, session, callback) {
    // If auth is optional (development) or no credentials provided, allow anonymous
    // Virtual emails will be routed by TO address in onRcptTo
    if (process.env.ENVIRONMENT === 'development' || !auth?.username || !auth?.password) {
      logger.debug('SMTP authentication skipped - will route by TO address');
      return callback(null, { user: {} }); // Allow anonymous, routing happens in onRcptTo
    }

    const { username, password } = auth;

    try {
      const inboxId = await emailStorage.authenticateInbox(username, password);

      if (!inboxId) {
        return callback(new Error("Invalid username or password"));
      }

      session.inboxId = inboxId;

      return callback(null, { user: { inboxId } });
    } catch (err) {
      return callback(new Error("Authentication failed"));
    }
  },

  onMailFrom(address, session, callback) {
    logger.debug('MAIL FROM', { address: address.address });
    callback();
  },

  async onRcptTo(address, session, callback) {
    const recipientAddress = address.address.toLowerCase();
    logger.debug('RCPT TO', { address: recipientAddress });

    try {
      // Check if this is a virtual email address first (new feature)
      const virtualEmail = await db('virtual_email_addresses')
        .where('email_address', recipientAddress)
        .where('is_active', true)
        .first();

      if (virtualEmail) {
        // Check if anonymous and limit reached
        if (virtualEmail.is_anonymous) {
          const maxEmails = 5;
          if (virtualEmail.email_count >= maxEmails) {
            logger.warn('Anonymous email limit reached', {
              emailAddress: recipientAddress,
              ipAddress: virtualEmail.ip_address,
              emailCount: virtualEmail.email_count,
            });
            return callback(new Error('Email limit reached for this address. Sign up to continue.'));
          }
        }

        // Store virtual email ID for later use in onData
        session.virtualEmailId = virtualEmail.id;
        session.isVirtualEmail = true;
        session.isAnonymous = virtualEmail.is_anonymous;

        logger.info('Virtual email address found', {
          recipientAddress,
          virtualEmailId: virtualEmail.id,
          isAnonymous: virtualEmail.is_anonymous,
        });

        return callback(); // Accept email
      }

      // Fall back to existing auth-based routing (existing inboxes)
      // If session has inboxId from auth, that's fine - we'll use it
      if (session.inboxId) {
        logger.debug('Using authenticated inbox', { inboxId: session.inboxId });
        return callback(); // Accept email for existing inbox
      }

      // No valid routing found - reject
      logger.warn('Unknown recipient address', { recipientAddress });
      return callback(new Error('Unknown recipient address'));
    } catch (error: any) {
      logger.error('Error in onRcptTo', { error: error.message, recipientAddress });
      return callback(new Error('Failed to process recipient'));
    }
  },

  async onData(stream: SMTPServerDataStream, session: SMTPServerSession, callback: (err?: Error | null) => void) {
    try {
      logger.info('📩 Receiving email', {
        sessionId: session.id,
        remoteAddress: session.remoteAddress,
      });

      // Parse the email first (needed for both routing methods)
      const parsedEmail = await emailParser.parseEmail(stream);

      // Validate parsed email
      if (!parsedEmail.messageId || !parsedEmail.from || !parsedEmail.to) {
        logger.error('Invalid email structure', {
          hasMessageId: !!parsedEmail.messageId,
          hasFrom: !!parsedEmail.from,
          hasTo: !!parsedEmail.to,
        });
        return callback(new Error("Invalid email format"));
      }

      let emailId: string;

      // Route 1: Virtual Email Address (new feature - routes by TO address)
      if (session.virtualEmailId && session.isVirtualEmail) {
        const virtualEmailId = session.virtualEmailId;

        // Store email for virtual address
        emailId = await emailStorage.storeEmailForVirtualAddress(parsedEmail, virtualEmailId);

        logger.info('✅ Email stored for virtual address', {
          emailId,
          virtualEmailId,
          subject: parsedEmail.subject,
          size: parsedEmail.size,
        });

        // Update email count for anonymous addresses
        if (session.isAnonymous) {
          await db('virtual_email_addresses')
            .where('id', virtualEmailId)
            .increment('email_count')
            .update({ last_email_at: new Date() });

          // Also update anonymous session
          const virtualEmail = await db('virtual_email_addresses')
            .where('id', virtualEmailId)
            .first();

          if (virtualEmail?.ip_address) {
            // Update anonymous session email count
            await db('anonymous_email_sessions')
              .where('ip_address', virtualEmail.ip_address)
              .increment('email_count')
              .update({ last_used_at: new Date() });
          }

          logger.info('Anonymous email count updated', {
            virtualEmailId,
            ipAddress: virtualEmail?.ip_address,
          });
        }

        // WebSocket notification for virtual emails
        const virtualEmail = await db('virtual_email_addresses')
          .where('id', virtualEmailId)
          .select('user_id', 'workspace_id')
          .first();

        if (virtualEmail) {
          const userIdsToNotify = new Set<string>();

          // Notify owner if authenticated
          if (virtualEmail.user_id) {
            userIdsToNotify.add(String(virtualEmail.user_id));
          }

          // If virtual email belongs to a workspace, notify all workspace members
          if (virtualEmail.workspace_id) {
            // Get workspace owner
            const workspace = await db('workspaces')
              .where('id', virtualEmail.workspace_id)
              .select('owner_id')
              .first();

            if (workspace && workspace.owner_id) {
              userIdsToNotify.add(String(workspace.owner_id));
            }

            // Get all accepted workspace members
            const workspaceMembers = await db('workspace_user')
              .where('workspace_id', virtualEmail.workspace_id)
              .where('status', 'accepted')
              .select('user_id')
              .pluck('user_id') as number[];

            workspaceMembers.forEach((userId: number) => {
              userIdsToNotify.add(String(userId));
            });
          }

          // Emit WebSocket event to all relevant users
          userIdsToNotify.forEach((userId) => {
            io.to(`user-${userId}`).emit('new-email', {
              id: emailId,
              type: 'virtual',
              virtual_email_id: virtualEmailId,
            });
          });

          if (userIdsToNotify.size > 0) {
            logger.info('📤 WebSocket event emitted for virtual email', {
              emailId,
              virtualEmailId,
              notifiedUsers: Array.from(userIdsToNotify),
            });
          }
        }

        return callback(); // Success - email processed
      }

      // Route 2: Existing Inbox System (auth-based routing)
      const inboxId = session.inboxId;

      if (!inboxId) {
        logger.warn('Email received without valid routing', {
          sessionId: session.id,
          hasInboxId: !!session.inboxId,
          hasVirtualEmailId: !!session.virtualEmailId,
        });
        return callback(new Error("No valid routing found for this email"));
      }

      // Validate inbox ID is a string (ULID)
      if (typeof inboxId !== 'string') {
        logger.error('Invalid inbox ID type', { inboxId, type: typeof inboxId });
        return callback(new Error("Invalid inbox configuration"));
      }

      // Store email for existing inbox system
      emailId = await emailStorage.storeEmail(parsedEmail, inboxId);

      logger.info('✅ Email processed successfully', {
        emailId,
        inboxId,
        subject: parsedEmail.subject,
        size: parsedEmail.size,
      });

      // Get inbox and workspace members for WebSocket notification
      // Notify both the inbox owner and all workspace members (if inbox belongs to workspace)
      const inbox = await db('inboxes')
        .where('id', inboxId)
        .select('user_id', 'workspace_id')
        .first();

      if (inbox) {
        const userIdsToNotify = new Set<string>();

        // Always notify the inbox owner
        if (inbox.user_id) {
          userIdsToNotify.add(String(inbox.user_id));
        }

        // If inbox belongs to a workspace, notify all workspace members
        if (inbox.workspace_id) {
          // Get workspace owner
          const workspace = await db('workspaces')
            .where('id', inbox.workspace_id)
            .select('owner_id')
            .first();

          if (workspace && workspace.owner_id) {
            userIdsToNotify.add(String(workspace.owner_id));
          }

          // Get all accepted workspace members
          const workspaceMembers = await db('workspace_user')
            .where('workspace_id', inbox.workspace_id)
            .where('status', 'accepted')
            .select('user_id')
            .pluck('user_id');

          workspaceMembers.forEach((userId: number) => {
            userIdsToNotify.add(String(userId));
          });
        }

        // Emit WebSocket event to all relevant users
        userIdsToNotify.forEach((userId) => {
          io.to(`user-${userId}`).emit('new-email', {
            id: emailId,
          });
        });

        logger.info('📤 WebSocket event emitted', {
          emailId,
          inboxId,
          notifiedUsers: Array.from(userIdsToNotify),
          workspaceId: inbox.workspace_id || null,
        });
      } else {
        logger.warn('Inbox not found for WebSocket notification', { inboxId });
      }

      callback();
    } catch (error: any) {
      logger.error('❌ Failed to process email', {
        error: error.message,
        stack: error.stack,
        sessionId: session.id,
        inboxId: session.inboxId,
      });
      callback(new Error('Failed to process email'));
    }
  },

  // smtp-server invokes this with (session) only — see smtp-connection.js setImmediate(() => this._server.onClose(this.session))
  onClose(session: SMTPServerSession, callback?: (err?: Error | null) => void) {
    logger.info('SMTP client disconnected', { sessionId: session.id });
    if (typeof callback === 'function') {
      callback();
    }
  },
};

const smtpServer = new SMTPServer(smtpServerOptions);
const smtpInboundServer = new SMTPServer(smtpServerOptions);

// Start SMTP Server(s)
smtpServer.listen(smtpPort, () => {
  logger.info(`🚀 SMTP server running on port ${smtpPort}`);
});

if (smtpInboundServer) {
  smtpInboundServer.listen(smtpInboundPort, () => {
    logger.info(`🚀 SMTP inbound (MTA) listening on port ${smtpInboundPort}`);
  });
  smtpInboundServer.on('error', (err: NodeJS.ErrnoException) => {
    logger.error('SMTP inbound server error', {
      message: err.message,
      code: err.code,
      port: smtpInboundPort,
    });
  });
}


// Start HTTP Server with Socket.IO
httpServer.listen(httpPort, () => {
  logger.info(`🌐 HTTP server running on port ${httpPort}`);
  logger.info(`🔌 WebSocket server ready`);
});

function closeAllSmtpServers(done: () => void) {
  let remaining = 1 + (smtpInboundServer ? 1 : 0);
  const onOneClosed = () => {
    remaining -= 1;
    if (remaining === 0) {
      logger.info('All SMTP servers closed');
      done();
    }
  };
  smtpServer.close(onOneClosed);
  if (smtpInboundServer) {
    smtpInboundServer.close(onOneClosed);
  }
}

// Graceful shutdown
process.on('SIGTERM', async () => {
  logger.info('SIGTERM received, shutting down gracefully...');

  closeAllSmtpServers(() => {});

  await db.destroy();
  logger.info('Database connection closed');

  process.exit(0);
});

process.on('SIGINT', async () => {
  logger.info('SIGINT received, shutting down gracefully...');

  closeAllSmtpServers(() => {});

  await db.destroy();
  logger.info('Database connection closed');

  process.exit(0);
});