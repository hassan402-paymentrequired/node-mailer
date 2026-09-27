import { Readable } from 'stream';
import { simpleParser } from 'mailparser';

jest.mock('../config/database', () => {
  const chain = {
    where: () => chain,
    first: async () => undefined,
    insert: async () => undefined,
    update: async () => undefined,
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

jest.mock('./planQuotaService', () => ({
  __esModule: true,
  default: {
    resolveWorkspaceId: async () => 'ws1',
    assertSendRateLimit: async () => undefined,
    assertCanSend: async () => undefined,
    hasFeature: async () => false,
    emailUsage: async () => null,
  },
}));

jest.mock('./laravelInternalClient', () => ({ recordEmailSendEvent: async () => undefined }));
jest.mock('./outboundStorage', () => ({ smtpLogService: { write: async () => undefined } }));
jest.mock('dns/promises', () => ({
  __esModule: true,
  default: { resolveMx: async () => [{ exchange: 'mx.example.net', priority: 10 }] },
}));

// Swap the MX transport for an in-memory stream transport and keep what it builds.
const delivered: { envelope: { to: string[] }; raw: Buffer }[] = [];

jest.mock('nodemailer', () => {
  const actual = jest.requireActual('nodemailer');

  return {
    __esModule: true,
    default: {
      createTransport: () => {
        const transport = actual.createTransport({ streamTransport: true, buffer: true });

        return {
          sendMail: async (options: unknown) => {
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

describe('outboundSendService.sendFromParsedEmail', () => {
  beforeEach(() => {
    delivered.length = 0;
  });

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
