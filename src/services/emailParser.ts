import { simpleParser, ParsedMail, AddressObject } from 'mailparser';
import { Readable } from 'stream';
import { v4 as uuidv4 } from 'uuid';
import { ParsedEmail, EmailHeader, EmailAttachment } from '../types/email';
import { MessageTooLargeError } from '../config/smtpLimits';
import logger from '../utils/logger';

class EmailParser {
    /**
     * Buffer a stream into a Buffer
     */
    private async streamToBuffer(stream: Readable, maxBytes?: number): Promise<Buffer> {
        const chunks: Buffer[] = [];
        let total = 0;

        return new Promise((resolve, reject) => {
            stream.on('data', (chunk: Buffer) => {
                total += chunk.length;

                // Keep draining so the client gets our reply, but stop holding the data.
                if (!maxBytes || total <= maxBytes) {
                    chunks.push(chunk);
                }
            });
            stream.on('error', reject);
            stream.on('end', () =>
                maxBytes && total > maxBytes
                    ? reject(new MessageTooLargeError(maxBytes))
                    : resolve(Buffer.concat(chunks)),
            );
        });
    }

    /**
     * Parse incoming email stream
     */
    async parseEmail(
        stream: Readable,
        options: { keepCidLinks?: boolean; maxBytes?: number } = {},
    ): Promise<ParsedEmail> {
        try {
            // Buffer the stream to capture raw email before parsing
            const rawEmailBuffer = await this.streamToBuffer(stream, options.maxBytes);
            const rawEmail = rawEmailBuffer.toString('utf-8');
            const size = rawEmailBuffer.length;

            // Create a new readable stream from the buffer for parsing
            const parseStream = Readable.from(rawEmailBuffer);
            const mail: ParsedMail = await simpleParser(parseStream, {
                keepCidLinks: options.keepCidLinks ?? false,
            });

            logger.debug('Parsing email', {
                subject: mail.subject,
                from: mail.from?.text,
            });

            // Extract email addresses
            const from = this.extractAddress(mail.from);
            const to = this.extractAddress(mail.to);
            const cc = this.extractAddress(mail.cc);
            const bcc = this.extractAddress(mail.bcc);
            const replyTo = mail.replyTo?.text || undefined;

            // Extract headers
            const headers = this.extractHeaders(mail.headers);
            const rawHeaders = this.extractRawHeaders(mail.headerLines);

            // Extract attachments
            const attachments = this.extractAttachments(mail);

            const parsedEmail: ParsedEmail = {
                messageId: mail.messageId || uuidv4(),
                from,
                fromName: mail.from?.value[0]?.name?.trim() || undefined,
                to,
                cc,
                bcc,
                replyTo,
                subject: mail.subject || '(No Subject)',
                htmlBody: mail.html || undefined,
                textBody: mail.text || undefined,
                rawEmail,
                rawSource: rawEmailBuffer,
                size,
                headers,
                rawHeaders,
                attachments,
            };

            logger.info('Email parsed successfully', {
                messageId: parsedEmail.messageId,
                subject: parsedEmail.subject,
                attachmentCount: attachments.length,
            });

            return parsedEmail;
        } catch (error) {
            logger.error('Failed to parse email', error);
            throw error;
        }
    }

    /**
     * Extract email address from AddressObject
     */
    private extractAddress(addressObj: AddressObject | AddressObject[] | undefined): string {
        if (!addressObj) return '';

        if (Array.isArray(addressObj)) {
            return addressObj.map(addr => addr.text).join(', ');
        }

        return addressObj.text || '';
    }

    /**
     * Extract headers from parsed mail
     */
    private extractHeaders(headers: Map<string, any>): EmailHeader[] {
        const emailHeaders: EmailHeader[] = [];

        headers.forEach((value, key) => {
            // Convert value to string
            let stringValue: string;

            if (Array.isArray(value)) {
                stringValue = value.join(', ');
            } else if (typeof value === 'object') {
                stringValue = JSON.stringify(value);
            } else {
                stringValue = String(value);
            }

            emailHeaders.push({
                key,
                value: stringValue,
            });
        });

        return emailHeaders;
    }

    /**
     * Keep header values exactly as sent so they can be forwarded unchanged
     */
    private extractRawHeaders(lines: ParsedMail['headerLines'] | undefined): EmailHeader[] {
        return (lines ?? []).map(({ line }) => {
            const separator = line.indexOf(':');

            return {
                key: line.slice(0, separator).trim(),
                value: line.slice(separator + 1).replace(/^\s+/, ''),
            };
        });
    }

    /**
     * Extract attachments from parsed mail
     */
    private extractAttachments(mail: ParsedMail): EmailAttachment[] {
        if (!mail.attachments || mail.attachments.length === 0) {
            return [];
        }

        return mail.attachments.map(attachment => ({
            filename: attachment.filename || 'unnamed',
            contentType: attachment.contentType || 'application/octet-stream',
            size: attachment.size || 0,
            content: attachment.content,
            cid: attachment.cid,
            contentDisposition: attachment.contentDisposition,
        }));
    }
}

export default new EmailParser();
