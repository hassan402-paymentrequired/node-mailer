import type { EmailAttachment } from '../types/email';
import logger from '../utils/logger';

const LARAVEL_INTERNAL_URL = (process.env.LARAVEL_INTERNAL_URL || process.env.APP_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
const INTERNAL_RELAY_SECRET = process.env.INTERNAL_RELAY_SECRET || '';

export type EmailSendLifecycleEvent = 'queued' | 'sent' | 'delivered' | 'bounced' | 'failed';

export async function recordEmailSendEvent(
  emailSendId: string,
  event: EmailSendLifecycleEvent,
  payload?: Record<string, unknown>,
): Promise<void> {
  if (!INTERNAL_RELAY_SECRET) {
    logger.warn('[mail.send] Skipping Laravel lifecycle event — INTERNAL_RELAY_SECRET not set', {
      emailSendId,
      event,
    });

    return;
  }

  const url = `${LARAVEL_INTERNAL_URL}/api/internal/email-sends/${emailSendId}/events`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INTERNAL_RELAY_SECRET}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        event,
        payload: payload ?? null,
      }),
    });

    if (!response.ok) {
      const body = await response.text();

      logger.error('[mail.send] Laravel lifecycle event rejected', {
        emailSendId,
        event,
        status: response.status,
        body,
      });
    }
  } catch (error: any) {
    logger.error('[mail.send] Laravel lifecycle event request failed', {
      emailSendId,
      event,
      error: error.message,
    });
  }
}

/** Sends a form with files to the API. `null` when it could not be reached. */
export async function postInternalForm(path: string, form: FormData): Promise<Response | null> {
  try {
    return await fetch(`${LARAVEL_INTERNAL_URL}/api/internal/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${INTERNAL_RELAY_SECRET}`, Accept: 'application/json' },
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error: any) {
    logger.error('[internal] Request failed', { path, error: error.message });
    return null;
  }
}

/** A file as part of a form. */
export const asBlob = ({ content, contentType }: EmailAttachment) => new Blob([new Uint8Array(content)], { type: contentType });

export interface SupportReply {
  address: string;
  from: string;
  messageId: string;
  text: string;
  images: EmailAttachment[];
  skipped: string[];
}

export type SupportReplyAnswer = { status: 'added' } | { status: 'refused'; message: string } | { status: 'unavailable' };

/** Adds an emailed answer to its support ticket. */
export async function postSupportReply(reply: SupportReply): Promise<SupportReplyAnswer> {
  const form = new FormData();
  form.append('address', reply.address);
  form.append('from', reply.from);
  form.append('message_id', reply.messageId);
  form.append('text', reply.text);
  reply.images.forEach((image) => form.append('images[]', asBlob(image), image.filename));
  reply.skipped.forEach((name) => form.append('skipped[]', name));

  const response = await postInternalForm('support/replies', form);

  if (!response) return { status: 'unavailable' };
  if (response.ok) return { status: 'added' };

  // Too big for the API. Trying the same again never works, but the words alone fit.
  if (response.status === 413) {
    return reply.images.length > 0
      ? postSupportReply({ ...reply, images: [], skipped: [...reply.skipped, ...reply.images.map(({ filename }) => filename)].slice(0, 20) })
      : { status: 'refused', message: 'Your reply is too large. Please send a shorter one, or answer in your dashboard.' };
  }

  const body = (await response.json().catch(() => ({}))) as { message?: string };
  logger.error('[support.reply] The API did not take the reply', { status: response.status, message: body.message });

  // One plain line, because it becomes an SMTP answer.
  return response.status === 422
    ? { status: 'refused', message: (body.message || 'Your reply could not be added.').replace(/[^\x20-\x7e]+/g, ' ') }
    : { status: 'unavailable' };
}
