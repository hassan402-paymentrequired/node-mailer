import express from 'express';
import type { Request, Response } from 'express';
import { serverEnv } from './config/serverEnv';

export function createHttpApp() {
  const app = express();

  app.get('/', (_req: Request, res: Response) => {
    res.json({
      status: 'running',
      service: 'Mailer SMTP Server',
      smtpPort: serverEnv.smtpPort,
      smtpInboundEnabled: serverEnv.smtpInboundEnabled,
      smtpOutboundEnabled: serverEnv.smtpOutboundEnabled,
      ...(serverEnv.smtpInboundEnabled ? { smtpInboundPort: serverEnv.smtpInboundPort } : {}),
      ...(serverEnv.smtpOutboundEnabled ? { smtpOutboundPort: serverEnv.smtpOutboundPort } : {}),
      internalRelayPort: serverEnv.internalRelayPort,
      timestamp: new Date().toISOString(),
    });
  });

  return app;
}
