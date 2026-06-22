import db from '../config/database';
import { extractDomainFromAddress } from '../utils/emailAddresses';

const MAILVOIDR_DOMAIN = (process.env.MAILVOIDR_DOMAIN || 'mailvoidr.com').toLowerCase();

class DomainValidationService {
  isMailvoidrSubdomain(email: string): boolean {
    const domain = extractDomainFromAddress(email);

    return domain === MAILVOIDR_DOMAIN || domain.endsWith(`.${MAILVOIDR_DOMAIN}`);
  }

  async isFromAddressAllowed(userId: number, fromAddress: string): Promise<boolean> {
    if (this.isMailvoidrSubdomain(fromAddress)) {
      return true;
    }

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

  dkimSigningDomain(fromAddress: string): string {
    if (this.isMailvoidrSubdomain(fromAddress)) {
      return MAILVOIDR_DOMAIN;
    }

    return extractDomainFromAddress(fromAddress);
  }

  async findSuppressedRecipients(userId: number, recipients: string[]): Promise<string[]> {
    if (recipients.length === 0) {
      return [];
    }

    const normalized = recipients.map((email) => email.toLowerCase());

    return db('suppressions')
      .where('user_id', userId)
      .whereIn('email_address', normalized)
      .pluck('email_address');
  }
}

export default new DomainValidationService();
