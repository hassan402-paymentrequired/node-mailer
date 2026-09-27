type Row = Record<string, any>;

// Minimal in-memory stand-in for the knex queries planQuotaService makes.
const tables: Record<string, Row[]> = {};

function query(rows: Row[]) {
  const clauses: { or: boolean; test: (row: Row) => boolean }[] = [];

  const condition = (a: any, b?: any, c?: any): ((row: Row) => boolean) => {
    if (typeof a === 'function') {
      const group = query([]);
      a(group);
      return (row) => group.matches(row);
    }

    if (typeof a === 'object') {
      return (row) => Object.entries(a).every(([key, value]) => row[key] === value);
    }

    if (c === undefined) {
      return (row) => row[a] === b;
    }

    return (row) => (b === '>' ? row[a] > c : b === '>=' ? row[a] >= c : row[a] === c);
  };

  const api: any = {
    where: (a: any, b?: any, c?: any) => (clauses.push({ or: false, test: condition(a, b, c) }), api),
    orWhere: (a: any, b?: any, c?: any) => (clauses.push({ or: true, test: condition(a, b, c) }), api),
    whereIn: (key: string, values: unknown[]) => (clauses.push({ or: false, test: (row) => values.includes(row[key]) }), api),
    whereNull: (key: string) => (clauses.push({ or: false, test: (row) => row[key] == null }), api),
    matches: (row: Row) =>
      clauses.reduce((result, clause, index) => {
        if (index === 0) return clause.test(row);
        return clause.or ? result || clause.test(row) : result && clause.test(row);
      }, true),
    first: async () => rows.find(api.matches),
    select: async () => rows.filter(api.matches),
  };

  return api;
}

jest.mock('../config/database', () => ({
  __esModule: true,
  default: (table: string) => query(tables[table] ?? []),
}));

import planQuotaService from './planQuotaService';

const FREE = { id: 1, slug: 'free', is_active: true, limits: JSON.stringify({ emails_per_month: 100 }) };
const PRO = { id: 2, slug: 'pro', is_active: true, limits: JSON.stringify({ emails_per_month: 5000 }) };

beforeEach(() => {
  tables.users = [];
  tables.workspaces = [];
  tables.workspace_user = [];
  tables.workspace_subscriptions = [];
  tables.plans = [FREE, PRO];
  tables.email_sends = [];
});

describe('planQuotaService.resolveWorkspaceId', () => {
  beforeEach(() => {
    tables.workspaces = [
      { id: 'ws-own', owner_id: 1 },
      { id: 'ws-team', owner_id: 2 },
    ];
  });

  it('uses the selected workspace when the user owns it', async () => {
    tables.users = [{ id: 1, selected_workspace_id: 'ws-own' }];

    expect(await planQuotaService.resolveWorkspaceId(1)).toBe('ws-own');
  });

  it('uses the selected workspace when the user is an accepted member', async () => {
    tables.users = [{ id: 1, selected_workspace_id: 'ws-team' }];
    tables.workspace_user = [{ workspace_id: 'ws-team', user_id: 1, status: 'accepted' }];

    expect(await planQuotaService.resolveWorkspaceId(1)).toBe('ws-team');
  });

  it('ignores a selection the user no longer has access to', async () => {
    tables.users = [{ id: 1, selected_workspace_id: 'ws-team' }];
    tables.workspace_user = [{ workspace_id: 'ws-team', user_id: 1, status: 'pending' }];

    expect(await planQuotaService.resolveWorkspaceId(1)).toBe('ws-own');
  });

  it('falls back to an accepted membership when the user owns nothing', async () => {
    tables.users = [{ id: 3, selected_workspace_id: null }];
    tables.workspace_user = [{ workspace_id: 'ws-team', user_id: 3, status: 'accepted' }];

    expect(await planQuotaService.resolveWorkspaceId(3)).toBe('ws-team');
  });

  it('returns null without any workspace', async () => {
    tables.users = [{ id: 4, selected_workspace_id: 'ws-team' }];

    expect(await planQuotaService.resolveWorkspaceId(4)).toBeNull();
  });
});

describe('planQuotaService subscriptions', () => {
  const subscription = (overrides: Row) => ({
    workspace_id: 'ws',
    plan_id: PRO.id,
    status: 'active',
    monthly_volume: null,
    current_period_start: null,
    current_period_end: null,
    ...overrides,
  });

  it('treats a subscription without an end date as active, like Laravel', async () => {
    tables.workspace_subscriptions = [subscription({ current_period_end: null })];

    expect(await planQuotaService.emailQuota('ws')).toBe(5000);
  });

  it('uses the subscription volume when set', async () => {
    tables.workspace_subscriptions = [
      subscription({ monthly_volume: 20000, current_period_end: new Date(Date.now() + 86_400_000) }),
    ];

    expect(await planQuotaService.emailQuota('ws')).toBe(20000);
  });

  it('falls back to the free plan once the subscription has ended', async () => {
    tables.workspace_subscriptions = [subscription({ current_period_end: new Date(Date.now() - 1000) })];

    expect(await planQuotaService.emailQuota('ws')).toBe(100);
  });

  it('falls back to the free plan for a cancelled subscription', async () => {
    tables.workspace_subscriptions = [subscription({ status: 'canceled' })];

    expect(await planQuotaService.emailQuota('ws')).toBe(100);
  });
});
