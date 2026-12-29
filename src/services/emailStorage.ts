import db from '../config/database';
import { ParsedEmail, StoredEmail, StoredAttachment, StoredHeader } from '../types/email';
import logger from '../utils/logger';
import fs from 'fs/promises';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { ulid } from 'ulid';

class EmailStorage {
    private attachmentsPath: string;

    constructor() {
        this.attachmentsPath = process.env.ATTACHMENTS_PATH || './storage/attachments';
        this.ensureAttachmentsDirectory();
    }

    /**
     * Ensure attachments directory exists
     */
    private async ensureAttachmentsDirectory(): Promise<void> {
        try {
            await fs.mkdir(this.attachmentsPath, { recursive: true });
            logger.info('Attachments directory ready', { path: this.attachmentsPath });
        } catch (error) {
            logger.error('Failed to create attachments directory', error);
        }
    }

    /**
     * Store email and related data in database
     */
    async storeEmail(parsedEmail: ParsedEmail, inboxId: string): Promise<string> {
        // Validate inputs
        if (!inboxId || typeof inboxId !== 'string') {
            throw new Error('Invalid inbox ID');
        }

        if (!parsedEmail.messageId || !parsedEmail.from || !parsedEmail.to) {
            throw new Error('Invalid email data: missing required fields');
        }

        const trx = await db.transaction();

        try {
            logger.info('Storing email in database', {
                messageId: parsedEmail.messageId,
                subject: parsedEmail.subject,
                inboxId,
                size: parsedEmail.size,
            });

            const emailId = ulid();

            // Insert email record
            await trx('emails').insert({
                id: emailId,
                inbox_id: inboxId,
                message_id: parsedEmail.messageId,
                from: parsedEmail.from,
                to: parsedEmail.to,
                cc: parsedEmail.cc || null,
                bcc: parsedEmail.bcc || null,
                subject: parsedEmail.subject || '(No Subject)',
                html_body: parsedEmail.htmlBody || null,
                text_body: parsedEmail.textBody || null,
                raw_email: parsedEmail.rawEmail,
                size: parsedEmail.size,
                created_at: new Date(),
                updated_at: new Date(),
            });

            logger.debug('Email record inserted', { emailId });

            // Store headers
            if (parsedEmail.headers.length > 0) {
                await this.storeHeaders(trx, emailId, parsedEmail.headers);
            }

            // Store attachments
            if (parsedEmail.attachments.length > 0) {
                await this.storeAttachments(trx, emailId, parsedEmail.attachments);
            }

            // Commit transaction
            await trx.commit();

            logger.info('Email stored successfully', {
                emailId,
                messageId: parsedEmail.messageId,
                headerCount: parsedEmail.headers.length,
                attachmentCount: parsedEmail.attachments.length,
            });

            return emailId;
        } catch (error) {
            // Rollback transaction on error
            await trx.rollback();
            logger.error('Failed to store email', error);
            throw error;
        }
    }

    /**
     * Store email for virtual email address (new feature)
     * Similar to storeEmail but links to virtual_email_addresses instead of inboxes
     */
    async storeEmailForVirtualAddress(parsedEmail: ParsedEmail, virtualEmailId: string): Promise<string> {
        // Validate inputs
        if (!virtualEmailId || typeof virtualEmailId !== 'string') {
            throw new Error('Invalid virtual email ID');
        }

        if (!parsedEmail.messageId || !parsedEmail.from || !parsedEmail.to) {
            throw new Error('Invalid email data: missing required fields');
        }

        const trx = await db.transaction();

        try {
            logger.info('Storing email for virtual address', {
                messageId: parsedEmail.messageId,
                subject: parsedEmail.subject,
                virtualEmailId,
                size: parsedEmail.size,
            });

            const emailId = ulid();

            // Insert email record linked to virtual email address
            await trx('emails').insert({
                id: emailId,
                virtual_email_address_id: virtualEmailId, // NEW: Link to virtual address
                inbox_id: null, // No inbox association
                message_id: parsedEmail.messageId,
                from: parsedEmail.from,
                to: parsedEmail.to,
                cc: parsedEmail.cc || null,
                bcc: parsedEmail.bcc || null,
                subject: parsedEmail.subject || '(No Subject)',
                html_body: parsedEmail.htmlBody || null,
                text_body: parsedEmail.textBody || null,
                raw_email: parsedEmail.rawEmail,
                size: parsedEmail.size,
                created_at: new Date(),
                updated_at: new Date(),
            });

            logger.debug('Email record inserted for virtual address', { emailId });

            // Store headers
            if (parsedEmail.headers.length > 0) {
                await this.storeHeaders(trx, emailId, parsedEmail.headers);
            }

            // Store attachments
            if (parsedEmail.attachments.length > 0) {
                await this.storeAttachments(trx, emailId, parsedEmail.attachments);
            }

            // Commit transaction
            await trx.commit();

            logger.info('Email stored successfully for virtual address', {
                emailId,
                messageId: parsedEmail.messageId,
                headerCount: parsedEmail.headers.length,
                attachmentCount: parsedEmail.attachments.length,
            });

            return emailId;
        } catch (error) {
            // Rollback transaction on error
            await trx.rollback();
            logger.error('Failed to store email for virtual address', error);
            throw error;
        }
    }

    /**
     * Store email headers
     */
    private async storeHeaders(trx: any, emailId: string, headers: any[]): Promise<void> {
        const headerRecords = headers.map(header => ({
            id: ulid(),
            email_id: emailId,
            key: header.key,
            value: header.value,
            created_at: new Date(),
            updated_at: new Date(),
        }));

        await trx('headers').insert(headerRecords);
        logger.debug('Headers stored', { count: headerRecords.length });
    }

    /**
     * Store email attachments
     */
    private async storeAttachments(trx: any, emailId: string, attachments: any[]): Promise<void> {
        for (const attachment of attachments) {
            // The sender chose attachment.filename, so it must never be part of the path.
            const uniqueFilename = uuidv4();
            const storagePath = path.resolve(this.attachmentsPath, uniqueFilename); // Use absolute path

            // Ensure directory exists
            await this.ensureAttachmentsDirectory();

            // Save file to disk
            await fs.writeFile(storagePath, attachment.content);
            logger.debug('Attachment saved to disk', { 
                filename: uniqueFilename,
                path: storagePath,
                size: attachment.size 
            });

            // Insert attachment record with absolute path
            await trx('attachments').insert({
                 id: ulid(),
                email_id: emailId,
                filename: attachment.filename,
                content_type: attachment.contentType,
                size: attachment.size,
                storage_path: storagePath, // Store absolute path
                created_at: new Date(),
                updated_at: new Date(),
            });
        }

        logger.debug('Attachments stored', { count: attachments.length });
    }

    /**
     * Authenticate inbox credentials and return inbox ID
     * This is how emails are routed to the correct application/inbox
     */
    async authenticateInbox(username?: string, password?: string): Promise<string | null> {
        try {

            if (!username || !password) {
                logger.warn('Missing username or password for inbox authentication');
                return null;
            }


            logger.debug('Authenticating inbox credentials', { username });

            const inbox = await db('inboxes')
                .where({ username, password })
                .andWhere('is_active', true)
                .first('id', 'name');

            if (inbox) {
                logger.info('Inbox authenticated successfully', {
                    inboxId: inbox.id,
                    inboxName: inbox.name
                });
                return inbox.id as string; // ULID is stored as string
            }

            logger.warn('Invalid inbox credentials', { username });
            return null;
        } catch (error) {
            logger.error('Error authenticating inbox', error);
            return null;
        }
    }

    /**
     * Get default inbox ID (fallback when authentication is optional)
     */
    async getDefaultInboxId(): Promise<string | null> {
        try {
            const inbox = await db('inboxes')
                .where('is_active', true)
                .orderBy('id', 'asc')
                .first('id');
            return inbox?.id as string | null;
        } catch (error) {
            logger.warn('Could not fetch default inbox', error);
            return null;
        }
    }
}

export default new EmailStorage();
