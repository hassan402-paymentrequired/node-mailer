const rows: Record<string, unknown> = {};
const queried: string[] = [];

jest.mock('../config/database', () => ({
  __esModule: true,
  default: (table: string) => {
    const api: any = {
      join: () => api,
      where: () => api,
      first: async () => {
        queried.push(table);
        if (rows[table] instanceof Error) throw rows[table];
        return rows[table];
      },
    };
    return api;
  },
}));

import { sendingAccountStorage } from './outboundStorage';

beforeEach(() => {
  queried.length = 0;
  rows.sending_accounts = { id: 'acc', user_id: 1, username: 'live_old' };
});

it('returns the workspace of the login', async () => {
  rows.smtp_credentials = { id: 'acc', user_id: 1, username: 'u', workspace_id: 'shop' };

  expect(await sendingAccountStorage.authenticate('u', 'p')).toMatchObject({ userId: 1, workspaceId: 'shop' });
});

it('does not fall back to the old login once the table exists', async () => {
  rows.smtp_credentials = undefined;

  expect(await sendingAccountStorage.authenticate('live_old', 'p')).toBeNull();
  expect(queried).toEqual(['smtp_credentials']);
});

it('uses the old login until the migration has run', async () => {
  rows.smtp_credentials = Object.assign(new Error("Table 'app.smtp_credentials' doesn't exist"), {
    code: 'ER_NO_SUCH_TABLE',
  });

  expect(await sendingAccountStorage.authenticate('live_old', 'p')).toEqual({
    id: 'acc',
    userId: 1,
    username: 'live_old',
  });
});
