import crypto from 'crypto';

export interface EmailTrackingOptions {
  trackOpens: boolean;
  trackClicks: boolean;
  baseUrl?: string;
  signingKey?: string;
}

type TrackingPayload = {
  s: string;
  t: 'o' | 'c';
  u?: string;
  exp: number;
};

function normalizeTrackingBase(raw: string): string {
  const base = raw.replace(/\/$/, '');

  return base.endsWith('/t') ? base : `${base}/t`;
}

function resolveTrackingBaseUrl(): string {
  const raw =
    process.env.MAILVOIDR_TRACKING_URL ||
    process.env.TRACKING_BASE_URL ||
    process.env.FRONTEND_URL ||
    process.env.LARAVEL_INTERNAL_URL ||
    process.env.APP_URL ||
    'http://127.0.0.1:8000';

  return normalizeTrackingBase(raw);
}

/** Bulk tracking host when the sending profile has one; otherwise the transactional host. */
export function trackingBaseUrlForProfile(bulkTrackingUrl?: string): string {
  if (bulkTrackingUrl?.trim()) {
    return normalizeTrackingBase(bulkTrackingUrl.trim());
  }

  return resolveTrackingBaseUrl();
}

function resolveSigningKey(): string {
  const explicit =
    process.env.MAILVOIDR_TRACKING_SIGNING_KEY ||
    process.env.TRACKING_SIGNING_KEY ||
    '';

  if (explicit) {
    return explicit;
  }

  const appKey = process.env.APP_KEY || '';

  if (appKey.startsWith('base64:')) {
    return Buffer.from(appKey.slice(7), 'base64').toString('utf8');
  }

  return appKey;
}

function resolveTrackingTtlSeconds(): number {
  const days = parseInt(process.env.MAILVOIDR_TRACKING_TOKEN_TTL_DAYS || '60', 10);
  const safeDays = Number.isFinite(days) && days > 0 ? days : 60;

  return safeDays * 24 * 60 * 60;
}

function sign(payload: Omit<TrackingPayload, 'exp'>, signingKey: string): string {
  const body: TrackingPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + resolveTrackingTtlSeconds(),
  };

  const encoded = Buffer.from(JSON.stringify(body))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  const signature = crypto.createHmac('sha256', signingKey).update(encoded).digest('hex').slice(0, 32);

  return `${encoded}.${signature}`;
}

function endpointUrl(type: 'o' | 'c', token: string, baseUrl: string): string {
  return `${baseUrl.replace(/\/$/, '')}/${type}/${token}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function isTrackableUrl(url: string, trackingBase: string): boolean {
  if (url === '' || url.startsWith('#')) {
    return false;
  }

  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return false;
  }

  const normalizedBase = trackingBase.replace(/\/$/, '');

  if (normalizedBase !== '' && url.startsWith(`${normalizedBase}/`)) {
    return false;
  }

  return true;
}

export function applyEmailTracking(
  emailSendId: string,
  html: string,
  options: EmailTrackingOptions,
): string {
  const baseUrl = options.baseUrl ?? resolveTrackingBaseUrl();
  const signingKey = options.signingKey ?? resolveSigningKey();
  let tracked = html;

  if (options.trackClicks) {
    tracked = tracked.replace(
      /<a\s+([^>]*\s)?href=(["'])([^"']+)\2/gi,
      (match, _attrs: string | undefined, _quote: string, href: string) => {
        const url = decodeHtmlEntities(href);

        if (!isTrackableUrl(url, baseUrl)) {
          return match;
        }

        const token = sign({ s: emailSendId, t: 'c', u: url }, signingKey);
        const clickUrl = endpointUrl('c', token, baseUrl);

        return match.replace(href, clickUrl);
      },
    );
  }

  if (options.trackOpens) {
    const token = sign({ s: emailSendId, t: 'o' }, signingKey);
    const pixel = `<img src="${escapeHtml(endpointUrl('o', token, baseUrl))}" width="1" height="1" alt="" style="display:none!important;max-height:0;overflow:hidden" />`;

    if (/<\/body>/i.test(tracked)) {
      tracked = tracked.replace(/<\/body>/i, `${pixel}</body>`);
    } else {
      tracked += pixel;
    }
  }

  return tracked;
}
