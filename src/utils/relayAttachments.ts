import type { OutboundAttachment } from '../types/outbound';

/**
 * Files the Laravel relay sends along, in base64. Anything unreadable is an error:
 * an email must never go out without its files.
 */
export function attachmentsFromRelayBody(body: Record<string, unknown> | null | undefined): OutboundAttachment[] {
  const attachments = body?.attachments;

  if (attachments == null) {
    return [];
  }

  if (!Array.isArray(attachments)) {
    throw new Error('attachments must be a list');
  }

  return attachments.map((attachment) => {
    const { filename, content, content_type, content_id } = (attachment ?? {}) as Record<string, unknown>;

    if (typeof filename !== 'string' || typeof content !== 'string') {
      throw new Error('Each attachment needs a filename and content');
    }

    return {
      filename,
      content: Buffer.from(content, 'base64'),
      // Without a type, nodemailer works it out from the file name.
      ...(typeof content_type === 'string' && content_type ? { contentType: content_type } : {}),
      ...(typeof content_id === 'string' && content_id
        ? { cid: content_id, contentDisposition: 'inline' as const }
        : { contentDisposition: 'attachment' as const }),
    };
  });
}
