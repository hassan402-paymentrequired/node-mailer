/** Our own address, e.g. support@mailvoidr.com. Off while SUPPORT_INBOX is empty. */
export function isSupportInbox(address: string): boolean {
  const inbox = (process.env.SUPPORT_INBOX || '').trim().toLowerCase();

  return inbox !== '' && address.trim().toLowerCase() === inbox;
}
