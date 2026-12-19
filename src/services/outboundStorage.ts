import db from '../config/database';
import type { SendingAccountAuth } from '../types/outbound';
import { isUnknownTable } from '../utils/mysqlErrors';
import { ulid } from 'ulid';
import type { SmtpLogEntry } from '../types/outbound';

const FREE_SENDS_PER_MONTH = parseInt(process.env.MAILVOIDR_FREE_SENDS_PER_MONTH || '100', 10);

function currentMonth(): string {
  const now = new Date();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');

  return `${now.getUTCFullYear()}-${month}`;
}

class SendCreditService {
  async getFreeRemaining(userId: number): Promise<number> {
    const month = currentMonth();
    const usage = await db('send_free_usage')
      .where({ user_id: userId, month })
      .first();

    const used = usage?.used_count ?? 0;

    return Math.max(0, FREE_SENDS_PER_MONTH - used);
  }

  async getPurchasedBalance(userId: number): Promise<number> {
    const credits = await db('send_credits').where({ user_id: userId }).first();

    return credits?.balance ?? 0;
  }

  async getTotalAvailable(userId: number): Promise<number> {
    const [free, purchased] = await Promise.all([
      this.getFreeRemaining(userId),
      this.getPurchasedBalance(userId),
    ]);

    return free + purchased;
  }

  async canSend(userId: number, count = 1): Promise<boolean> {
    return (await this.getTotalAvailable(userId)) >= count;
  }

  async deduct(userId: number, referenceId?: string): Promise<'free' | 'purchased'> {
    return db.transaction(async (trx) => {
      const month = currentMonth();
      let usage = await trx('send_free_usage').where({ user_id: userId, month }).first();

      if (!usage) {
        const usageId = ulid();
        await trx('send_free_usage').insert({
          id: usageId,
          user_id: userId,
          month,
          used_count: 0,
          created_at: new Date(),
          updated_at: new Date(),
        });
        usage = { used_count: 0 };
      }

      if (usage.used_count < FREE_SENDS_PER_MONTH) {
        await trx('send_free_usage')
          .where({ user_id: userId, month })
          .increment('used_count', 1)
          .update({ updated_at: new Date() });

        return 'free';
      }

      const credits = await trx('send_credits').where({ user_id: userId }).first();

      if (!credits || credits.balance < 1) {
        throw new Error('Insufficient send credits');
      }

      await trx('send_credits')
        .where({ user_id: userId })
        .decrement('balance', 1)
        .update({ updated_at: new Date() });

      await trx('send_credit_transactions').insert({
        id: ulid(),
        user_id: userId,
        amount: -1,
        type: 'deduction',
        reference_id: referenceId ?? null,
        description: 'Outbound email send',
        created_at: new Date(),
        updated_at: new Date(),
      });

      return 'purchased';
    });
  }
}

class SmtpLogService {
  async write(entry: SmtpLogEntry): Promise<void> {
    await db('smtp_logs').insert({
      id: ulid(),
      user_id: entry.userId ?? null,
      status: entry.status,
      command: entry.command ?? null,
      response: entry.response ?? null,
      ip_address: entry.ipAddress ?? null,
      error: entry.error ?? null,
      created_at: new Date(),
      updated_at: new Date(),
    });
  }
}

class SendingAccountStorage {
  /** False once live sending was switched off, which suspending an account also does. */
  async isActive(id: string | undefined): Promise<boolean> {
    if (!id) {
      return false;
    }

    return Boolean(await db('sending_accounts').where({ id, is_active: true }).first('id'));
  }

  /** Checks a live SMTP login and returns the workspace its mail belongs to. */
  async authenticate(username?: string, password?: string): Promise<SendingAccountAuth | null> {
    if (!username || !password) {
      return null;
    }

    try {
      const credential = await db('smtp_credentials')
        .join('workspaces', 'workspaces.id', 'smtp_credentials.workspace_id')
        // Live sending for a workspace runs on its owner's account.
        .join('sending_accounts', 'sending_accounts.user_id', 'workspaces.owner_id')
        .where({
          'smtp_credentials.username': username,
          'smtp_credentials.password': password,
          'sending_accounts.is_active': true,
        })
        .first(
          'sending_accounts.id as id',
          'sending_accounts.user_id as user_id',
          'smtp_credentials.username as username',
          'smtp_credentials.workspace_id as workspace_id',
        );

      return credential
        ? {
            id: credential.id,
            userId: credential.user_id,
            username: credential.username,
            workspaceId: credential.workspace_id,
          }
        : null;
    } catch (error) {
      // This server is deployed before the Laravel migration that adds the table.
      // Only then: once it exists, the old columns must not let a login in.
      if (!isUnknownTable(error, 'smtp_credentials')) {
        throw error;
      }
    }

    const account = await db('sending_accounts')
      .where({ username, password, is_active: true })
      .first('id', 'user_id', 'username');

    return account
      ? { id: account.id, userId: account.user_id, username: account.username }
      : null;
  }
}

export const sendCreditService = new SendCreditService();
export const smtpLogService = new SmtpLogService();
export const sendingAccountStorage = new SendingAccountStorage();
