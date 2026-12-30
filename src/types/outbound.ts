import type { RecipientOutcome } from '../services/recipientStore';

export interface SendingAccountAuth {
  id: string;
  userId: number;
  username: string;
  /** Missing only until the smtp_credentials migration has run. */
  workspaceId?: string;
}

export interface OutboundAttachment {
  filename: string;
  contentType?: string;
  content: Buffer;
  cid?: string;
  contentDisposition?: 'attachment' | 'inline';
}

export interface OutboundHeader {
  key: string;
  value: string;
}

export interface OutboundSendPayload {
  userId: number;
  fromAddress: string;
  fromName?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string;
  attachments?: OutboundAttachment[];
  /** Client headers forwarded verbatim (already filtered by forwardableHeaders). */
  headers?: OutboundHeader[];
  messageId?: string;
  source: 'smtp' | 'api';
  ipAddress?: string;
  sendingAccountId?: string;
  emailSendId?: string;
  /** Workspace that owns the send. Suppression checks and campaign caps use it. */
  workspaceId?: string;
  /**
   * `transactional` (default) or `campaign`. `bulk` / `newsletter` normalize to campaign.
   * Campaign mail uses the bulk DKIM selector, return-path domain, and send caps.
   */
  messageType?: 'transactional' | 'campaign' | 'bulk' | 'newsletter';
}

export interface OutboundSendResult {
  emailSendId: string;
  recipients: RecipientOutcome[];
  messageId: string;
  returnPath: string;
  emailUsage: {
    used: number;
    limit: number | null;
    remaining: number | null;
  } | null;
}

export interface SmtpLogEntry {
  userId?: number;
  status: 'success' | 'failed';
  command?: string;
  response?: string;
  ipAddress?: string;
  error?: string;
}
