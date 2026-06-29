import db from '../config/database';
import { normalizeClientIp } from '../utils/normalizeIp';

class IpWhitelistService {
  async isWhitelisted(sendingAccountId: string, clientIp?: string | null): Promise<boolean> {
    const normalized = normalizeClientIp(clientIp);

    if (!normalized) {
      return false;
    }

    const record = await db('whitelisted_sending_ips')
      .where({
        sending_account_id: sendingAccountId,
        ip_address: normalized,
      })
      .first('id');

    return Boolean(record);
  }
}

export default new IpWhitelistService();
