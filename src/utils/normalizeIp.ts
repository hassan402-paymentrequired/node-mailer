export function normalizeClientIp(ip?: string | null): string | null {
  if (!ip) {
    return null;
  }

  let normalized = ip.trim();

  if (normalized.startsWith('::ffff:')) {
    normalized = normalized.slice(7);
  }

  // Basic IPv4 / IPv6 validation
  const isIpv4 = /^(\d{1,3}\.){3}\d{1,3}$/.test(normalized);
  const isIpv6 = normalized.includes(':');

  if (!isIpv4 && !isIpv6) {
    return null;
  }

  return normalized;
}
