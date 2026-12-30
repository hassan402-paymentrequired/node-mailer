import { generateKeyPairSync } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { simpleParser } from 'mailparser';
import request from 'supertest';

// email_sends row returned for relayed sends, and every update written to it.
let existingSend: Record<string, unknown> | undefined;
const updates: Record<string, unknown>[] = [];

jest.mock('../config/database', () => {
  const chain = {
    where: () => chain,
    first: async () => existingSend,
    insert: async () => undefined,
    update: async (values: Record<string, unknown>) => {
      updates.push(values);
    },
  };

  return { __esModule: true, default: () => chain };
});

// In-memory email_send_recipients for the one send each test works with.
type FakeRecipient = { address: string; type: string; status: string; smtpCode?: number };
const recipientRows = new Map<string, FakeRecipient>();
const seedRecipients = (rows: Record<string, string>) => {
  for (const [address, status] of Object.entries(rows)) {
    recipientRows.set(address, { address, type: 'to', status });
  }
};

jest.mock('./recipientStore', () => ({
  ...jest.requireActual('./recipientStore'),
  ensureRecipientRows: async (_id: string, recipients: Record<'to' | 'cc' | 'bcc', string[]>) => {
    for (const type of ['to', 'cc', 'bcc'] as const) {
      for (const address of recipients[type]) {
        if (!recipientRows.has(address)) {
          recipientRows.set(address, { address, type, status: 'pending' });
        }
      }
    }
  },
  listRecipientRows: async () => [...recipientRows.values()].map(({ address, type, status }) => ({ address, type, status })),
  applyRecipientOutcomes: async (_id: string, outcomes: { address: string; status: string; smtpCode?: number }[]) => {
    for (const outcome of outcomes) {
      Object.assign(recipientRows.get(outcome.address)!, { status: outcome.status, smtpCode: outcome.smtpCode });
    }
  },
  failPendingRecipients: async () => {
    for (const row of recipientRows.values()) {
      if (row.status === 'pending' || row.status === 'deferred') {
        row.status = 'failed';
      }
    }
  },
}));

const statuses = () => Object.fromEntries([...recipientRows.values()].map((row) => [row.address, row.status]));

// MTA-STS policy per recipient domain; only consulted when MTA_STS_MODE is set.
const mtaStsPolicies = new Map<string, { mode: string; mx: string[]; maxAge: number }>();
const policyFor = jest.fn(async (domain: string) => mtaStsPolicies.get(domain) ?? null);

jest.mock('./mtaStsService', () => ({
  ...jest.requireActual('./mtaStsService'),
  __esModule: true,
  default: { policyFor: (domain: string) => policyFor(domain) },
}));

const findSuppressedRecipients = jest.fn(async () => [] as string[]);

jest.mock('./domainValidationService', () => ({
  __esModule: true,
  default: {
    isFromAddressAllowed: async () => true,
    findSuppressedRecipients: (...args: unknown[]) => findSuppressedRecipients(...(args as [])),
    findVerifiedDomainId: async () => null,
    resolveDkimSigningDomain: async () => 'example.com',
  },
}));

const assertCanSend = jest.fn(async () => undefined);
const hasFeature = jest.fn(async () => false);

jest.mock('./planQuotaService', () => ({
  __esModule: true,
  default: {
    resolveWorkspaceId: async () => 'ws1',
    assertSendRateLimit: async () => undefined,
    assertCanSend: (...args: unknown[]) => assertCanSend(...(args as [])),
    hasFeature: (...args: unknown[]) => hasFeature(...(args as [])),
    emailUsage: async () => null,
  },
}));

jest.mock('./laravelInternalClient', () => ({ recordEmailSendEvent: async () => undefined }));
jest.mock('./outboundStorage', () => ({ smtpLogService: { write: async () => undefined } }));
// Per-domain DNS overrides; anything else gets a single `mx.<domain>` host.
const mxByDomain = new Map<string, { exchange: string; priority: number }[] | Error>();
const addressByDomain = new Map<string, string[]>();
const dnsError = (code: string) => Object.assign(new Error(`queryMx ${code}`), { code });

jest.mock('dns/promises', () => ({
  __esModule: true,
  default: {
    resolveMx: async (domain: string) => {
      const records = mxByDomain.get(domain) ?? [{ exchange: `mx.${domain}`, priority: 10 }];

      if (records instanceof Error) {
        throw records;
      }

      return records;
    },
    resolve4: async (domain: string) => {
      const addresses = addressByDomain.get(domain);

      if (!addresses) {
        throw dnsError('ENODATA');
      }

      return addresses;
    },
    resolve6: async () => {
      throw dnsError('ENODATA');
    },
  },
}));

// Swap the MX transport for an in-memory stream transport and keep what it builds.
const delivered: { envelope: { from?: string; to: string[] }; raw: Buffer; host?: string }[] = [];
// MX host -> SMTP reply code (number) or connection error code (string) it fails with.
const rejectByHost = new Map<string, number | string>();
// Recipient -> RCPT TO reply code, for servers that accept some recipients and not others.
const rejectRcpt = new Map<string, number>();
const contactedHosts: string[] = [];
const transportOptions: Record<string, any>[] = [];

jest.mock('nodemailer', () => {
  const actual = jest.requireActual('nodemailer');

  return {
    __esModule: true,
    default: {
      createTransport: (transportConfig: { host: string; dkim?: object }) => {
        const { host } = transportConfig;
        transportOptions.push(transportConfig);
        const transport = actual.createTransport({
          streamTransport: true,
          buffer: true,
          ...(transportConfig.dkim ? { dkim: transportConfig.dkim } : {}),
        });

        return {
          sendMail: async (options: unknown) => {
            const failure = rejectByHost.get(host);
            contactedHosts.push(host);

            if (typeof failure === 'number') {
              throw Object.assign(new Error(`${failure} rejected by ${host}`), { responseCode: failure });
            }

            if (failure) {
              throw Object.assign(new Error(`${failure} connecting to ${host}`), { code: failure });
            }

            const envelope = (options as { envelope: { to: string[] } }).envelope;
            const rejectedErrors = envelope.to
              .filter((address) => rejectRcpt.has(address))
              .map((address) =>
                Object.assign(new Error('Recipient command failed'), {
                  code: 'EENVELOPE',
                  recipient: address,
                  responseCode: rejectRcpt.get(address),
                  response: `${rejectRcpt.get(address)} mailbox unavailable`,
                }),
              );

            if (rejectedErrors.length === envelope.to.length) {
              throw Object.assign(new Error("Can't send mail - all recipients were rejected"), {
                code: 'EENVELOPE',
                responseCode: rejectedErrors[rejectedErrors.length - 1].responseCode,
                rejectedErrors,
              });
            }

            const accepted = envelope.to.filter((address) => !rejectRcpt.has(address));
            const info = await transport.sendMail({ ...(options as object), envelope: { ...envelope, to: accepted } });
            Object.assign(info, { accepted, rejectedErrors, response: '250 2.0.0 OK queued' });
            delivered.push({ envelope: info.envelope, raw: info.message, host } as (typeof delivered)[number]);

            return info;
          },
          close: () => undefined,
        };
      },
    },
  };
});

import type { ParsedMail } from 'mailparser';
import emailParser from './emailParser';

const line = (mail: ParsedMail, key: string) => mail.headerLines.find((h) => h.key === key)?.line;
import outboundSendService from './outboundSendService';
import { resetCampaignSendCaps } from './campaignSendCap';
import { clearSendingProfileCache } from './sendingProfile';
import { DeliveryDeferredError, DeliveryFailedError } from '../utils/deliveryErrors';

const submission = [
  'From: Sender <sender@example.com>',
  'To: to@example.net',
  'Subject: Invoice',
  'Message-ID: <client@example.com>',
  'Received: from evil by client',
  'X-Campaign-Id: spring-2026',
  'List-Unsubscribe: <mailto:unsub@example.com?subject=unsub>,',
  ' <https://example.com/unsub/abc>',
  'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="mixed"',
  '',
  '--mixed',
  'Content-Type: multipart/related; boundary="related"',
  '',
  '--related',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Hi</p><img src="cid:logo@example.com">',
  '--related',
  'Content-Type: image/png',
  'Content-ID: <logo@example.com>',
  'Content-Disposition: inline; filename="logo.png"',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('fake-png').toString('base64'),
  '--related--',
  '--mixed',
  'Content-Type: application/pdf',
  'Content-Disposition: attachment; filename="invoice.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('%PDF-fake').toString('base64'),
  '--mixed--',
  '',
].join('\r\n');

beforeEach(() => {
  delivered.length = 0;
  updates.length = 0;
  rejectByHost.clear();
  rejectRcpt.clear();
  recipientRows.clear();
  contactedHosts.length = 0;
  transportOptions.length = 0;
  mtaStsPolicies.clear();
  policyFor.mockClear();
  delete process.env.MTA_STS_MODE;
  mxByDomain.clear();
  addressByDomain.clear();
  existingSend = undefined;
  assertCanSend.mockClear();
  hasFeature.mockReset();
  hasFeature.mockResolvedValue(false);
  findSuppressedRecipients.mockReset();
  findSuppressedRecipients.mockResolvedValue([]);
  resetCampaignSendCaps();
  clearSendingProfileCache();
  delete process.env.DKIM_SELECTOR;
  delete process.env.DKIM_PRIVATE_KEY_PATH;
  delete process.env.DKIM_BULK_SELECTOR;
  delete process.env.DKIM_BULK_PRIVATE_KEY_PATH;
  delete process.env.MAILVOIDR_DOMAIN;
  delete process.env.BULK_BOUNCE_ADDRESS_DOMAIN;
  delete process.env.BOUNCE_ADDRESS_DOMAIN;
  delete process.env.MAILVOIDR_BULK_TRACKING_URL;
  delete process.env.MAILVOIDR_TRACKING_URL;
  delete process.env.MAILVOIDR_TRACKING_SIGNING_KEY;
  delete process.env.CAMPAIGN_GLOBAL_SENDS_PER_MINUTE;
  delete process.env.CAMPAIGN_WORKSPACE_SENDS_PER_MINUTE;
});

describe('outboundSendService.sendFromParsedEmail', () => {
  async function sendSubmission(envelopeRecipients: string[]) {
    const parsed = await emailParser.parseEmail(Readable.from(Buffer.from(submission)), {
      keepCidLinks: true,
    });

    await outboundSendService.sendFromParsedEmail(1, parsed, '127.0.0.1', 'acct1', envelopeRecipients);

    expect(delivered).toHaveLength(1);

    return { envelope: delivered[0].envelope, mail: await simpleParser(delivered[0].raw, { keepCidLinks: true }) };
  }

  it('keeps attachments and inline cid images', async () => {
    const { mail } = await sendSubmission(['to@example.net']);

    const pdf = mail.attachments.find((a) => a.filename === 'invoice.pdf');
    const logo = mail.attachments.find((a) => a.cid === 'logo@example.com');

    expect(pdf?.content.toString()).toBe('%PDF-fake');
    expect(logo?.content.toString()).toBe('fake-png');
    expect(mail.html).toContain('cid:logo@example.com');
    expect(mail.html).not.toContain('data:image');
  });

  it.each([
    ['"Mailvoidr" <sender@example.com>', 'Mailvoidr'],
    ['"Acme, Inc" <sender@example.com>', 'Acme, Inc'],
    ['=?UTF-8?B?Wm/DqQ==?= <sender@example.com>', 'Zoé'],
    ['sender@example.com', ''],
  ])('keeps the sender name of %s', async (from, name) => {
    const named = submission.replace(/^From:.*$/m, `From: ${from}`);
    const parsed = await emailParser.parseEmail(Readable.from(Buffer.from(named)));

    await outboundSendService.sendFromParsedEmail(1, parsed, '127.0.0.1', 'acct1', ['to@example.net']);
    const mail = await simpleParser(delivered[0].raw);

    expect(mail.from?.value).toEqual([{ address: 'sender@example.com', name }]);
  });

  it('forwards custom headers but not trace headers', async () => {
    const { mail } = await sendSubmission(['to@example.net']);

    expect(mail.headers.get('x-campaign-id')).toBe('spring-2026');
    expect(line(mail, 'list-unsubscribe-post')).toBe('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
    expect(line(mail, 'list-unsubscribe')).toContain('https://example.com/unsub/abc');
    expect(mail.headers.has('received')).toBe(false);
    expect(mail.headers.get('return-path')).toBeDefined();
  });

  it.each(['References', 'references'])('keeps the %s of a reply, so it stays in its conversation', async (name) => {
    const ids = Array.from({ length: 6 }, (_, i) => `<message-${i}.abcdefghij@mail.example.com>`);
    const reply = submission.replace(/^/, `${name}: ${ids.join('\r\n ')}\r\nIn-Reply-To: ${ids[5]}\r\n`);
    const parsed = await emailParser.parseEmail(Readable.from(Buffer.from(reply)));

    await outboundSendService.sendFromParsedEmail(1, parsed, '127.0.0.1', 'acct1', ['to@example.net']);
    const mail = await simpleParser(delivered[0].raw);

    expect(mail.references).toEqual(ids);
    expect(mail.inReplyTo).toBe(ids[5]);
  });

  it('delivers to envelope-only (Bcc) recipients without exposing them', async () => {
    const { envelope, mail } = await sendSubmission(['to@example.net', 'hidden@example.net']);

    expect(envelope.to).toEqual(expect.arrayContaining(['to@example.net', 'hidden@example.net']));
    // The stream transport keeps the Bcc header by design (keepBcc); the SMTP
    // transport used for MX delivery strips it. Just check it isn't in To/Cc.
    expect(line(mail, 'to')).not.toContain('hidden@example.net');
    expect(line(mail, 'cc') ?? '').not.toContain('hidden@example.net');
  });
});

describe('outboundSendService.send per-recipient delivery', () => {
  const relayed = (overrides: Record<string, unknown> = {}) => {
    existingSend = {
      id: '01SEND',
      user_id: 1,
      workspace_id: 'ws1',
      status: 'queued',
      message_id: '<relay@test>',
      return_path: 'bounce+01SEND@test',
      ...overrides,
    };
  };

  const sendRelayed = () =>
    outboundSendService.send({
      userId: 1,
      emailSendId: '01SEND',
      fromAddress: 'sender@acme.io',
      to: ['a@one.test', 'b@two.test'],
      subject: 'Hi',
      text: 'Hello',
      source: 'api',
    });

  const lastSendUpdate = () => updates[updates.length - 1];

  it('records each recipient as delivered with the server reply', async () => {
    relayed();

    const result = await sendRelayed();

    expect(statuses()).toEqual({ 'a@one.test': 'delivered', 'b@two.test': 'delivered' });
    expect(result.recipients[0]).toMatchObject({ status: 'delivered', smtpCode: 250, response: '250 2.0.0 OK queued' });
    expect(lastSendUpdate()).toMatchObject({ status: 'sent', error_message: null });
  });

  it('defers only the recipient whose server answered 4xx', async () => {
    relayed();
    rejectByHost.set('mx.two.test', 451);

    const error = await sendRelayed().catch((e) => e);

    expect(error).toBeInstanceOf(DeliveryDeferredError);
    expect(error.recipients.map((r: { status: string }) => r.status)).toEqual(['delivered', 'deferred']);
    expect(delivered.map((d) => d.envelope.to)).toEqual([['a@one.test']]);
    expect(statuses()).toEqual({ 'a@one.test': 'delivered', 'b@two.test': 'deferred' });
    expect(lastSendUpdate().status).toBeUndefined();
  });

  it('only delivers to the waiting recipients on retry', async () => {
    relayed({ sent_at: new Date('2026-09-27T10:00:00Z') });
    seedRecipients({ 'a@one.test': 'delivered', 'b@two.test': 'deferred' });

    await sendRelayed();

    expect(delivered.map((d) => d.envelope.to)).toEqual([['b@two.test']]);
    expect(statuses()['b@two.test']).toBe('delivered');
    expect(lastSendUpdate()).toMatchObject({ status: 'sent', sent_at: new Date('2026-09-27T10:00:00Z') });
  });

  it('keeps the full To header on every copy', async () => {
    relayed();

    await sendRelayed();

    const mail = await simpleParser(delivered[0].raw);

    expect(line(mail, 'to')).toContain('b@two.test');
  });

  it('marks the send sent when some recipients fail permanently', async () => {
    relayed();
    rejectByHost.set('mx.two.test', 550);

    const result = await sendRelayed();

    expect(statuses()).toEqual({ 'a@one.test': 'delivered', 'b@two.test': 'failed' });
    expect(result.recipients[1]).toMatchObject({ address: 'b@two.test', status: 'failed', smtpCode: 550 });
    expect(lastSendUpdate().status).toBe('sent');
    expect(lastSendUpdate().error_message).toContain('two.test');
  });

  it('fails the send when every recipient fails permanently', async () => {
    relayed();
    rejectByHost.set('mx.one.test', 550);
    rejectByHost.set('mx.two.test', 554);

    const error = await sendRelayed().catch((e) => e);

    expect(error).toBeInstanceOf(DeliveryFailedError);
    expect(error.recipients).toHaveLength(2);
    expect(lastSendUpdate().status).toBe('failed');
  });

  it('still retries the temporary recipient when another failed permanently', async () => {
    relayed();
    rejectByHost.set('mx.one.test', 451);
    rejectByHost.set('mx.two.test', 550);

    await expect(sendRelayed()).rejects.toBeInstanceOf(DeliveryDeferredError);

    expect(statuses()).toEqual({ 'a@one.test': 'deferred', 'b@two.test': 'failed' });
  });

  it('splits one server accepting some recipients and rejecting others', async () => {
    relayed();
    rejectRcpt.set('b@one.test', 550);
    rejectRcpt.set('c@one.test', 452);

    const error = await outboundSendService
      .send({
        userId: 1,
        emailSendId: '01SEND',
        fromAddress: 'sender@acme.io',
        to: ['a@one.test', 'b@one.test', 'c@one.test'],
        subject: 'Hi',
        source: 'api',
      })
      .catch((e) => e);

    expect(error).toBeInstanceOf(DeliveryDeferredError);
    expect(delivered.map((d) => d.envelope.to)).toEqual([['a@one.test']]);
    expect(statuses()).toEqual({ 'a@one.test': 'delivered', 'b@one.test': 'failed', 'c@one.test': 'deferred' });
  });

  it('does not re-check quota for sends Laravel already counted', async () => {
    relayed();

    await sendRelayed();

    expect(assertCanSend).not.toHaveBeenCalled();
  });

  it('answers SMTP submissions with 451 when nothing could be delivered yet', async () => {
    rejectByHost.set('mx.two.test', 421);

    const error = await outboundSendService
      .send({ userId: 1, fromAddress: 'sender@acme.io', to: ['b@two.test'], subject: 'Hi', source: 'smtp' })
      .catch((e) => e);

    expect(error).toBeInstanceOf(DeliveryDeferredError);
    expect(error.responseCode).toBe(451);
    expect(lastSendUpdate().status).toBe('failed');
    expect(statuses()).toEqual({ 'b@two.test': 'failed' });
  });

  it('accepts a partly delivered SMTP submission and fails the rest', async () => {
    rejectByHost.set('mx.two.test', 421);

    await outboundSendService.send({
      userId: 1,
      fromAddress: 'sender@acme.io',
      to: ['a@one.test', 'b@two.test'],
      subject: 'Hi',
      source: 'smtp',
    });

    expect(statuses()).toEqual({ 'a@one.test': 'delivered', 'b@two.test': 'failed' });
    expect(lastSendUpdate().status).toBe('sent');
  });
});

describe('outboundSendService MX fallback', () => {
  const sendTo = (recipient: string) =>
    outboundSendService.send({
      userId: 1,
      // Not a reserved domain, so failure messages aren't replaced by the "test domain" hint.
      fromAddress: 'sender@acme.io',
      to: [recipient],
      subject: 'Hi',
      text: 'Hello',
      source: 'smtp',
    });

  const twoHosts = () =>
    mxByDomain.set('corp.test', [
      { exchange: 'backup.corp.test', priority: 20 },
      { exchange: 'primary.corp.test.', priority: 10 },
    ]);

  it('tries hosts in preference order', async () => {
    twoHosts();

    await sendTo('a@corp.test');

    expect(contactedHosts).toEqual(['primary.corp.test']);
  });

  it('moves to the backup host after a temporary reply', async () => {
    twoHosts();
    rejectByHost.set('primary.corp.test', 421);

    await sendTo('a@corp.test');

    expect(contactedHosts).toEqual(['primary.corp.test', 'backup.corp.test']);
    expect(delivered[0].host).toBe('backup.corp.test');
  });

  it('moves to the backup host when the primary is unreachable', async () => {
    twoHosts();
    rejectByHost.set('primary.corp.test', 'ECONNECTION');

    await sendTo('a@corp.test');

    expect(delivered[0].host).toBe('backup.corp.test');
  });

  it('stops at a permanent rejection instead of asking the backup', async () => {
    twoHosts();
    rejectByHost.set('primary.corp.test', 550);

    await expect(sendTo('a@corp.test')).rejects.toThrow();

    expect(contactedHosts).toEqual(['primary.corp.test']);
  });

  it('defers when every host fails temporarily', async () => {
    twoHosts();
    rejectByHost.set('primary.corp.test', 421);
    rejectByHost.set('backup.corp.test', 'ETIMEDOUT');

    await expect(sendTo('a@corp.test')).rejects.toBeInstanceOf(DeliveryDeferredError);

    expect(contactedHosts).toEqual(['primary.corp.test', 'backup.corp.test']);
  });

  it('delivers to the domain itself when it has no MX but has an address', async () => {
    mxByDomain.set('bare.test', dnsError('ENODATA'));
    addressByDomain.set('bare.test', ['192.0.2.10']);

    await sendTo('a@bare.test');

    expect(delivered[0].host).toBe('bare.test');
  });

  it('fails permanently when the domain has neither MX nor address', async () => {
    mxByDomain.set('nowhere.test', dnsError('ENODATA'));

    const error = await sendTo('a@nowhere.test').catch((e) => e);

    expect(error).not.toBeInstanceOf(DeliveryDeferredError);
    expect(contactedHosts).toEqual([]);
  });

  it('fails permanently for a null MX domain', async () => {
    mxByDomain.set('nomail.test', [{ exchange: '', priority: 0 }]);

    const error = await sendTo('a@nomail.test').catch((e) => e);

    expect(error).not.toBeInstanceOf(DeliveryDeferredError);
    expect(error.message).toContain('does not accept email');
    expect(contactedHosts).toEqual([]);
  });

  it('defers when the MX lookup itself times out', async () => {
    mxByDomain.set('slowdns.test', dnsError('ETIMEOUT'));

    await expect(sendTo('a@slowdns.test')).rejects.toBeInstanceOf(DeliveryDeferredError);
  });
});

describe('outboundSendService MTA-STS', () => {
  const sendTo = (recipient: string) =>
    outboundSendService.send({
      userId: 1,
      fromAddress: 'sender@acme.io',
      to: [recipient],
      subject: 'Hi',
      text: 'Hello',
      source: 'smtp',
    });

  // primary.corp.test is outside the published policy; backup.corp.test is allowed.
  const corpWithPolicy = (mode = 'enforce') => {
    mxByDomain.set('corp.test', [
      { exchange: 'primary.corp.test', priority: 10 },
      { exchange: 'backup.corp.test', priority: 20 },
    ]);
    mtaStsPolicies.set('corp.test', { mode, mx: ['backup.corp.test'], maxAge: 86400 });
  };

  it('does not look anything up when MTA_STS_MODE is unset', async () => {
    corpWithPolicy();

    await sendTo('a@corp.test');

    expect(policyFor).not.toHaveBeenCalled();
    expect(contactedHosts).toEqual(['primary.corp.test']);
    expect(transportOptions[0]).toMatchObject({ requireTLS: false, tls: { rejectUnauthorized: false } });
  });

  it('only logs in report mode', async () => {
    process.env.MTA_STS_MODE = 'report';
    corpWithPolicy();

    await sendTo('a@corp.test');

    expect(policyFor).toHaveBeenCalledWith('corp.test');
    expect(contactedHosts).toEqual(['primary.corp.test']);
    expect(transportOptions[0]).toMatchObject({ requireTLS: false, tls: { rejectUnauthorized: false } });
  });

  it('skips non-matching hosts and requires verified TLS in enforce mode', async () => {
    process.env.MTA_STS_MODE = 'enforce';
    corpWithPolicy();

    await sendTo('a@corp.test');

    expect(contactedHosts).toEqual(['backup.corp.test']);
    expect(transportOptions[0]).toMatchObject({ requireTLS: true, tls: { rejectUnauthorized: true } });
  });

  it('treats a testing-mode policy as report only, even in enforce mode', async () => {
    process.env.MTA_STS_MODE = 'enforce';
    corpWithPolicy('testing');

    await sendTo('a@corp.test');

    expect(contactedHosts).toEqual(['primary.corp.test']);
    expect(transportOptions[0]).toMatchObject({ requireTLS: false });
  });

  it('delivers normally in enforce mode when the domain has no policy', async () => {
    process.env.MTA_STS_MODE = 'enforce';

    await sendTo('a@nopolicy.test');

    expect(contactedHosts).toEqual(['mx.nopolicy.test']);
    expect(transportOptions[0]).toMatchObject({ requireTLS: false });
  });

  it('defers instead of delivering when no MX host matches an enforced policy', async () => {
    process.env.MTA_STS_MODE = 'enforce';
    corpWithPolicy();
    mtaStsPolicies.set('corp.test', { mode: 'enforce', mx: ['elsewhere.test'], maxAge: 86400 });

    await expect(sendTo('a@corp.test')).rejects.toBeInstanceOf(DeliveryDeferredError);
    expect(contactedHosts).toEqual([]);
  });

  it('defers a certificate failure under an enforced policy', async () => {
    process.env.MTA_STS_MODE = 'enforce';
    corpWithPolicy();
    rejectByHost.set('backup.corp.test', 'ETLS');

    const error = await sendTo('a@corp.test').catch((e) => e);

    expect(error).toBeInstanceOf(DeliveryDeferredError);
    expect(error.message).toContain('MTA-STS');
  });
});

function dkimParam(raw: Buffer, name: string): string {
  const unfolded = raw.toString('utf8').replace(/\r?\n[ \t]+/g, ' ');
  const header = unfolded.match(/^DKIM-Signature:.*$/im)?.[0] ?? '';
  const match = header.match(new RegExp(`(?:^|;)\\s*${name}=([^;]+)`, 'i'));

  return (match?.[1] ?? '').trim().toLowerCase();
}

function writeDkimKey(name: string): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const file = path.join(os.tmpdir(), `mailvoidr-${name}-${process.pid}.pem`);
  fs.writeFileSync(file, pem);

  return file;
}

describe('outboundSendService relay headers, DKIM, and campaign caps', () => {
  const listHeaders = [
    { key: 'List-Unsubscribe', value: '<https://example.com/u/abc>, <mailto:unsub@example.com>' },
    { key: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
    { key: 'List-ID', value: '<news.example.com>' },
    { key: 'Received', value: 'from evil' },
  ];

  it('puts relay list headers on the message and drops trace headers', async () => {
    existingSend = {
      id: '01SEND',
      user_id: 1,
      workspace_id: 'ws1',
      status: 'queued',
      message_id: '<relay@test>',
      return_path: 'bounce+01SEND@app.mailvoidr.com',
    };

    await outboundSendService.send({
      userId: 1,
      emailSendId: '01SEND',
      fromAddress: 'sender@acme.io',
      to: ['a@one.test'],
      subject: 'Newsletter',
      text: 'Hello',
      source: 'api',
      headers: listHeaders,
      workspaceId: 'ws1',
      messageType: 'campaign',
    });

    const mail = await simpleParser(delivered[0].raw);

    expect(line(mail, 'list-unsubscribe')).toContain('https://example.com/u/abc');
    expect(line(mail, 'list-unsubscribe-post')).toBe('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
    expect(line(mail, 'list-id')).toContain('news.example.com');
    expect(mail.headers.has('received')).toBe(false);
    expect(findSuppressedRecipients).toHaveBeenCalledWith(1, ['a@one.test'], 'ws1');
  });

  it('signs List-Unsubscribe, List-Unsubscribe-Post, and List-ID with the bulk selector', async () => {
    process.env.DKIM_SELECTOR = 'mail';
    process.env.DKIM_PRIVATE_KEY_PATH = writeDkimKey('transactional');
    process.env.DKIM_BULK_SELECTOR = 'bulk';
    process.env.DKIM_BULK_PRIVATE_KEY_PATH = writeDkimKey('bulk');
    // The mocked signing domain is the platform's own here.
    process.env.MAILVOIDR_DOMAIN = 'example.com';
    clearSendingProfileCache();
    existingSend = {
      id: '01SEND',
      user_id: 1,
      workspace_id: 'ws1',
      status: 'queued',
      message_id: '<relay@test>',
      return_path: 'bounce+01SEND@bulk.mailvoidr.test',
    };

    await outboundSendService.send({
      userId: 1,
      emailSendId: '01SEND',
      fromAddress: 'sender@acme.io',
      to: ['a@one.test'],
      subject: 'Newsletter',
      text: 'Hello',
      source: 'api',
      headers: listHeaders,
      messageType: 'bulk',
    });

    expect(transportOptions[0].dkim).toMatchObject({ keySelector: 'bulk', domainName: 'example.com' });
    expect(dkimParam(delivered[0].raw, 's')).toBe('bulk');
    const signed = dkimParam(delivered[0].raw, 'h').split(':');
    expect(signed).toEqual(expect.arrayContaining(['list-unsubscribe', 'list-unsubscribe-post', 'list-id']));
  });

  it('signs campaigns from a customer domain with the transactional selector it delegated', async () => {
    process.env.DKIM_SELECTOR = 'mail';
    process.env.DKIM_PRIVATE_KEY_PATH = writeDkimKey('transactional');
    process.env.DKIM_BULK_SELECTOR = 'bulk';
    process.env.DKIM_BULK_PRIVATE_KEY_PATH = writeDkimKey('bulk');
    process.env.MAILVOIDR_DOMAIN = 'mailvoidr.test';
    clearSendingProfileCache();
    existingSend = {
      id: '01SEND',
      user_id: 1,
      workspace_id: 'ws1',
      status: 'queued',
      message_id: '<relay@test>',
      return_path: 'bounce+01SEND@bulk.mailvoidr.test',
    };

    await outboundSendService.send({
      userId: 1,
      emailSendId: '01SEND',
      fromAddress: 'sender@example.com',
      to: ['a@one.test'],
      subject: 'Newsletter',
      text: 'Hello',
      source: 'api',
      headers: listHeaders,
      messageType: 'bulk',
    });

    expect(transportOptions[0].dkim).toMatchObject({ keySelector: 'mail', domainName: 'example.com' });
    expect(dkimParam(delivered[0].raw, 's')).toBe('mail');
  });

  it('keeps the transactional selector and signs mail that has no list headers', async () => {
    process.env.DKIM_SELECTOR = 'mail';
    process.env.DKIM_PRIVATE_KEY_PATH = writeDkimKey('transactional');
    process.env.DKIM_BULK_SELECTOR = 'bulk';
    process.env.DKIM_BULK_PRIVATE_KEY_PATH = writeDkimKey('bulk');
    clearSendingProfileCache();
    existingSend = {
      id: '01SEND',
      user_id: 1,
      workspace_id: 'ws1',
      status: 'queued',
      message_id: '<relay@test>',
      return_path: 'bounce+01SEND@app.mailvoidr.com',
    };

    await outboundSendService.send({
      userId: 1,
      emailSendId: '01SEND',
      fromAddress: 'sender@acme.io',
      to: ['a@one.test'],
      subject: 'Reset',
      text: 'Hello',
      source: 'api',
    });

    expect(transportOptions[0].dkim.keySelector).toBe('mail');
    expect(dkimParam(delivered[0].raw, 's')).toBe('mail');
    const signed = dkimParam(delivered[0].raw, 'h').split(':');
    expect(signed).toEqual(expect.arrayContaining(['from', 'subject', 'to']));
    expect(signed).not.toContain('list-unsubscribe');
    expect(signed).not.toContain('list-unsubscribe-post');
  });

  it('uses the bulk return-path domain when the send has none yet', async () => {
    process.env.BOUNCE_ADDRESS_DOMAIN = 'bounce.mailvoidr.test';
    process.env.BULK_BOUNCE_ADDRESS_DOMAIN = 'bulk.mailvoidr.test';

    await outboundSendService.send({
      userId: 1,
      fromAddress: 'sender@acme.io',
      to: ['a@one.test'],
      subject: 'Hi',
      text: 'Hello',
      source: 'smtp',
      messageType: 'campaign',
    });

    expect(delivered[0].envelope.from).toMatch(/@bulk\.mailvoidr\.test$/i);

    delivered.length = 0;
    recipientRows.clear();

    await outboundSendService.send({
      userId: 1,
      fromAddress: 'sender@acme.io',
      to: ['a@one.test'],
      subject: 'Hi',
      text: 'Hello',
      source: 'smtp',
    });

    expect(delivered[0].envelope.from).toMatch(/@bounce\.mailvoidr\.test$/i);
  });

  it('keeps a return path already stored on the send', async () => {
    process.env.BULK_BOUNCE_ADDRESS_DOMAIN = 'bulk.mailvoidr.test';
    existingSend = {
      id: '01SEND',
      user_id: 1,
      workspace_id: 'ws1',
      status: 'queued',
      message_id: '<relay@test>',
      return_path: 'bounce+01SEND@app.mailvoidr.com',
    };

    await outboundSendService.send({
      userId: 1,
      emailSendId: '01SEND',
      fromAddress: 'sender@acme.io',
      to: ['a@one.test'],
      subject: 'Hi',
      text: 'Hello',
      source: 'api',
      messageType: 'campaign',
    });

    expect(delivered[0].envelope.from).toBe('bounce+01SEND@app.mailvoidr.com');
  });

  it('rewrites SMTP tracking links onto the bulk host for campaign mail', async () => {
    process.env.MAILVOIDR_TRACKING_URL = 'https://track.mailvoidr.test';
    process.env.MAILVOIDR_BULK_TRACKING_URL = 'https://bulk.mailvoidr.test';
    process.env.MAILVOIDR_TRACKING_SIGNING_KEY = 'test-key';
    hasFeature.mockResolvedValue(true);

    await outboundSendService.send({
      userId: 1,
      fromAddress: 'sender@acme.io',
      to: ['a@one.test'],
      subject: 'Hi',
      html: '<html><body><a href="https://example.com/a">x</a></body></html>',
      source: 'smtp',
      messageType: 'campaign',
    });

    const campaign = await simpleParser(delivered[0].raw);
    expect(campaign.html).toContain('https://bulk.mailvoidr.test/t/');
    expect(campaign.html).not.toContain('https://track.mailvoidr.test/');

    delivered.length = 0;
    recipientRows.clear();

    await outboundSendService.send({
      userId: 1,
      fromAddress: 'sender@acme.io',
      to: ['a@one.test'],
      subject: 'Hi',
      html: '<html><body><a href="https://example.com/a">x</a></body></html>',
      source: 'smtp',
    });

    const transactional = await simpleParser(delivered[0].raw);
    expect(transactional.html).toContain('https://track.mailvoidr.test/t/');
    expect(transactional.html).not.toContain('https://bulk.mailvoidr.test/');
  });

  it('defers campaign mail over the workspace cap and still sends transactional mail', async () => {
    process.env.CAMPAIGN_WORKSPACE_SENDS_PER_MINUTE = '1';
    process.env.CAMPAIGN_GLOBAL_SENDS_PER_MINUTE = '100';
    resetCampaignSendCaps();

    const sendOne = (id: string, messageType?: 'campaign' | 'transactional') => {
      existingSend = {
        id,
        user_id: 1,
        workspace_id: 'ws-cap',
        status: 'queued',
        message_id: `<${id}@test>`,
        return_path: `bounce+${id}@test`,
      };
      recipientRows.clear();

      return outboundSendService.send({
        userId: 1,
        emailSendId: id,
        fromAddress: 'sender@acme.io',
        to: ['a@one.test'],
        subject: 'Hi',
        text: 'Hello',
        source: 'api',
        messageType,
        workspaceId: 'ws-cap',
      });
    };

    await sendOne('01CAMP1', 'campaign');
    const deferred = await sendOne('01CAMP2', 'campaign').catch((error) => error);
    expect(deferred).toBeInstanceOf(DeliveryDeferredError);
    expect(deferred.message).toContain('workspace');
    await expect(sendOne('01TRANS', 'transactional')).resolves.toMatchObject({ emailSendId: '01TRANS' });
  });
});

it('delivers the files of an API email all the way from the relay request', async () => {
  process.env.INTERNAL_RELAY_SECRET ||= 'test-relay-secret';
  const { createInternalRelayApp } = await import('../internalRelayServer');
  existingSend = {
    id: '01FILES',
    user_id: 1,
    workspace_id: 'ws1',
    status: 'queued',
    message_id: '<files@test>',
    return_path: 'bounce+01FILES@test',
  };

  const response = await request(createInternalRelayApp())
    .post('/relay')
    .set('Authorization', `Bearer ${process.env.INTERNAL_RELAY_SECRET}`)
    .send({
      user_id: 1,
      email_send_id: '01FILES',
      from: 'sender@acme.io',
      to: ['a@one.test'],
      subject: 'Invoice',
      html: '<img src="cid:green">',
      attachments: [
        { filename: 'invoice.pdf', content_type: null, content_id: null, content: Buffer.from('%PDF-fake').toString('base64') },
        { filename: 'green.png', content_type: null, content_id: 'green', content: Buffer.from('fake-png').toString('base64') },
      ],
    });

  expect(response.status).toBe(200);
  const mail = await simpleParser(delivered[0].raw, { keepCidLinks: true });
  expect(mail.html).toContain('cid:green');
  expect(mail.attachments.map((file) => [file.filename, file.contentType, file.cid, file.content.toString()])).toEqual(
    expect.arrayContaining([
      ['invoice.pdf', 'application/pdf', undefined, '%PDF-fake'],
      ['green.png', 'image/png', 'green', 'fake-png'],
    ]),
  );
});
