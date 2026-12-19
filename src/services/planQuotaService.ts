import db from '../config/database';

interface PlanLimits {
  emails_per_month?: number | null;
  sandbox_messages_per_month?: number | null;
  sends_per_minute?: number | null;
  features?: Record<string, unknown>;
}

interface EmailUsage {
  used: number;
  limit: number | null;
  remaining: number | null;
}

function startOfUtcMonth(): Date {
  const now = new Date();

  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function parseJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value;
  }

  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);

      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  return [];
}

function parseLimits(value: unknown): PlanLimits {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as PlanLimits;
    } catch {
      return {};
    }
  }

  return (value as PlanLimits) ?? {};
}

function recipientCount(row: {
  to_addresses: unknown;
  cc: unknown;
  bcc: unknown;
}): number {
  return (
    parseJsonArray(row.to_addresses).length
    + parseJsonArray(row.cc).length
    + parseJsonArray(row.bcc).length
  );
}

class PlanQuotaService {
  /** Same rules as User::currentWorkspace() in Laravel. */
  async resolveWorkspaceId(userId: number): Promise<string | null> {
    const user = await db('users').where({ id: userId }).first('selected_workspace_id');
    const selected = user?.selected_workspace_id as string | undefined;

    // A stale selection (removed from that workspace) must not count sends against it.
    if (selected && (await this.canAccessWorkspace(userId, selected))) {
      return selected;
    }

    const owned = await db('workspaces').where({ owner_id: userId }).first('id');

    if (owned) {
      return owned.id;
    }

    const membership = await db('workspace_user')
      .where({ user_id: userId, status: 'accepted' })
      .first('workspace_id');

    return membership?.workspace_id ?? null;
  }

  /** Workspace::hasMember(): the owner, or an accepted member. */
  async canAccessWorkspace(userId: number, workspaceId: string): Promise<boolean> {
    const workspace = await db('workspaces').where({ id: workspaceId }).first('owner_id');

    if (!workspace) {
      return false;
    }

    if (Number(workspace.owner_id) === userId) {
      return true;
    }

    const membership = await db('workspace_user')
      .where({ workspace_id: workspaceId, user_id: userId, status: 'accepted' })
      .first('user_id');

    return Boolean(membership);
  }

  /** Same rules as WorkspaceSubscription::isActive(): no end date means still active. */
  private async activeSubscription(workspaceId: string) {
    return db('workspace_subscriptions')
      .where({ workspace_id: workspaceId })
      .whereIn('status', ['active', 'trialing'])
      .where((query) => query.whereNull('current_period_end').orWhere('current_period_end', '>', new Date()))
      .first();
  }

  async emailUsagePeriodStart(workspaceId: string): Promise<Date> {
    const subscription = await this.activeSubscription(workspaceId);

    if (subscription?.current_period_start) {
      return new Date(subscription.current_period_start);
    }

    return startOfUtcMonth();
  }

  async emailQuota(workspaceId: string): Promise<number | null> {
    const subscription = await this.activeSubscription(workspaceId);

    if (subscription?.monthly_volume) {
      // Extra emails bought for this period stack on the plan volume (same as
      // WorkspacePlanService::emailQuota). The column may not exist before the
      // Laravel migration runs, hence the fallback.
      return Number(subscription.monthly_volume) + Number(subscription.extra_emails ?? 0);
    }

    const plan = await this.planForWorkspace(workspaceId);
    const limits = parseLimits(plan?.limits);

    if (limits.emails_per_month === undefined || limits.emails_per_month === null) {
      return null;
    }

    return Number(limits.emails_per_month);
  }

  async monthlyEmailCount(workspaceId: string): Promise<number> {
    const periodStart = await this.emailUsagePeriodStart(workspaceId);
    // Count every attempt (including failed) so failed deliveries cannot free quota.
    const rows = await db('email_sends')
      .where({ workspace_id: workspaceId })
      .where('created_at', '>=', periodStart)
      .select('to_addresses', 'cc', 'bcc');

    return rows.reduce((total, row) => total + recipientCount(row), 0);
  }

  async emailUsage(workspaceId: string | null): Promise<EmailUsage | null> {
    if (!workspaceId) {
      return null;
    }

    const used = await this.monthlyEmailCount(workspaceId);
    const limit = await this.emailQuota(workspaceId);

    return {
      used,
      limit,
      remaining: limit === null ? null : Math.max(0, limit - used),
    };
  }

  async assertCanSend(workspaceId: string | null, recipientCount: number): Promise<void> {
    if (!workspaceId) {
      throw new Error('No workspace selected for sending');
    }

    if (recipientCount < 1) {
      return;
    }

    const limit = await this.emailQuota(workspaceId);

    if (limit === null) {
      return;
    }

    const used = await this.monthlyEmailCount(workspaceId);

    if (used + recipientCount > limit) {
      throw new Error('Monthly email plan limit reached');
    }
  }

  async hasFeature(workspaceId: string | null, feature: string): Promise<boolean> {
    if (!workspaceId) {
      return false;
    }

    const plan = await this.planForWorkspace(workspaceId);
    const limits = parseLimits(plan?.limits);

    return limits.features?.[feature] === true;
  }

  /**
   * Counts email_sends created in the last 60s (any source) against the workspace's
   * plan.limits.sends_per_minute. Only called for direct SMTP submissions — the
   * relay path (dashboard/API) is gated upstream by Laravel's per-plan rate limiters
   * before a request ever reaches this service.
   */
  async assertSendRateLimit(workspaceId: string | null): Promise<void> {
    if (!workspaceId) {
      return;
    }

    const plan = await this.planForWorkspace(workspaceId);
    const limits = parseLimits(plan?.limits);
    const perMinute = limits.sends_per_minute;

    if (perMinute === undefined || perMinute === null) {
      return; // unlimited for this plan
    }

    const numericLimit = Number(perMinute);

    if (!Number.isFinite(numericLimit) || numericLimit <= 0) {
      return; // 0/invalid = rate limiting disabled for this plan
    }

    const since = new Date(Date.now() - 60_000);
    const row = await db('email_sends')
      .where({ workspace_id: workspaceId })
      .where('created_at', '>=', since)
      .count('* as count')
      .first();

    const used = Number(row?.count ?? 0);

    if (used >= numericLimit) {
      throw new Error(
        `Send rate limit reached (${numericLimit}/minute) for the ${plan?.slug ?? 'current'} plan. Slow down or upgrade.`,
      );
    }
  }

  async hasQuotaRemaining(userId: number, loginWorkspaceId?: string): Promise<boolean> {
    const workspaceId = loginWorkspaceId ?? (await this.resolveWorkspaceId(userId));

    if (!workspaceId) {
      return false;
    }

    const usage = await this.emailUsage(workspaceId);

    return usage?.remaining === null || (usage?.remaining ?? 0) > 0;
  }

  async sandboxMessageQuota(workspaceId: string): Promise<number | null> {
    const plan = await this.planForWorkspace(workspaceId);
    const limits = parseLimits(plan?.limits);

    if (limits.sandbox_messages_per_month === undefined || limits.sandbox_messages_per_month === null) {
      return null;
    }

    return Number(limits.sandbox_messages_per_month);
  }

  async monthlySandboxMessageCount(workspaceId: string): Promise<number> {
    const periodStart = await this.emailUsagePeriodStart(workspaceId);
    const inboxIds = await db('inboxes')
      .where({ workspace_id: workspaceId })
      .pluck('id');

    if (!inboxIds.length) {
      return 0;
    }

    const row = await db('emails')
      .whereIn('inbox_id', inboxIds)
      .where('created_at', '>=', periodStart)
      .count('* as count')
      .first();

    return Number(row?.count ?? 0);
  }

  async assertCanCaptureSandbox(workspaceId: string | null, messageCount = 1): Promise<void> {
    if (!workspaceId) {
      return;
    }

    if (messageCount < 1) {
      return;
    }

    const limit = await this.sandboxMessageQuota(workspaceId);

    if (limit === null) {
      return;
    }

    const used = await this.monthlySandboxMessageCount(workspaceId);

    if (used + messageCount > limit) {
      throw new Error('Monthly sandbox testing plan limit reached');
    }
  }

  private async planForWorkspace(workspaceId: string) {
    const subscription = await this.activeSubscription(workspaceId);

    if (subscription?.plan_id) {
      const subscribedPlan = await db('plans').where({ id: subscription.plan_id }).first();

      if (subscribedPlan) {
        return subscribedPlan;
      }
    }

    return db('plans').where({ slug: 'free', is_active: true }).first();
  }
}

export default new PlanQuotaService();
