import { createHmac, timingSafeEqual } from 'crypto';

/** Must match server/app/Services/Realtime/RealtimePassService.php. */
const CONTEXT = 'mailvoidr.realtime.v1.';

/** Returns the user ID a live-update pass was issued to, or null if it is forged, malformed or expired. */
export function verifyRealtimePass(
  pass: unknown,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string | null {
  if (!secret || typeof pass !== 'string' || pass.length > 1024) {
    return null;
  }

  const [payload, signature, ...extra] = pass.split('.');

  if (!payload || !signature || extra.length > 0) {
    return null;
  }

  const expected = createHmac('sha256', secret).update(CONTEXT + payload).digest();
  const actual = Buffer.from(signature, 'base64url');

  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return null;
  }

  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));

    if (typeof claims?.sub !== 'string' || !claims.sub || typeof claims.exp !== 'number') {
      return null;
    }

    return claims.exp > nowSeconds ? claims.sub : null;
  } catch {
    return null;
  }
}
