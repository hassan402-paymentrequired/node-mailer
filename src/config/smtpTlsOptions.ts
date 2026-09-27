import fs from 'fs';
import type { SMTPServerOptions } from 'smtp-server';
import logger from '../utils/logger';

type SmtpTlsConfig = Pick<SMTPServerOptions, 'key' | 'cert' | 'ca' | 'disabledCommands'>;

const DEFAULT_CERT_DIR = '/etc/letsencrypt/live/app.mailvoidr.com';

/**
 * TLS for STARTTLS on the SMTP servers.
 *
 * On by default with the Let's Encrypt certificate for app.mailvoidr.com; paths can be
 * overridden with SMTP_TLS_KEY_PATH / SMTP_TLS_CERT_PATH / SMTP_TLS_CA_PATH, and
 * SMTP_STARTTLS=false turns it off (e.g. local development without certificates).
 * If the files can't be read, STARTTLS is left out of EHLO instead of crashing startup.
 */
export function loadSmtpTlsOptions(): SmtpTlsConfig {
  if (process.env.SMTP_STARTTLS === 'false') {
    return { disabledCommands: ['STARTTLS'] };
  }

  const keyPath = process.env.SMTP_TLS_KEY_PATH || `${DEFAULT_CERT_DIR}/privkey.pem`;
  const certPath = process.env.SMTP_TLS_CERT_PATH || `${DEFAULT_CERT_DIR}/fullchain.pem`;
  const caPath = process.env.SMTP_TLS_CA_PATH || certPath;

  try {
    return {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
      ca: fs.readFileSync(caPath),
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('SMTP TLS certificate files unreadable — STARTTLS disabled', {
      keyPath,
      certPath,
      error: message,
    });

    return { disabledCommands: ['STARTTLS'] };
  }
}
