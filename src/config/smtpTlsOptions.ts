import fs from 'fs';
import type { SMTPServerOptions } from 'smtp-server';
import logger from '../utils/logger';

type SmtpTlsConfig = Pick<SMTPServerOptions, 'key' | 'cert' | 'ca' | 'disabledCommands'>;

/**
 * Load TLS for STARTTLS when cert paths are configured and readable.
 * Otherwise disable STARTTLS in EHLO so clients (Laravel/Symfony auto_tls) stay on plain SMTP.
 */
export function loadSmtpTlsOptions(): SmtpTlsConfig {
  const startTlsEnabled = process.env.SMTP_STARTTLS === 'true';
  const keyPath = process.env.SMTP_TLS_KEY_PATH || '';
  const certPath = process.env.SMTP_TLS_CERT_PATH || '';
  const caPath = process.env.SMTP_TLS_CA_PATH || certPath;

  if (startTlsEnabled && keyPath && certPath) {
    try {
      const key = fs.readFileSync(keyPath);
      const cert = fs.readFileSync(certPath);
      const ca = fs.readFileSync(caPath);

      logger.info('SMTP STARTTLS enabled', { certPath });

      return { key, cert, ca };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn('SMTP STARTTLS enabled in env but cert files unreadable — falling back to plain SMTP', {
        keyPath,
        certPath,
        error: message,
      });
    }
  }

  return { disabledCommands: ['STARTTLS'] };
}
