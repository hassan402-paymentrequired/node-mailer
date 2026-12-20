import type { Server as SocketIOServer } from 'socket.io';
import type { SMTPServerSession } from 'smtp-server';
import db from '../config/database';
import bounceHandler from './bounceHandler';
import emailStorage from './emailStorage';
import emailAnalysisService from './emailAnalysisService';
import { notifyUsersOfNewEmail } from './emailNotificationService';
import planQuotaService from './planQuotaService';
import type { ParsedEmail } from '../types/email';
import logger from '../utils/logger';

const ANONYMOUS_EMAIL_LIMIT = 5;

export async function deliverBounceEmail(
  emailSendId: string,
  parsedEmail: ParsedEmail,
): Promise<void> {
  await bounceHandler.process(emailSendId, parsedEmail);

  logger.info('✅ Bounce processed', { emailSendId });
}

export async function deliverVirtualEmail(
  session: SMTPServerSession,
  parsedEmail: ParsedEmail,
  io: SocketIOServer,
): Promise<string> {
  const virtualEmailId = session.virtualEmailId!;

  const emailId = await emailStorage.storeEmailForVirtualAddress(parsedEmail, virtualEmailId);

  await emailAnalysisService.analyzeAndStore(emailId, parsedEmail);

  logger.info('✅ Email stored for virtual address', {
    emailId,
    virtualEmailId,
    subject: parsedEmail.subject,
    size: parsedEmail.size,
  });

  if (session.isAnonymous) {
    await db('virtual_email_addresses')
      .where('id', virtualEmailId)
      .increment('email_count')
      .update({ last_email_at: new Date() });

    const virtualEmail = await db('virtual_email_addresses')
      .where('id', virtualEmailId)
      .first();

    if (virtualEmail?.ip_address) {
      await db('anonymous_email_sessions')
        .where('ip_address', virtualEmail.ip_address)
        .increment('email_count')
        .update({ last_used_at: new Date() });
    }

    logger.info('Anonymous email count updated', {
      virtualEmailId,
      ipAddress: virtualEmail?.ip_address,
    });
  }

  const virtualEmail = await db('virtual_email_addresses')
    .where('id', virtualEmailId)
    .select('user_id', 'workspace_id')
    .first();

  if (virtualEmail) {
    await notifyUsersOfNewEmail(io, {
      emailId,
      userId: virtualEmail.user_id,
      workspaceId: virtualEmail.workspace_id,
      type: 'virtual',
      virtualEmailId,
      logContext: { virtualEmailId },
    });
  }

  return emailId;
}

export async function deliverInboxEmail(
  session: SMTPServerSession,
  parsedEmail: ParsedEmail,
  io: SocketIOServer,
): Promise<string> {
  const inboxId = session.inboxId;

  if (!inboxId) {
    throw new Error('No valid routing found for this email');
  }

  if (typeof inboxId !== 'string') {
    throw new Error('Invalid inbox configuration');
  }

  const inbox = await db('inboxes')
    .where('id', inboxId)
    .select('user_id', 'workspace_id')
    .first();

  if (inbox?.workspace_id) {
    await planQuotaService.assertCanCaptureSandbox(String(inbox.workspace_id));
  }

  const emailId = await emailStorage.storeEmail(parsedEmail, inboxId);

  await emailAnalysisService.analyzeAndStore(emailId, parsedEmail);

  logger.info('✅ Email processed successfully', {
    emailId,
    inboxId,
    subject: parsedEmail.subject,
    size: parsedEmail.size,
  });

  if (inbox) {
    await notifyUsersOfNewEmail(io, {
      emailId,
      userId: inbox.user_id,
      workspaceId: inbox.workspace_id,
      logContext: { inboxId, workspaceId: inbox.workspace_id || null },
    });
  } else {
    logger.warn('Inbox not found for WebSocket notification', { inboxId });
  }

  return emailId;
}

export async function resolveVirtualRecipient(
  recipientAddress: string,
  session: SMTPServerSession,
): Promise<boolean> {
  const virtualEmail = await db('virtual_email_addresses')
    .where('email_address', recipientAddress)
    .where('is_active', true)
    .whereNull('deleted_at')
    .where((query) => query.whereNull('expires_at').orWhere('expires_at', '>', new Date()))
    .first();

  if (!virtualEmail) {
    return false;
  }

  if (virtualEmail.is_anonymous && virtualEmail.email_count >= ANONYMOUS_EMAIL_LIMIT) {
    logger.warn('Anonymous email limit reached', {
      emailAddress: recipientAddress,
      ipAddress: virtualEmail.ip_address,
      emailCount: virtualEmail.email_count,
    });

    throw new Error('Email limit reached for this address. Sign up to continue.');
  }

  session.virtualEmailId = virtualEmail.id;
  session.isVirtualEmail = true;
  session.isAnonymous = virtualEmail.is_anonymous;

  logger.info('Virtual email address found', {
    recipientAddress,
    virtualEmailId: virtualEmail.id,
    isAnonymous: virtualEmail.is_anonymous,
  });

  return true;
}
