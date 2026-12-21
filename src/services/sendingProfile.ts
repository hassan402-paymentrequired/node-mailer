import crypto from 'crypto';
import fs from 'fs';
import type { MailMessageType } from '../utils/messageType';
import logger from '../utils/logger';

/**
 * Nodemailer's RFC 4871 default signed headers, plus List-Unsubscribe-Post.
 * List-Unsubscribe and List-Id are already in that default. Headers that are
 * absent from a message are omitted from h=, so transactional mail is unchanged.
 */
export const DKIM_SIGNED_HEADER_FIELDS =
  'From:Sender:Reply-To:Subject:Date:Message-ID:To:' +
  'Cc:MIME-Version:Content-Type:Content-Transfer-Encoding:Content-ID:' +
  'Content-Description:Resent-Date:Resent-From:Resent-Sender:' +
  'Resent-To:Resent-Cc:Resent-Message-ID:In-Reply-To:References:' +
  'List-Id:List-Help:List-Unsubscribe:List-Subscribe:List-Post:' +
  'List-Owner:List-Archive:List-Unsubscribe-Post';

const DEFAULT_TRANSACTIONAL_SELECTOR = 'mail';
const DEFAULT_BULK_SELECTOR = 'bulk';
const DEFAULT_BOUNCE_DOMAIN = 'app.mailvoidr.com';

export interface SendingProfile {
  messageType: MailMessageType;
  selector: string;
  privateKey: string | null;
  bounceDomain: string;
  /** Set when campaign mail should rewrite tracking links onto the bulk host. */
  trackingBaseUrl?: string;
}

const keyCache = new Map<string, string | null>();
const warned = new Set<string>();

function warnOnce(key: string, message: string, meta?: Record<string, unknown>): void {
  if (warned.has(key)) {
    return;
  }

  warned.add(key);
  logger.warn(message, meta);
}

export function clearSendingProfileCache(): void {
  keyCache.clear();
  warned.clear();
}

function envValue(name: string): string {
  return (process.env[name] || '').trim();
}

export function transactionalBounceDomain(): string {
  return (envValue('BOUNCE_ADDRESS_DOMAIN') || DEFAULT_BOUNCE_DOMAIN).toLowerCase();
}

export function bounceDomainFor(messageType: MailMessageType): string {
  if (messageType === 'campaign') {
    const bulk = envValue('BULK_BOUNCE_ADDRESS_DOMAIN').toLowerCase();

    if (bulk) {
      return bulk;
    }
  }

  return transactionalBounceDomain();
}

/** Hosts whose VERP addresses this process should accept on the inbound SMTP listener. */
export function bounceDomains(): string[] {
  const domains = [transactionalBounceDomain()];
  const bulk = envValue('BULK_BOUNCE_ADDRESS_DOMAIN').toLowerCase();

  if (bulk && !domains.includes(bulk)) {
    domains.push(bulk);
  }

  return domains;
}

function validateDkimPrivateKey(key: string): boolean {
  try {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update('mailvoidr-dkim-check');
    signer.sign(key, 'base64');

    return true;
  } catch {
    return false;
  }
}

function loadPrivateKey(filePath: string): string | null {
  if (!filePath) {
    return null;
  }

  if (keyCache.has(filePath)) {
    return keyCache.get(filePath) ?? null;
  }

  try {
    const key = fs.readFileSync(filePath, 'utf8').trim();

    if (!validateDkimPrivateKey(key)) {
      warnOnce(`invalid:${filePath}`, 'DKIM private key failed signing test — mail will not be signed with this key', {
        path: filePath,
      });
      keyCache.set(filePath, null);

      return null;
    }

    keyCache.set(filePath, key);
    logger.info('DKIM private key loaded for outbound sending', { path: filePath });

    return key;
  } catch (error: any) {
    warnOnce(`missing:${filePath}`, 'Failed to load DKIM private key', {
      error: error.message,
      path: filePath,
    });

    return null;
  }
}

function transactionalSelector(): string {
  return envValue('DKIM_SELECTOR') || DEFAULT_TRANSACTIONAL_SELECTOR;
}

function resolveCampaignSelector(bulkKeyConfigured: boolean): string {
  const configured = envValue('DKIM_BULK_SELECTOR');

  if (configured) {
    return configured;
  }

  if (bulkKeyConfigured) {
    return DEFAULT_BULK_SELECTOR;
  }

  return transactionalSelector();
}

export function resolveSendingProfile(messageType: MailMessageType): SendingProfile {
  const transactionalKeyPath = envValue('DKIM_PRIVATE_KEY_PATH');
  const transactionalKey = loadPrivateKey(transactionalKeyPath);
  const bounceDomain = bounceDomainFor(messageType);

  if (messageType !== 'campaign') {
    return {
      messageType,
      selector: transactionalSelector(),
      privateKey: transactionalKey,
      bounceDomain,
    };
  }

  const bulkKeyPath = envValue('DKIM_BULK_PRIVATE_KEY_PATH');
  const bulkKey = bulkKeyPath ? loadPrivateKey(bulkKeyPath) : null;
  const selector = resolveCampaignSelector(Boolean(bulkKeyPath));
  const privateKey = bulkKey ?? transactionalKey;

  if (bulkKeyPath && !bulkKey && transactionalKey) {
    warnOnce('bulk-key-fallback', 'Bulk DKIM key could not be loaded — campaign mail is signed with the transactional key', {
      path: bulkKeyPath,
      selector,
    });
  } else if (!bulkKeyPath && selector !== transactionalSelector()) {
    warnOnce(
      'bulk-selector-shared-key',
      'DKIM_BULK_PRIVATE_KEY_PATH is unset — campaign mail uses the transactional private key with the bulk selector',
      { selector },
    );
  } else if (!bulkKeyPath && !envValue('DKIM_BULK_SELECTOR')) {
    warnOnce(
      'bulk-profile-unconfigured',
      'Bulk DKIM is not configured (DKIM_BULK_SELECTOR / DKIM_BULK_PRIVATE_KEY_PATH) — campaign mail uses the transactional selector',
    );
  }

  const trackingBaseUrl = envValue('MAILVOIDR_BULK_TRACKING_URL');

  return {
    messageType,
    selector,
    privateKey,
    bounceDomain,
    ...(trackingBaseUrl ? { trackingBaseUrl } : {}),
  };
}

function platformDomain(): string {
  return (envValue('MAILVOIDR_DOMAIN') || 'mailvoidr.com').toLowerCase();
}

export function dkimOptionsFor(domainName: string, profile: SendingProfile) {
  let selector = profile.selector;
  let privateKey = profile.privateKey;

  // Customer domains only delegate the transactional selector (a CNAME at
  // mail._domainkey). Signing their campaigns with the bulk selector points
  // receivers at bulk._domainkey.<their domain>, which doesn't exist, so DKIM
  // and DMARC fail. Use the selector and key they did set up.
  if (domainName.toLowerCase() !== platformDomain() && selector !== transactionalSelector()) {
    selector = transactionalSelector();
    privateKey = loadPrivateKey(envValue('DKIM_PRIVATE_KEY_PATH'));
  }

  if (!privateKey) {
    return undefined;
  }

  return {
    domainName,
    keySelector: selector,
    privateKey,
    headerFieldNames: DKIM_SIGNED_HEADER_FIELDS,
  };
}

/** Startup hint for the transactional key. Per-message selection still reads env at send time. */
export function logDkimStartup(): void {
  const path = envValue('DKIM_PRIVATE_KEY_PATH');

  if (!path) {
    logger.warn('DKIM_PRIVATE_KEY_PATH not set — outbound mail will not be DKIM signed');

    return;
  }

  loadPrivateKey(path);
}
