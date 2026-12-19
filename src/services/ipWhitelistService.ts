import db from '../config/database';
import { isUnknownColumn } from '../utils/mysqlErrors';
import { normalizeClientIp } from '../utils/normalizeIp';

class IpWhitelistService {
  async isWhitelisted(
    sendingAccountId: string,
    workspaceId: string,
    clientIp?: string | null,
  ): Promise<boolean> {
    const normalized = normalizeClientIp(clientIp);

    if (!normalized) {
      return false;
    }

    try {
      return Boolean(
        await db('whitelisted_sending_ips').where({ workspace_id: workspaceId, ip_address: normalized }).first('id'),
      );
    } catch (error) {
      // This server is deployed before the Laravel migration that adds the column.
      if (!isUnknownColumn(error, 'workspace_id')) {
        throw error;
      }

      return Boolean(
        await db('whitelisted_sending_ips')
          .where({ sending_account_id: sendingAccountId, ip_address: normalized })
          .first('id'),
      );
    }
  }
}

export default new IpWhitelistService();
