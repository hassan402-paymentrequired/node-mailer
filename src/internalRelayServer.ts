import express from 'express';
import type { Request, Response } from 'express';
import outboundSendService from './services/outboundSendService';
import logger from './utils/logger';

const INTERNAL_RELAY_SECRET = process.env.INTERNAL_RELAY_SECRET || '';

function authenticateInternal(req: Request, res: Response, next: () => void) {
  if (!INTERNAL_RELAY_SECRET) {
    res.status(503).json({ success: false, error: 'Internal relay not configured' });

    return;
  }

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';

  if (token !== INTERNAL_RELAY_SECRET) {
    res.status(401).json({ success: false, error: 'Unauthorized' });

    return;
  }

  next();
}

export function createInternalRelayApp() {
  const app = express();

  app.use(express.json({ limit: '10mb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'mailvoidr-internal-relay' });
  });

  app.post('/relay', authenticateInternal, async (req, res) => {
    try {
      const { user_id, email_send_id, from, to, cc, bcc, subject, html, text, message_id, reply_to } = req.body;

      if (!user_id || !from || !to || !Array.isArray(to) || to.length === 0) {
        res.status(422).json({ success: false, error: 'user_id, from, and to[] are required' });

        return;
      }

      const result = await outboundSendService.send({
        userId: Number(user_id),
        emailSendId: email_send_id,
        fromAddress: from,
        to,
        cc,
        bcc,
        subject: subject || '(No Subject)',
        html,
        text,
        messageId: message_id,
        source: 'api',
        ipAddress: req.ip,
      });

      res.status(200).json({
        success: true,
        id: result.emailSendId,
        message_id: result.messageId,
        credits_remaining: result.creditsRemaining,
      });
    } catch (error: any) {
      logger.error('Internal relay send failed', { error: error.message });

      const status = error.message?.includes('credits') ? 402 : 422;

      res.status(status).json({
        success: false,
        error: error.message || 'Send failed',
      });
    }
  });

  return app;
}
