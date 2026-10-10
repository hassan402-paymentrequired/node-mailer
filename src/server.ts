import "./loadEnv";
import { createServer } from "http";
import type { SMTPServer } from "smtp-server";
import { serverEnv } from "./config/serverEnv";
import { createHttpApp } from "./httpApp";
import { createInboundSmtpServer } from "./inboundSmtpServer";
import { createInternalRelayApp } from "./internalRelayServer";
import { createOutboundSmtpServer } from "./outboundSmtpServer";
import { registerGracefulShutdown } from "./shutdown";
import { createSocketServer } from "./socketServer";
import logger from "./utils/logger";

const app = createHttpApp();
const httpServer = createServer(app);
const io = createSocketServer(httpServer);

const smtpSandboxServers = serverEnv.smtpPorts.map(() =>
  createInboundSmtpServer(io)
);
const smtpInboundServer = serverEnv.smtpInboundEnabled
  ? createInboundSmtpServer(io)
  : null;
const smtpOutboundServers = serverEnv.smtpOutboundEnabled
  ? [
      createOutboundSmtpServer(),
      ...serverEnv.smtpOutboundAltPorts.map(() => createOutboundSmtpServer()),
    ]
  : [];
const internalRelayApp = createInternalRelayApp();

function listenSmtpServer(
  server: SMTPServer,
  port: number,
  label: string
): void {
  server.listen(port, () => {
    logger.info(label, { port });
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    logger.error("SMTP server error", {
      message: err.message,
      code: err.code,
      port,
    });
  });
}

if (smtpSandboxServers.length) {
  serverEnv.smtpPorts.forEach((port, index) => {
    listenSmtpServer(
      smtpSandboxServers[index],
      port,
      `🚀 SMTP server running on port ${port}`
    );
  });
}

if (smtpInboundServer) {
  listenSmtpServer(
    smtpInboundServer,
    serverEnv.smtpInboundPort,
    `🚀 SMTP inbound (MTA) listening on port ${serverEnv.smtpInboundPort}`
  );
}

if (smtpOutboundServers.length > 0) {
  listenSmtpServer(
    smtpOutboundServers[0],
    serverEnv.smtpOutboundPort,
    `📤 Outbound live SMTP listening on port ${serverEnv.smtpOutboundPort}`
  );

  serverEnv.smtpOutboundAltPorts.forEach((port, index) => {
    listenSmtpServer(
      smtpOutboundServers[index + 1],
      port,
      `📤 Outbound live SMTP (alternate) listening on port ${port}`
    );
  });
}

internalRelayApp
  .listen(serverEnv.internalRelayPort, () => {
    logger.info(
      `🔒 Internal relay API listening on port ${serverEnv.internalRelayPort}`
    );
  })
  .on("error", (err: NodeJS.ErrnoException) => {
    logger.error(
      "Internal relay server error (Laravel outbound relay unavailable)",
      {
        message: err.message,
        code: err.code,
        port: serverEnv.internalRelayPort,
      }
    );
  });

httpServer.on("error", (err: NodeJS.ErrnoException) => {
  logger.error("HTTP/WebSocket server error", {
    message: err.message,
    code: err.code,
    port: serverEnv.httpPort,
  });
});

httpServer.listen(serverEnv.httpPort, () => {
  logger.info(`🌐 HTTP server running on port ${serverEnv.httpPort}`);
  logger.info(
    `🔌 WebSocket (Socket.IO) on ws://127.0.0.1:${serverEnv.httpPort}`
  );
});

registerGracefulShutdown([
  ...smtpSandboxServers,
  smtpInboundServer,
  ...smtpOutboundServers,
]);
