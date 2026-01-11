import dotenv from 'dotenv';
import express from 'express';
import type { Request, Response } from 'express';
import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { SMTPServer } from 'smtp-server';
import type { SMTPServerSession } from 'smtp-server';
import { Readable } from 'stream';
import db from './config/database';
import emailParser from './services/emailParser';
import emailStorage from './services/emailStorage';
import logger from './utils/logger';
import nodemailer from 'nodemailer';
import fs from 'fs';


declare module 'smtp-server' {
  interface SMTPServerSession {
    inboxId?: string; // ULID is a string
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
const smtpPort = parseInt(process.env.SMTP_PORT || '2525');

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
    timestamp: new Date().toISOString(),
  });
});


// SMTP Server Configuration
const smtpServer = new SMTPServer({
  authOptional: process.env.ENVIRONMENT === 'development' ? true : false,
  banner: 'Mailer SMTP Server ',
  secure: process.env.ENVIRONMENT === 'development' ? true : false,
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

  onRcptTo(address, session, callback) {
    logger.debug('RCPT TO', { address: address.address });
    callback();
  },

  async onData(stream: Readable, session: any, callback: (err?: Error | null) => void) {
    try {
      logger.info('📩 Receiving email', {
        sessionId: session.id,
        remoteAddress: session.remoteAddress,
      });

      let inboxId = session.inboxId;

      if (!inboxId) {
        logger.warn('Email received without authentication', { sessionId: session.id });
        return callback(new Error("User not authenticated"));
      }

      // Validate inbox ID is a string (ULID)
      if (typeof inboxId !== 'string') {
        logger.error('Invalid inbox ID type', { inboxId, type: typeof inboxId });
        return callback(new Error("Invalid inbox configuration"));
      }

      // Parse the email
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

      const emailId = await emailStorage.storeEmail(parsedEmail, inboxId);

      logger.info('✅ Email processed successfully', {
        emailId,
        inboxId,
        subject: parsedEmail.subject,
        size: parsedEmail.size,
      });

      // Get inbox user for WebSocket notification
      const inbox = await db('inboxes')
        .where('id', inboxId)
        .select('user_id')
        .first();

      if (inbox && inbox.user_id) {
        io.to(`user-${inbox.user_id}`).emit('new-email', {
          id: emailId,
        });
        logger.info('📤 WebSocket event emitted to user', { userId: inbox.user_id, emailId });
      } else {
        logger.warn('Inbox user not found for WebSocket notification', { inboxId });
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

  onClose(session) {
    logger.info('SMTP client disconnected', { sessionId: session.id });
  },
});

// Start SMTP Server
smtpServer.listen(smtpPort, () => {
  logger.info(`🚀 SMTP server running on port ${smtpPort}`);
});

// Start HTTP Server with Socket.IO
httpServer.listen(httpPort, () => {
  logger.info(`🌐 HTTP server running on port ${httpPort}`);
  logger.info(`🔌 WebSocket server ready`);
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  logger.info('SIGTERM received, shutting down gracefully...');

  smtpServer.close(() => {
    logger.info('SMTP server closed');
  });

  await db.destroy();
  logger.info('Database connection closed');

  process.exit(0);
});

process.on('SIGINT', async () => {
  logger.info('SIGINT received, shutting down gracefully...');

  smtpServer.close(() => {
    logger.info('SMTP server closed');
  });

  await db.destroy();
  logger.info('Database connection closed');

  process.exit(0);
});