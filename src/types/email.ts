export interface ParsedEmail {
    messageId: string;
    from: string;
    /** The sender's display name, such as "Mailvoidr". */
    fromName?: string;
    to: string;
    cc?: string;
    bcc?: string;
    replyTo?: string;
    subject: string;
    htmlBody?: string;
    textBody?: string;
    rawEmail: string;
    /** The exact bytes received. Signatures are checked against these. */
    rawSource?: Buffer;
    size: number;
    headers: EmailHeader[];
    /** Unparsed header lines as sent by the client (folding preserved). */
    rawHeaders?: EmailHeader[];
    attachments: EmailAttachment[];
}

export interface EmailHeader {
    key: string;
    value: string;
}

export interface EmailAttachment {
    filename: string;
    contentType: string;
    size: number;
    content: Buffer;
    cid?: string;
    contentDisposition?: string;
}

export interface StoredEmail {
    id?: string;
    inbox_id: string; // ULID is a string
    message_id: string;
    from: string;
    to: string;
    cc?: string;
    bcc?: string;
    subject: string;
    html_body?: string;
    text_body?: string;
    raw_email: string;
    size: number;
    created_at?: Date;
    updated_at?: Date;
}

export interface StoredAttachment {
    id?: string;
    email_id: string; // ULID is a string
    filename: string;
    content_type: string;
    size: number;
    storage_path: string;
    created_at?: Date;
    updated_at?: Date;
}

export interface StoredHeader {
    id?: string;
    email_id: string; // ULID is a string
    key: string;
    value: string;
    created_at?: Date;
    updated_at?: Date;
}
