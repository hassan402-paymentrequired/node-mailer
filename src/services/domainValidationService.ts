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

  /** Only the sending workspace's own domains and whitelisted IPs count. */
  async isFromAddressAllowed(
    workspaceId: string | null,
    fromAddress: string,
    clientIp?: string | null,
    sendingAccountId?: string | null,
  ): Promise<boolean> {
    if (this.isMailvoidrSubdomain(fromAddress)) {
      return true;
    }

    if (await this.findVerifiedDomainId(workspaceId, fromAddress)) {
      return true;
    }

    if (workspaceId && sendingAccountId && clientIp) {
      return ipWhitelistService.isWhitelisted(sendingAccountId, workspaceId, clientIp);
    }

    return false;
  }

  async findVerifiedDomainId(workspaceId: string | null, fromAddress: string): Promise<string | null> {
    const domain = extractDomainFromAddress(fromAddress);

    if (!workspaceId || !domain || this.isMailvoidrSubdomain(fromAddress)) {
      return null;
    }

    const record = await db('verified_domains')
      .where({ workspace_id: workspaceId, domain, status: 'verified' })
      .first('id');

    return record?.id ?? null;
  }

  async resolveDkimSigningDomain(workspaceId: string | null, fromAddress: string): Promise<string> {
    if (this.isMailvoidrSubdomain(fromAddress)) {
      return MAILVOIDR_DOMAIN;
    }

    const verified = await this.findVerifiedDomainId(workspaceId, fromAddress);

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
