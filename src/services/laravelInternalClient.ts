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
