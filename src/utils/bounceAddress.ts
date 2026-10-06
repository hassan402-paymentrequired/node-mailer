import { bounceDomains } from '../services/sendingProfile';

const LOCAL_PART = /^bounce\+([0-9a-hjkmnp-tv-z]{26})@(.+)$/i;

export function parseBounceRecipient(address: string): { emailSendId: string } | null {
  const normalized = address.trim().toLowerCase();
  const match = normalized.match(LOCAL_PART);

  if (!match) {
    return null;
  }

  const domain = match[2].toLowerCase();

  if (!bounceDomains().includes(domain)) {
    return null;
  }

  return { emailSendId: match[1].toUpperCase() };
}

export function isBounceDomainAddress(address: string): boolean {
  return parseBounceRecipient(address) !== null;
}
