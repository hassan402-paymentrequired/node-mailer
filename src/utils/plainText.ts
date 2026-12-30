import { simpleParser } from 'mailparser';
import type { ParsedEmail } from '../types/email';

/** The words of an email. The parser leaves them out for one written only in HTML that also has a file attached. */
export async function plainText({ textBody, htmlBody }: ParsedEmail): Promise<string> {
  if (textBody?.trim() || !htmlBody) return textBody ?? '';

  // Given the HTML alone, it does turn it into text.
  const { text } = await simpleParser(Buffer.from(`Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${htmlBody}`));

  return text ?? '';
}
