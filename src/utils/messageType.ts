export type MailMessageType = 'transactional' | 'campaign';

/**
 * Relay `message_type`. `bulk` and `newsletter` are campaign mail: separate DKIM
 * selector, bulk return-path / tracking host, and campaign send caps.
 * Anything else (including a missing value) stays transactional.
 */
export function normalizeMessageType(value: unknown): MailMessageType {
  if (typeof value !== 'string') {
    return 'transactional';
  }

  const normalized = value.trim().toLowerCase();

  if (normalized === 'campaign' || normalized === 'bulk' || normalized === 'newsletter') {
    return 'campaign';
  }

  return 'transactional';
}

export function isCampaignMessage(messageType: MailMessageType): boolean {
  return messageType === 'campaign';
}
