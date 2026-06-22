import type { Server as SocketIOServer } from 'socket.io';
import db from '../config/database';
import logger from '../utils/logger';

export async function collectWorkspaceUserIds(
  userId: string | number | null | undefined,
  workspaceId: string | null | undefined,
): Promise<Set<string>> {
  const userIdsToNotify = new Set<string>();

  if (userId) {
    userIdsToNotify.add(String(userId));
  }

  if (!workspaceId) {
    return userIdsToNotify;
  }

  const workspace = await db('workspaces')
    .where('id', workspaceId)
    .select('owner_id')
    .first();

  if (workspace?.owner_id) {
    userIdsToNotify.add(String(workspace.owner_id));
  }

  const workspaceMembers = await db('workspace_user')
    .where('workspace_id', workspaceId)
    .where('status', 'accepted')
    .select('user_id')
    .pluck('user_id') as number[];

  workspaceMembers.forEach((memberId) => {
    userIdsToNotify.add(String(memberId));
  });

  return userIdsToNotify;
}

export function emitNewEmailNotifications(
  io: SocketIOServer,
  userIds: Set<string>,
  payload: { id: string; type?: string; virtual_email_id?: string },
): void {
  userIds.forEach((notifyUserId) => {
    io.to(`user-${notifyUserId}`).emit('new-email', payload);
  });
}

export async function notifyUsersOfNewEmail(
  io: SocketIOServer,
  options: {
    emailId: string;
    userId?: string | number | null;
    workspaceId?: string | null;
    type?: string;
    virtualEmailId?: string;
    logContext?: Record<string, unknown>;
  },
): Promise<void> {
  const userIds = await collectWorkspaceUserIds(options.userId, options.workspaceId ?? null);

  if (userIds.size === 0) {
    return;
  }

  emitNewEmailNotifications(io, userIds, {
    id: options.emailId,
    ...(options.type ? { type: options.type } : {}),
    ...(options.virtualEmailId ? { virtual_email_id: options.virtualEmailId } : {}),
  });

  logger.info('📤 WebSocket event emitted', {
    emailId: options.emailId,
    notifiedUsers: Array.from(userIds),
    ...options.logContext,
  });
}
