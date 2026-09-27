import type { RecipientOutcome } from '../services/recipientStore';
import { extractDomainFromAddress } from './emailAddresses';

const MAILVOIDR_DOMAIN = (process.env.MAILVOIDR_DOMAIN || 'mailvoidr.com').toLowerCase();

const RESERVED_FROM_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'test.com',
  'localhost',
]);

interface DeliveryErrorContext {
  fromAddress?: string;
  recipientDomain?: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function fromDomain(fromAddress?: string): string {
  if (!fromAddress) {
    return '';
  }

  return extractDomainFromAddress(fromAddress).toLowerCase();
}

function matchesAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * Turn raw MX / recipient-server errors into actionable SMTP client messages.
 */
export function formatOutboundDeliveryError(
  error: unknown,
  context: DeliveryErrorContext = {},
): string {
  const raw = errorMessage(error);
  const domain = fromDomain(context.fromAddress);
  const recipient = context.recipientDomain ? ` (${context.recipientDomain})` : '';

  if (domain && RESERVED_FROM_DOMAINS.has(domain)) {
    return (
      `Cannot send from ${domain} — it is a reserved/test domain and recipient servers will reject it. ` +
      'Use a real domain you control, or verify your domain in Mailvoidr Dashboard → Domains.'
    );
  }

  if (
    matchesAny(raw, [
      /5\.7\.26/i,
      /unauthenticated email from/i,
      /does not pass authentication/i,
      /no\.?dkim\.?signature/i,
      /spf.*fail/i,
      /dkim.*fail/i,
      /dmarc.*fail/i,
    ])
  ) {
    const fromLabel = domain || 'your From domain';

    return (
      `Recipient server rejected this email${recipient}: ${fromLabel} is not authenticated for sending through Mailvoidr. ` +
      `Mail is signed with ${MAILVOIDR_DOMAIN}, so providers like Gmail require you to verify ${fromLabel} ` +
      '(Dashboard → Domains) or send from an address on a domain you have already verified. ' +
      `Provider response: ${summarizeProviderResponse(raw)}`
    );
  }

  if (matchesAny(raw, [/5\.7\.1/i, /spam/i, /blocked/i, /blacklist/i, /reputation/i])) {
    return (
      `Recipient server rejected this email${recipient} as spam or due to poor sender reputation. ` +
      `Verify your From domain in Mailvoidr and ensure SPF/DKIM/DMARC are configured. ` +
      `Provider response: ${summarizeProviderResponse(raw)}`
    );
  }

  if (matchesAny(raw, [/550/i, /554/i, /553/i, /552/i])) {
    return (
      `Recipient server rejected this email${recipient}. ` +
      (domain
        ? `If you are sending from ${domain} without domain verification, verify it in Mailvoidr Dashboard → Domains. `
        : '') +
      `Provider response: ${summarizeProviderResponse(raw)}`
    );
  }

  if (matchesAny(raw, [/no mx records/i, /mx lookup failed/i])) {
    return `Could not deliver — invalid or missing mail server for the recipient domain${recipient}. ${raw}`;
  }

  return raw.startsWith('Recipient server rejected')
    ? raw
    : `Message delivery failed${recipient}: ${summarizeProviderResponse(raw)}`;
}

function summarizeProviderResponse(raw: string): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();

  const codeMatch = normalized.match(/\b(550|554|553|552|451|450)(?:[-\s][\d.]+)?[^"]*?(?:unauthenticated|reject|not accepted|blocked|spam)[^.]*/i);
  if (codeMatch) {
    return codeMatch[0].slice(0, 220);
  }

  if (normalized.length <= 220) {
    return normalized;
  }

  return `${normalized.slice(0, 217)}...`;
}

/** Network / DNS failures that usually clear up on their own. */
const TRANSIENT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNECTION',
  'ESOCKET',
  'ECONNRESET',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EDNS',
  'ETIMEOUT',
  'ESERVFAIL',
  'EAI_AGAIN',
  // Enforced MTA-STS policy couldn't be satisfied; only produced when MTA_STS_MODE=enforce.
  'EMTASTS',
]);

/**
 * True when the recipient side said "try again later" (4xx) or never answered.
 * 5xx replies and anything unrecognised are treated as permanent.
 */
export function isTransientDeliveryError(error: unknown): boolean {
  const { responseCode, code } = (error ?? {}) as { responseCode?: number; code?: string };

  if (typeof responseCode === 'number') {
    return responseCode >= 400 && responseCode < 500;
  }

  return typeof code === 'string' && TRANSIENT_ERROR_CODES.has(code);
}

/** Some recipients failed temporarily — the send should be retried later. */
export class DeliveryDeferredError extends Error {
  readonly responseCode = 451;

  constructor(
    message: string,
    readonly recipients: RecipientOutcome[] = [],
  ) {
    super(message);
    this.name = 'DeliveryDeferredError';
  }
}

/** No recipient could be reached and none will be retried. */
export class DeliveryFailedError extends Error {
  readonly responseCode = 550;

  constructor(
    message: string,
    readonly recipients: RecipientOutcome[] = [],
  ) {
    super(message);
    this.name = 'DeliveryFailedError';
  }
}
