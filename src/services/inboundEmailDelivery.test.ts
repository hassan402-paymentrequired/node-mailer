import knex from 'knex';
import type { SMTPServerSession } from 'smtp-server';

// Builds real MySQL queries and answers them here, so the test sees the exact conditions sent.
const queries: { sql: string; bindings: unknown[] }[] = [];
let found: Record<string, unknown> | undefined;

jest.mock('../config/database', () => {
  const builder = knex({ client: 'mysql2' });
  builder.client.acquireConnection = async () => ({});
  builder.client.releaseConnection = async () => undefined;
  builder.client._query = async (_connection: unknown, query: { sql: string; bindings: unknown[]; response?: unknown }) => {
    queries.push(query);
    query.response = [found ? [found] : [], []];
    return query;
  };
  return { __esModule: true, default: builder };
});
for (const name of ['./bounceHandler', './emailStorage', './emailAnalysisService', './emailNotificationService', './planQuotaService']) {
  jest.mock(name, () => ({ __esModule: true, default: {} }));
}

import { resolveVirtualRecipient } from './inboundEmailDelivery';

const session = () => ({}) as SMTPServerSession;

beforeEach(() => {
  queries.length = 0;
  found = undefined;
});

it('only looks for addresses that are active, not deleted and not expired', async () => {
  await expect(resolveVirtualRecipient('gone@mailvoidr.com', session())).resolves.toBe(false);

  expect(queries[0].sql).toContain('`deleted_at` is null');
  expect(queries[0].sql).toContain('(`expires_at` is null or `expires_at` > ?)');
  expect(queries[0].bindings).toEqual(expect.arrayContaining(['gone@mailvoidr.com', true, expect.any(Date)]));
});

it('routes mail to an address that is still open', async () => {
  found = { id: 've1', is_anonymous: false };
  const open = session();

  await expect(resolveVirtualRecipient('open@mailvoidr.com', open)).resolves.toBe(true);
  expect(open.virtualEmailId).toBe('ve1');
});
