import type { OutboundHeader } from '../types/outbound';

/**
 * Headers we build ourselves on delivery, or that must never be copied from a
 * client submission (trace/auth headers, envelope-only Bcc).
 */
const BLOCKED_HEADERS = new Set([
  'from',
  'sender',
  'to',
  'cc',
  'bcc',
  'reply-to',
  'subject',
  'date',
  'message-id',
  'mime-version',
  'return-path',
  'received',
  'dkim-signature',
  'domainkey-signature',
  'authentication-results',
  'received-spf',
  'x-original-to',
  'delivered-to',
]);

const BLOCKED_PREFIXES = ['content-', 'arc-'];

export function forwardableHeaders(headers: OutboundHeader[] | undefined): OutboundHeader[] 
{
  return (headers ?? []).filter(({ key }) => {
    const name = key.toLowerCase();

    return (
      name !== '' &&
      !BLOCKED_HEADERS.has(name) &&
      !BLOCKED_PREFIXES.some((prefix) => name.startsWith(prefix))
    );
  });
}
