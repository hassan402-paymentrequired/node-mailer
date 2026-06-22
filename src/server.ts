import './loadEnv';
import { createServer } from 'http';
import type { SMTPServer } from 'smtp-server';
import { serverEnv } from './config/serverEnv';
import { createHttpApp } from './httpApp';
import { createInboundSmtpServer } from './inboundSmtpServer';
import { createInternalRelayApp } from './internalRelayServer';
import { createOutboundSmtpServer } from './outboundSmtpServer';
import { registerGracefulShutdown } from './shutdown';
import { createSocketServer } from './socketServer';
import logger from './utils/logger';

const app = createHttpApp();
const httpServer = createServer(app);
const io = createSocketServer(httpServer);

const smtpServer = createInboundSmtpServer(io);
const smtpInboundServer = serverEnv.smtpInboundEnabled ? createInboundSmtpServer(io) : null;
const smtpOutboundServer = serverEnv.smtpOutboundEnabled ? createOutboundSmtpServer() : null;
const internalRelayApp = createInternalRelayApp();

function listenSmtpServer(
  server: SMTPServer,
  port: number,
  label: string,
): void {
  server.listen(port, () => {
    logger.info(label, { port });
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    logger.error('SMTP server error', {
      message: err.message,
      code: err.code,
      port,
    });
  });
}

listenSmtpServer(smtpServer, serverEnv.smtpPort, `🚀 SMTP server running on port ${serverEnv.smtpPort}`);

if (smtpInboundServer) {
  listenSmtpServer(
    smtpInboundServer,
    serverEnv.smtpInboundPort,
    `🚀 SMTP inbound (MTA) listening on port ${serverEnv.smtpInboundPort}`,
  );
}

if (smtpOutboundServer) {
  listenSmtpServer(
    smtpOutboundServer,
    serverEnv.smtpOutboundPort,
    `📤 Outbound live SMTP listening on port ${serverEnv.smtpOutboundPort}`,
  );
}

internalRelayApp.listen(serverEnv.internalRelayPort, () => {
  logger.info(`🔒 Internal relay API listening on port ${serverEnv.internalRelayPort}`);
});

httpServer.listen(serverEnv.httpPort, () => {
  logger.info(`🌐 HTTP server running on port ${serverEnv.httpPort}`);
  logger.info('🔌 WebSocket server ready');
});

registerGracefulShutdown([smtpServer, smtpInboundServer, smtpOutboundServer]);
