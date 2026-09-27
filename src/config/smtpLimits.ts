/**
 * Resource limits shared by the SMTP servers. smtp-server's own defaults already
 * close idle sockets (60s) and hanging closes (30s).
 */
function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);

  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const smtpLimits = {
  /** Largest message accepted (advertised as SIZE in EHLO). Default 50 MB. */
  maxMessageBytes: positiveInt(process.env.SMTP_MAX_MESSAGE_BYTES, 50 * 1024 * 1024),
  /** Concurrent connections per SMTP server. */
  maxClients: positiveInt(process.env.SMTP_MAX_CLIENTS, 1000),
};

export class MessageTooLargeError extends Error {
  readonly responseCode = 552;

  constructor(limit: number) {
    super(`Message exceeds the maximum size of ${Math.floor(limit / (1024 * 1024))} MB`);
    this.name = 'MessageTooLargeError';
  }
}
