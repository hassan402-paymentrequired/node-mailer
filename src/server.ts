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


// Extend SMTPServerSession to include custom properties
declare module 'smtp-server' {
  interface SMTPServerSession {
    inboxId?: string | number;
  }
}

// Load environment variables
dotenv.config();

const app = express();
const httpServer = createServer(app);
const io = new SocketIOServer(httpServer, {
  cors: {
    origin: process.env.BACKEND_URL,
    methods: ["GET", "POST"]
  }
});

const httpPort = 3000;
const smtpPort = parseInt(process.env.SMTP_PORT || '2525');

// Socket.IO connection handling
io.on('connection', (socket) => {
  logger.info('Client connected to WebSocket', { socketId: socket.id });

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
  secure: process.env.ENVIRONMENT === 'development' ? false : true,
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
      });

      let inboxId = session.inboxId;

      if (!inboxId) {
        return callback(new Error("User not authenticated"));
      }

      // Parse the email
      const parsedEmail = await emailParser.parseEmail(stream);

      // Store email in database
      const emailId = await emailStorage.storeEmail(parsedEmail, inboxId);

      logger.info('✅ Email processed successfully', {
        emailId,
        inboxId,
        messageId: parsedEmail.messageId,
        subject: parsedEmail.subject,
        from: parsedEmail.from,
        to: parsedEmail.to,
      });

      // Get user_id from inbox to emit to correct room
      const inbox = await db('inboxes')
        .where('id', inboxId)
        .select('user_id')
        .first();

      if (inbox && inbox.user_id) {
        // Emit WebSocket event only to the user who owns this inbox
        io.to(`user-${inbox.user_id}`).emit('new-email', {
          id: emailId,
        });
        logger.info('📤 WebSocket event emitted to user', { userId: inbox.user_id, emailId });
      }

      callback();
    } catch (error: any) {
      logger.error('❌ Failed to process email', {
        error: error.message,
        stack: error.stack,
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