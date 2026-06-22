const BOUNCE_DOMAIN = (process.env.BOUNCE_ADDRESS_DOMAIN || 'app.mailvoidr.com').toLowerCase();

const BOUNCE_RECIPIENT_RE = new RegExp(
  `^bounce\\+([0-9a-hjkmnp-tv-z]{26})@${BOUNCE_DOMAIN.replace(/\./g, '\\.')}$`,
  'i',
);

export function parseBounceRecipient(address: string): { emailSendId: string } | null {
  const normalized = address.trim().toLowerCase();
  const match = normalized.match(BOUNCE_RECIPIENT_RE);

  if (!match) {
    return null;
  }

  return { emailSendId: match[1].toUpperCase() };
}

export function isBounceDomainAddress(address: string): boolean {
  return parseBounceRecipient(address) !== null;
}
