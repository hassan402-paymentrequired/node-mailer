import { Readable } from 'stream';
import { simpleParser } from 'mailparser';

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

jest.mock('./domainValidationService', () => ({
  __esModule: true,
  default: {
    isFromAddressAllowed: async () => true,
    findSuppressedRecipients: async () => [],
    findVerifiedDomainId: async () => null,
    resolveDkimSigningDomain: async () => 'example.com',
  },
}));

const assertCanSend = jest.fn(async () => undefined);

jest.mock('./planQuotaService', () => ({
  __esModule: true,
  default: {
    resolveWorkspaceId: async () => 'ws1',
    assertSendRateLimit: async () => undefined,
    assertCanSend: (...args: unknown[]) => assertCanSend(...(args as [])),
    hasFeature: async () => false,
    emailUsage: async () => null,
  },
}));

jest.mock('./laravelInternalClient', () => ({ recordEmailSendEvent: async () => undefined }));
jest.mock('./outboundStorage', () => ({ smtpLogService: { write: async () => undefined } }));
jest.mock('dns/promises', () => ({
  __esModule: true,
  default: { resolveMx: async (domain: string) => [{ exchange: `mx.${domain}`, priority: 10 }] },
}));

// Swap the MX transport for an in-memory stream transport and keep what it builds.
const delivered: { envelope: { to: string[] }; raw: Buffer }[] = [];
// MX host -> SMTP reply code the fake server rejects with.
const rejectByHost = new Map<string, number>();

jest.mock('nodemailer', () => {
  const actual = jest.requireActual('nodemailer');

  return {
    __esModule: true,
    default: {
      createTransport: ({ host }: { host: string }) => {
        const transport = actual.createTransport({ streamTransport: true, buffer: true });

        return {
          sendMail: async (options: unknown) => {
            const code = rejectByHost.get(host);

            if (code) {
              throw Object.assign(new Error(`${code} rejected by ${host}`), { responseCode: code });
            }

            const info = await transport.sendMail(options);
            delivered.push({ envelope: info.envelope, raw: info.message });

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
import { DeliveryDeferredError } from '../utils/deliveryErrors';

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
  existingSend = undefined;
  assertCanSend.mockClear();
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

  it('forwards custom headers but not trace headers', async () => {
    const { mail } = await sendSubmission(['to@example.net']);

    expect(mail.headers.get('x-campaign-id')).toBe('spring-2026');
    expect(line(mail, 'list-unsubscribe-post')).toBe('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
    expect(line(mail, 'list-unsubscribe')).toContain('https://example.com/unsub/abc');
    expect(mail.headers.has('received')).toBe(false);
    expect(mail.headers.get('return-path')).toBeDefined();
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

describe('outboundSendService.send retries', () => {
  const relayed = (overrides: Record<string, unknown> = {}) => {
    existingSend = {
      id: '01SEND',
      user_id: 1,
      workspace_id: 'ws1',
      status: 'queued',
      message_id: '<relay@test>',
      return_path: 'bounce+01SEND@test',
      delivered_recipients: null,
      ...overrides,
    };
  };

  const sendRelayed = () =>
    outboundSendService.send({
      userId: 1,
      emailSendId: '01SEND',
      fromAddress: 'sender@example.com',
      to: ['a@one.test', 'b@two.test'],
      subject: 'Hi',
      text: 'Hello',
      source: 'api',
    });

  it('defers when a domain answers 4xx and remembers who already got it', async () => {
    relayed();
    rejectByHost.set('mx.two.test', 451);

    await expect(sendRelayed()).rejects.toBeInstanceOf(DeliveryDeferredError);

    expect(delivered.map((d) => d.envelope.to)).toEqual([['a@one.test']]);
    expect(updates).toHaveLength(1);
    expect(updates[0].status).toBeUndefined();
    expect(JSON.parse(updates[0].delivered_recipients as string)).toEqual(['a@one.test']);
  });

  it('only delivers to the remaining recipients on retry', async () => {
    relayed({ delivered_recipients: JSON.stringify(['a@one.test']) });

    await sendRelayed();

    expect(delivered.map((d) => d.envelope.to)).toEqual([['b@two.test']]);
    expect(updates[0].status).toBe('sent');
    expect(JSON.parse(updates[0].delivered_recipients as string)).toEqual(['a@one.test', 'b@two.test']);
  });

  it('keeps the full To header on every copy', async () => {
    relayed();

    await sendRelayed();

    const mail = await simpleParser(delivered[0].raw);

    expect(line(mail, 'to')).toContain('b@two.test');
  });

  it('fails permanently on a 5xx reply', async () => {
    relayed();
    rejectByHost.set('mx.two.test', 550);

    const error = await sendRelayed().catch((e) => e);

    expect(error).not.toBeInstanceOf(DeliveryDeferredError);
    expect(updates[0].status).toBe('failed');
  });

  it('fails permanently when temporary and permanent failures are mixed', async () => {
    relayed();
    rejectByHost.set('mx.one.test', 451);
    rejectByHost.set('mx.two.test', 550);

    const error = await sendRelayed().catch((e) => e);

    expect(error).not.toBeInstanceOf(DeliveryDeferredError);
    expect(updates[0].status).toBe('failed');
  });

  it('does not re-check quota for sends Laravel already counted', async () => {
    relayed();

    await sendRelayed();

    expect(assertCanSend).not.toHaveBeenCalled();
  });

  it('answers SMTP submissions with 451 when nothing could be delivered yet', async () => {
    rejectByHost.set('mx.two.test', 421);

    const error = await outboundSendService
      .send({ userId: 1, fromAddress: 'sender@example.com', to: ['b@two.test'], subject: 'Hi', source: 'smtp' })
      .catch((e) => e);

    expect(error).toBeInstanceOf(DeliveryDeferredError);
    expect(error.responseCode).toBe(451);
    expect(updates[0].status).toBe('failed');
  });
});
