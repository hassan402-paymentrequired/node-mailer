type Row = Record<string, unknown>;

const tables: Record<string, Row[]> = {};
let unknownWorkspaceColumn = false;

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

    if (unknownWorkspaceColumn && (a === 'workspace_id' || b === 'workspace_id')) {
      const error = new Error("Unknown column 'workspace_id' in 'where clause'");
      (error as { code?: string }).code = 'ER_BAD_FIELD_ERROR';
      throw error;
    }

    return (row) => row[a] === (c === undefined ? b : c);
  };

  const api: any = {
    where: (a: any, b?: any, c?: any) => {
      clauses.push({ or: false, test: condition(a, b, c) });

      return api;
    },
    orWhere: (a: any, b?: any, c?: any) => {
      clauses.push({ or: true, test: condition(a, b, c) });

      return api;
    },
    whereIn: (key: string, values: unknown[]) => {
      clauses.push({ or: false, test: (row) => values.includes(row[key]) });

      return api;
    },
    whereNull: (key: string) => {
      if (unknownWorkspaceColumn && key === 'workspace_id') {
        const error = new Error("Unknown column 'workspace_id' in 'where clause'");
        (error as { code?: string }).code = 'ER_BAD_FIELD_ERROR';
        throw error;
      }

      clauses.push({ or: false, test: (row) => row[key] == null });

      return api;
    },
    matches: (row: Row) =>
      clauses.reduce((result, clause, index) => {
        if (index === 0) {
          return clause.test(row);
        }

        return clause.or ? result || clause.test(row) : result && clause.test(row);
      }, true),
    pluck: async (column: string) => rows.filter(api.matches).map((row) => row[column]),
  };

  return api;
}

jest.mock('../config/database', () => ({
  __esModule: true,
  default: (table: string) => query(tables[table] ?? []),
}));

import domainValidationService from './domainValidationService';

beforeEach(() => {
  unknownWorkspaceColumn = false;
  tables.suppressions = [
    { email_address: 'teammate@ex.com', user_id: 2, workspace_id: 'ws' },
    { email_address: 'legacy-self@ex.com', user_id: 1, workspace_id: null },
    { email_address: 'legacy-other@ex.com', user_id: 9, workspace_id: null },
    { email_address: 'other-workspace@ex.com', user_id: 1, workspace_id: 'other' },
    { email_address: 'mine@ex.com', user_id: 1, workspace_id: 'ws' },
  ];
});

describe('findSuppressedRecipients', () => {
  const recipients = [
    'teammate@ex.com',
    'legacy-self@ex.com',
    'legacy-other@ex.com',
    'other-workspace@ex.com',
    'mine@ex.com',
    'clear@ex.com',
  ];

  it('matches the workspace, including another member, and legacy rows for this user', async () => {
    const suppressed = await domainValidationService.findSuppressedRecipients(1, recipients, 'ws');

    expect(suppressed.sort()).toEqual(['legacy-self@ex.com', 'mine@ex.com', 'teammate@ex.com']);
  });

  it('falls back to user_id when no workspace is known', async () => {
    const suppressed = await domainValidationService.findSuppressedRecipients(1, recipients, null);

    expect(suppressed.sort()).toEqual(['legacy-self@ex.com', 'mine@ex.com', 'other-workspace@ex.com']);
  });

  it('falls back to user_id when workspace_id has not been migrated', async () => {
    unknownWorkspaceColumn = true;

    const suppressed = await domainValidationService.findSuppressedRecipients(1, recipients, 'ws');

    expect(suppressed.sort()).toEqual(['legacy-self@ex.com', 'mine@ex.com', 'other-workspace@ex.com']);
  });
});
