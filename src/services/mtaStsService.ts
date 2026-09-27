import { Resolver } from 'dns/promises';
import logger from '../utils/logger';

/**
 * MTA-STS (RFC 8461): recipient domains can publish "only deliver to these MX
 * hosts, over TLS with a valid certificate".
 *
 * Controlled by MTA_STS_MODE:
 *   off     (default) never looked up — delivery is unchanged
 *   report  policies are fetched and violations logged; delivery is unchanged
 *   enforce policies in `enforce` mode are applied to delivery
 *
 * Every lookup fails open: DNS/HTTPS errors or a malformed policy mean "no policy".
 */
export type MtaStsMode = 'off' | 'report' | 'enforce';

export interface MtaStsPolicy {
  mode: 'enforce' | 'testing' | 'none';
  mx: string[];
  maxAge: number;
}

export function mtaStsMode(): MtaStsMode {
  const mode = (process.env.MTA_STS_MODE || 'off').toLowerCase();

  return mode === 'report' || mode === 'enforce' ? mode : 'off';
}

/** RFC 8461 §4.1: `mail.example.com` matches `mail.example.com` and `*.example.com` (one label). */
export function mxMatchesPolicy(host: string, patterns: string[]): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');

  return patterns.some((pattern) => {
    const wanted = pattern.toLowerCase().replace(/\.$/, '');

    if (wanted.startsWith('*.')) {
      const suffix = wanted.slice(1);

      return name.endsWith(suffix) && !name.slice(0, -suffix.length).includes('.') && name.length > suffix.length;
    }

    return name === wanted;
  });
}

export function parsePolicy(body: string): MtaStsPolicy | null {
  const fields = new Map<string, string[]>();

  for (const line of body.split(/\r?\n/)) {
    const separator = line.indexOf(':');

    if (separator > 0) {
      const key = line.slice(0, separator).trim().toLowerCase();
      fields.set(key, [...(fields.get(key) ?? []), line.slice(separator + 1).trim()]);
    }
  }

  const mode = fields.get('mode')?.[0];
  const maxAge = Number(fields.get('max_age')?.[0]);
  const mx = fields.get('mx') ?? [];

  if (
    fields.get('version')?.[0] !== 'STSv1' ||
    (mode !== 'enforce' && mode !== 'testing' && mode !== 'none') ||
    !Number.isInteger(maxAge) ||
    maxAge < 0 ||
    (mode !== 'none' && mx.length === 0)
  ) {
    return null;
  }

  return { mode, mx, maxAge };
}

const MAX_POLICY_BYTES = 64 * 1024;
/** Re-check at least daily even when a policy asks to be cached longer. */
const MAX_CACHE_MS = 24 * 60 * 60 * 1000;
const NO_POLICY_CACHE_MS = 60 * 60 * 1000;
const LOOKUP_ERROR_CACHE_MS = 5 * 60 * 1000;

export interface MtaStsDeps {
  resolveTxt: (name: string) => Promise<string[][]>;
  fetchPolicy: (url: string) => Promise<string | null>;
  now: () => number;
}

let resolver: Resolver | undefined;

const defaultDeps: MtaStsDeps = {
  // Created on first use, so nothing touches DNS while MTA_STS_MODE is off.
  resolveTxt: (name) => (resolver ??= new Resolver({ timeout: 3000, tries: 1 })).resolveTxt(name),
  async fetchPolicy(url) {
    // RFC 8461 §3.3: HTTPS with a valid certificate, no redirects.
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });

    if (response.status !== 200) {
      return null;
    }

    const body = await response.text();

    return body.length > MAX_POLICY_BYTES ? null : body;
  },
  now: () => Date.now(),
};

export class MtaStsService {
  private cache = new Map<string, { policy: MtaStsPolicy | null; expiresAt: number }>();

  constructor(private deps: MtaStsDeps = defaultDeps) {}

  async policyFor(domain: string): Promise<MtaStsPolicy | null> {
    const key = domain.toLowerCase();
    const cached = this.cache.get(key);

    if (cached && cached.expiresAt > this.deps.now()) {
      return cached.policy;
    }

    let policy: MtaStsPolicy | null = null;
    let ttl = NO_POLICY_CACHE_MS;

    try {
      if (await this.hasPolicyRecord(key)) {
        const body = await this.deps.fetchPolicy(`https://mta-sts.${key}/.well-known/mta-sts.txt`);
        policy = body ? parsePolicy(body) : null;

        if (policy) {
          ttl = Math.min(policy.maxAge * 1000, MAX_CACHE_MS);
        } else {
          logger.warn('MTA-STS policy missing or invalid — delivering without it', { domain: key });
        }
      }
    } catch (error: any) {
      // Fail open, but keep a still-valid earlier policy (RFC 8461 §5.1).
      if (cached?.policy) {
        return cached.policy;
      }

      logger.warn('MTA-STS lookup failed — delivering without it', { domain: key, error: error.message });
      ttl = LOOKUP_ERROR_CACHE_MS;
    }

    this.cache.set(key, { policy, expiresAt: this.deps.now() + ttl });

    return policy;
  }

  private async hasPolicyRecord(domain: string): Promise<boolean> {
    try {
      const records = await this.deps.resolveTxt(`_mta-sts.${domain}`);

      return records.some((chunks) => /^v=STSv1;/i.test(chunks.join('')));
    } catch (error: any) {
      if (error.code === 'ENODATA' || error.code === 'ENOTFOUND') {
        return false;
      }

      throw error;
    }
  }
}

export default new MtaStsService();
