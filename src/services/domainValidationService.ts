import db from '../config/database';
import ipWhitelistService from './ipWhitelistService';
import { extractDomainFromAddress } from '../utils/emailAddresses';
import { isUnknownColumn } from '../utils/mysqlErrors';
import logger from '../utils/logger';

const MAILVOIDR_DOMAIN = (process.env.MAILVOIDR_DOMAIN || 'mailvoidr.com').toLowerCase();

class DomainValidationService {
  isMailvoidrSubdomain(email: string): boolean {
    const domain = extractDomainFromAddress(email);

    return domain === MAILVOIDR_DOMAIN || domain.endsWith(`.${MAILVOIDR_DOMAIN}`);
  }

  async isFromAddressAllowed(
    userId: number,
    fromAddress: string,
    clientIp?: string | null,
    sendingAccountId?: string | null,
  ): Promise<boolean> {
    if (this.isMailvoidrSubdomain(fromAddress)) {
      return true;
    }

    if (await this.hasVerifiedDomain(userId, fromAddress)) {
      return true;
    }

    if (sendingAccountId && clientIp) {
      return ipWhitelistService.isWhitelisted(sendingAccountId, clientIp);
    }

    return false;
  }

  private async hasVerifiedDomain(userId: number, fromAddress: string): Promise<boolean> {
    const domain = extractDomainFromAddress(fromAddress);

    if (!domain) {
      return false;
    }

    const ownedWorkspaceIds = await db('workspaces')
      .where('owner_id', userId)
      .pluck('id');

    const memberWorkspaceIds = await db('workspace_user')
      .where('user_id', userId)
      .where('status', 'accepted')
      .pluck('workspace_id');

    const workspaceIds = [...new Set([...ownedWorkspaceIds, ...memberWorkspaceIds])];

    const verified = await db('verified_domains')
      .where('domain', domain)
      .where('status', 'verified')
      .where((query) => {
        query.where('user_id', userId);

        if (workspaceIds.length > 0) {
          query.orWhereIn('workspace_id', workspaceIds);
        }
      })
      .first('id');

    return Boolean(verified);
  }

  async findVerifiedDomainId(userId: number, fromAddress: string): Promise<string | null> {
    if (this.isMailvoidrSubdomain(fromAddress)) {
      return null;
    }

    const domain = extractDomainFromAddress(fromAddress);

    const ownedWorkspaceIds = await db('workspaces')
      .where('owner_id', userId)
      .pluck('id');

    const memberWorkspaceIds = await db('workspace_user')
      .where('user_id', userId)
      .where('status', 'accepted')
      .pluck('workspace_id');

    const workspaceIds = [...new Set([...ownedWorkspaceIds, ...memberWorkspaceIds])];

    const record = await db('verified_domains')
      .where('domain', domain)
      .where('status', 'verified')
      .where((query) => {
        query.where('user_id', userId);

        if (workspaceIds.length > 0) {
          query.orWhereIn('workspace_id', workspaceIds);
        }
      })
      .first('id');

    return record?.id ?? null;
  }

  async resolveDkimSigningDomain(userId: number, fromAddress: string): Promise<string> {
    if (this.isMailvoidrSubdomain(fromAddress)) {
      return MAILVOIDR_DOMAIN;
    }

    const verified = await this.findVerifiedDomainId(userId, fromAddress);

    if (verified) {
      return extractDomainFromAddress(fromAddress);
    }

    return MAILVOIDR_DOMAIN;
  }

  dkimSigningDomain(fromAddress: string): string {
    if (this.isMailvoidrSubdomain(fromAddress)) {
      return MAILVOIDR_DOMAIN;
    }

    return extractDomainFromAddress(fromAddress);
  }

  /**
   * Suppressions are workspace-scoped. Legacy rows (workspace_id null) still match
   * the sending user until Laravel backfills them. If the column is not migrated
   * yet, fall back to the user_id lookup.
   */
  async findSuppressedRecipients(
    userId: number,
    recipients: string[],
    workspaceId?: string | null,
  ): Promise<string[]> {
    if (recipients.length === 0) {
      return [];
    }

    const normalized = recipients.map((email) => email.toLowerCase());

    try {
      return await this.querySuppressed(userId, normalized, workspaceId);
    } catch (error) {
      if (workspaceId && isUnknownColumn(error, 'workspace_id')) {
        logger.warn('suppressions.workspace_id is missing — suppression check fell back to user_id', {
          userId,
        });

        return this.querySuppressed(userId, normalized, null);
      }

      throw error;
    }
  }

  private async querySuppressed(
    userId: number,
    normalized: string[],
    workspaceId?: string | null,
  ): Promise<string[]> {
    const query = db('suppressions').whereIn('email_address', normalized);

    if (workspaceId) {
      query.where((builder: any) => {
        builder.where('workspace_id', workspaceId).orWhere((legacy: any) => {
          legacy.where('user_id', userId).whereNull('workspace_id');
        });
      });
    } else {
      query.where('user_id', userId);
    }

    const matches = await query.pluck('email_address');

    return [...new Set(matches.map((email: string) => String(email).toLowerCase()))];
  }
}

export default new DomainValidationService();
