import type { SMTPServer } from 'smtp-server';
import db from './config/database';
import logger from './utils/logger';

export function closeSmtpServers(servers: Array<SMTPServer | null>, done: () => void): void {
  const activeServers = servers.filter(Boolean) as SMTPServer[];
  let remaining = activeServers.length;

  if (remaining === 0) {
    done();
    return;
  }

  const onOneClosed = () => {
    remaining -= 1;

    if (remaining === 0) {
      logger.info('All SMTP servers closed');
      done();
    }
  };

  activeServers.forEach((server) => server.close(onOneClosed));
}

export function registerGracefulShutdown(servers: Array<SMTPServer | null>): void {
  const shutdown = async (signal: string) => {
    logger.info(`${signal} received, shutting down gracefully...`);

    closeSmtpServers(servers, () => {});

    await db.destroy();
    logger.info('Database connection closed');

    process.exit(0);
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}
