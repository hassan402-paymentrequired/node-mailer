const LOCAL_PART = /^ticket-[0-9a-z]{26}-[ua]\d+-[0-9a-f]{16}$/;

/**
 * An address on our support emails, one per ticket and person. Only the shape is
 * checked here; the API checks the signature. Off while SUPPORT_REPLY_DOMAIN is empty.
 */
export function isSupportReplyAddress(address: string): boolean {
  const domain = (process.env.SUPPORT_REPLY_DOMAIN || '').trim().toLowerCase();
  const [local, host] = address.trim().toLowerCase().split('@');

  return domain !== '' && host === domain && LOCAL_PART.test(local);
}
