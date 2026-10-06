import type { ParsedEmail } from '../types/email';

let emailSend: Record<string, unknown> | undefined;
const sendUpdates: Record<string, unknown>[] = [];
const suppressionInserts: Record<string, unknown>[] = [];
let suppressionExisting: Record<string, unknown> | undefined;
const rows = new Map<string, string>();
const events: { event: string; payload?: Record<string, unknown> }[] = [];

jest.mock('../config/database', () => {
  const emailChain = {
    where: () => emailChain,
    first: async () => emailSend,
    update: async (values: Record<string, unknown>) => {
      sendUpdates.push(values);
    },
  };
  const suppressionChain = {
    where: () => suppressionChain,
    whereNull: () => suppressionChain,
    orWhere: () => suppressionChain,
    first: async () => suppressionExisting,
    insert: async (values: Record<string, unknown>) => {
      suppressionInserts.push(values);
    },
  };

  return {
    __esModule: true,
    default: (table: string) => (table === 'suppressions' ? suppressionChain : emailChain),
  };
});

jest.mock('./recipientStore', () => ({
  listRecipientRows: async () => [...rows].map(([address, status]) => ({ address, type: 'to', status })),
  markRecipientBounced: async (_id: string, address: string) => {
    if (!rows.has(address) || rows.get(address) === 'bounced') {
      return false;
    }

    rows.set(address, 'bounced');

    return true;
  },
}));

jest.mock('./laravelInternalClient', () => ({
  recordEmailSendEvent: async (_id: string, event: string, payload?: Record<string, unknown>) => {
    events.push({ event, payload });
  },
}));

let bounceRecipient: string | null = null;
let hardBounce = false;

jest.mock('./bounceParser', () => ({
  parseBounceFromEmail: () => ({
    recipient: bounceRecipient,
    statusCode: '5.1.1',
    diagnostic: 'user unknown',
    isHardBounce: hardBounce,
  }),
}));

import bounceHandler from './bounceHandler';

const parsed = {} as ParsedEmail;

beforeEach(() => {
  emailSend = { id: '01SEND', user_id: 1, status: 'sent', to_addresses: '["a@one.test","b@two.test"]' };
  sendUpdates.length = 0;
  rows.clear();
  events.length = 0;
  suppressionInserts.length = 0;
  suppressionExisting = undefined;
  bounceRecipient = null;
  hardBounce = false;
});

describe('bounceHandler', () => {
  it('bounces only the named recipient and keeps the send sent while others have it', async () => {
    rows.set('a@one.test', 'delivered').set('b@two.test', 'delivered');
    bounceRecipient = 'B@two.test';

    await bounceHandler.process('01SEND', parsed);

    expect(rows.get('b@two.test')).toBe('bounced');
    expect(sendUpdates[0].status).toBeUndefined();
    expect(sendUpdates[0].bounced_at).toBeInstanceOf(Date);
    expect(events[0]).toMatchObject({ event: 'bounced', payload: { recipient: 'b@two.test' } });
  });

  it('marks the send bounced once every reached recipient bounced', async () => {
    rows.set('a@one.test', 'bounced').set('b@two.test', 'delivered').set('c@three.test', 'failed');
    bounceRecipient = 'b@two.test';

    await bounceHandler.process('01SEND', parsed);

    expect(sendUpdates[0].status).toBe('bounced');
  });

  it('ignores a repeated bounce for the same recipient', async () => {
    rows.set('a@one.test', 'bounced').set('b@two.test', 'delivered');
    bounceRecipient = 'a@one.test';

    await bounceHandler.process('01SEND', parsed);

    expect(sendUpdates).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it('falls back to the whole send for sends without recipient rows', async () => {
    emailSend = { ...emailSend, to_addresses: '["a@one.test"]' };

    await bounceHandler.process('01SEND', parsed);

    expect(sendUpdates[0].status).toBe('bounced');
    expect(events[0].payload).toMatchObject({ recipient: 'a@one.test' });
  });

  it('stores a hard-bounce suppression on the send workspace', async () => {
    emailSend = { ...emailSend, workspace_id: 'ws-9', to_addresses: '["a@one.test"]' };
    rows.set('a@one.test', 'delivered');
    bounceRecipient = 'a@one.test';
    hardBounce = true;

    await bounceHandler.process('01SEND', parsed);

    expect(suppressionInserts[0]).toMatchObject({
      user_id: 1,
      workspace_id: 'ws-9',
      email_address: 'a@one.test',
      reason: 'hard_bounce',
      source_send_id: '01SEND',
    });
  });
});
