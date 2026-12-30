import { createHash } from 'crypto';
import type { SMTPServerSession } from 'smtp-server';
import type { EmailAttachment, ParsedEmail } from '../types/email';
import logger from '../utils/logger';
import { plainText } from '../utils/plainText';
import { postSupportReply } from './laravelInternalClient';
import { checkSender } from './senderCheck';

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const MAX_IMAGES = 3;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Smaller pictures inside the text are icons from a signature. A cropped screenshot is bigger. */
const MIN_INLINE_BYTES = 2 * 1024;

/** 5xx: the sender gets our words back by email. 4xx: their mail server tries again later. */
export const refuse = (responseCode: number, message: string) => Object.assign(new Error(message), { responseCode });

/** Out-of-office replies, newsletters and bounces. Answering those could go on forever. */
export function isAutomatic(email: ParsedEmail, envelopeFrom: string): boolean {
  const header = (name: string) => email.rawHeaders?.find(({ key }) => key.toLowerCase() === name)?.value.trim().toLowerCase();
  const submitted = header('auto-submitted');

  return (
    envelopeFrom === '' ||
    (submitted !== undefined && submitted !== 'no') ||
    ['bulk', 'junk', 'list', 'auto_reply'].includes(header('precedence') ?? '') ||
    header('x-autoreply') !== undefined ||
    header('x-autorespond') !== undefined
  );
}

/** The API refuses a name with nothing visible in it, and the whole reply with it. */
export const visibleName = (name: string) => (/[^\s\p{C}\p{Z}]/u.test(name) ? name.trim().slice(0, 200) : 'unnamed');

/** The API spots a second delivery by this id. Without a Message-ID the parser makes up a new one each time. */
export function stableId(email: ParsedEmail): string {
  if (email.messageId.startsWith('<')) return email.messageId;

  const date = email.rawHeaders?.find(({ key }) => key.toLowerCase() === 'date')?.value ?? '';
  const hash = createHash('sha256').update(JSON.stringify([date, email.textBody ?? '']));
  email.attachments.forEach(({ content }) => hash.update(content));

  return `<${hash.digest('hex')}@no-message-id>`;
}

export function pickImages(attachments: EmailAttachment[]): { images: EmailAttachment[]; skipped: string[] } {
  const images: EmailAttachment[] = [];
  const skipped: string[] = [];

  for (const attachment of attachments) {
    const file = { ...attachment, filename: visibleName(attachment.filename) };
    const isImage = IMAGE_TYPES.includes(file.contentType.toLowerCase());

    if (isImage && file.cid && file.size < MIN_INLINE_BYTES) continue;
    if (isImage && file.size <= MAX_IMAGE_BYTES && images.length < MAX_IMAGES) images.push(file);
    else if (skipped.length < 20) skipped.push(file.filename);
  }

  return { images, skipped };
}

/** Hands an emailed answer to the API, which adds it to the ticket. */
export async function deliverSupportReply(session: SMTPServerSession, email: ParsedEmail): Promise<void> {
  const mailFrom = session.envelope.mailFrom;
  const envelopeFrom = mailFrom ? mailFrom.address : '';

  if (isAutomatic(email, envelopeFrom)) {
    logger.info('Support reply ignored: automatic email', { messageId: email.messageId });
    return;
  }

  // Someone could send us an old, genuine email that was written to another person.
  if (!`${email.to} ${email.cc ?? ''}`.toLowerCase().includes(session.supportReplyAddress!)) {
    throw refuse(550, 'This email was not addressed to the ticket. Please use Reply, or answer in your Mailvoidr dashboard.');
  }

  const sender = await checkSender(email.rawSource ?? Buffer.from(email.rawEmail), {
    ip: session.remoteAddress,
    helo: session.hostNameAppearsAs || '',
    sender: envelopeFrom,
    recipient: session.supportReplyAddress!,
  });

  if (sender.result === 'unknown') {
    throw refuse(451, 'Could not check the sender right now. Please try again later.');
  }

  if (sender.result === 'unproven') {
    logger.warn('Support reply refused: sender not proven', { messageId: email.messageId });
    throw refuse(550, 'We could not confirm this email came from you. Please answer in your Mailvoidr dashboard.');
  }

  const answer = await postSupportReply({
    address: session.supportReplyAddress!,
    from: sender.from,
    messageId: stableId(email),
    text: await plainText(email),
    ...pickImages(email.attachments),
  });

  if (answer.status === 'refused') throw refuse(550, answer.message);
  if (answer.status === 'unavailable') throw refuse(451, 'Support is not available right now. Please try again later.');

  logger.info('✅ Support reply added', { messageId: email.messageId });
}
