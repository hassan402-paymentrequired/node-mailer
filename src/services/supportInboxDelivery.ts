import type { SMTPServerSession } from 'smtp-server';
import type { EmailAttachment, ParsedEmail } from '../types/email';
import logger from '../utils/logger';
import { plainText } from '../utils/plainText';
import { asBlob, postInternalForm } from './laravelInternalClient';
import { checkSender } from './senderCheck';
import { isAutomatic, refuse, stableId, visibleName } from './supportReplyDelivery';

const MAX_FILES = 10;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_NAMES = 20;

export function pickFiles(attachments: EmailAttachment[]): { files: EmailAttachment[]; skipped: string[] } {
  const named = attachments.map((file) => ({ ...file, filename: visibleName(file.filename) }));
  const files = named.filter(({ size }) => size <= MAX_FILE_BYTES).slice(0, MAX_FILES);

  return { files, skipped: named.filter((file) => !files.includes(file)).map(({ filename }) => filename).slice(0, MAX_NAMES) };
}

const header = (email: ParsedEmail, name: string) => email.rawHeaders?.find(({ key }) => key.toLowerCase() === name)?.value ?? '';

/** The address alone, from `Ada <ada@example.com>`. */
const addressIn = (from: string) => (/<([^<>\s]+@[^<>\s]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();

async function post(form: FormData, files: EmailAttachment[], skipped: string[]): Promise<Response | null> {
  const full = new FormData();
  form.forEach((value, key) => full.append(key, value));
  files.forEach((file) => full.append('files[]', asBlob(file), file.filename));
  skipped.forEach((name) => full.append('skipped[]', name));

  const response = await postInternalForm('support/inbox', full);

  // Too big for the API. The words alone still fit.
  return response?.status === 413 && files.length > 0
    ? post(form, [], [...skipped, ...files.map(({ filename }) => filename)].slice(0, MAX_NAMES))
    : response;
}

/**
 * Hands an email for our own address to the API, which shows it in the admin portal.
 * Anyone may write to us, so a sender we cannot prove is let in and marked as such.
 */
export async function deliverToSupportInbox(session: SMTPServerSession, email: ParsedEmail): Promise<void> {
  const mailFrom = session.envelope.mailFrom;
  const envelopeFrom = mailFrom ? mailFrom.address : '';
  const sender = await checkSender(email.rawSource ?? Buffer.from(email.rawEmail), {
    ip: session.remoteAddress,
    helo: session.hostNameAppearsAs || '',
    sender: envelopeFrom,
    recipient: session.supportInbox!,
  });

  const form = new FormData();
  form.append('from', sender.result === 'genuine' ? sender.from : addressIn(email.from ?? ''));
  form.append('name', email.fromName ?? '');
  form.append('verified', sender.result === 'genuine' ? '1' : '0');
  form.append('automatic', isAutomatic(email, envelopeFrom) ? '1' : '0');
  form.append('subject', email.subject);
  form.append('message_id', stableId(email).slice(0, 2000));
  form.append('references', `${header(email, 'references')} ${header(email, 'in-reply-to')}`.trim());
  form.append('text', await plainText(email));

  const { files, skipped } = pickFiles(email.attachments);
  const response = await post(form, files, skipped);

  if (response?.ok) {
    logger.info('✅ Email added to the support inbox', { messageId: email.messageId });
    return;
  }

  logger.error('The API did not take an email for the support inbox', { status: response?.status, messageId: email.messageId });

  if (response && [413, 422].includes(response.status)) {
    throw refuse(550, 'We could not read this email. Please send a shorter one with a valid From address.');
  }

  throw refuse(451, 'Support is not available right now. Please try again later.');
}
