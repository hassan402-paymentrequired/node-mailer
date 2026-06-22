export function extractEmailAddresses(input?: string | null): string[] {
  if (!input?.trim()) {
    return [];
  }

  return input
    .split(',')
    .map((part) => {
      const trimmed = part.trim();
      const angleMatch = trimmed.match(/<([^>]+)>/);

      return (angleMatch ? angleMatch[1] : trimmed).trim().toLowerCase();
    })
    .filter((address) => address.includes('@'));
}

export function extractDomainFromAddress(email: string): string {
  const normalized = extractEmailAddresses(email)[0] ?? email.trim().toLowerCase();
  const parts = normalized.split('@');

  return parts[1] ?? '';
}

export function normalizeFromAddress(from: string): string {
  return extractEmailAddresses(from)[0] ?? from.trim().toLowerCase();
}
