import type { Server } from 'socket.io';
import { SMTPServer } from 'smtp-server';
import nodemailer from 'nodemailer';

const delivered: string[] = [];
jest.mock('./services/emailStorage', () => ({ __esModule: true, default: { authenticateInbox: async () => 'inbox-1' } }));
jest.mock('./services/supportReplyDelivery', () => ({ deliverSupportReply: jest.fn() }));
jest.mock('./services/supportInboxDelivery', () => ({ deliverToSupportInbox: async () => { delivered.push('support'); } }));
jest.mock('./services/inboundEmailDelivery', () => ({
  deliverBounceEmail: async (id: string) => { delivered.push(`bounce:${id}`); },
  deliverVirtualEmail: async (session: { virtualEmailId: string }) => { delivered.push(`virtual:${session.virtualEmailId}`); },
  deliverInboxEmail: async (session: { inboxId: string }) => { delivered.push(`inbox:${session.inboxId}`); },
  resolveVirtualRecipient: async (address: string, session: { virtualEmailId?: string; isVirtualEmail?: boolean }) => {
    if (!address.startsWith('virtual')) return false;
    session.virtualEmailId = 've1';
    session.isVirtualEmail = true;
    return true;
  },
}));
jest.mock('./utils/bounceAddress', () => ({
  parseBounceRecipient: (address: string) => (address.startsWith('bounce+') ? { emailSendId: 'send-1' } : null),
}));

import { createInboundSmtpServerOptions } from './inboundSmtpServer';

async function send(recipients: string[], auth?: { user: string; pass: string }): Promise<void> {
  const server = new SMTPServer({ ...createInboundSmtpServerOptions({} as Server), allowInsecureAuth: true });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.server.address() as { port: number };
  const client = nodemailer.createTransport({ pool: true, maxConnections: 1, host: '127.0.0.1', port, ignoreTLS: true, auth });

  try {
    for (const to of recipients) await client.sendMail({ from: 'a@x.test', to, subject: 'Hi', text: 'Hi' });
  } finally {
    client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const sandbox = { user: 'u', pass: 'p' };

beforeEach(() => {
  delivered.length = 0;
  process.env.SUPPORT_INBOX = 'support@x.test';
});

it('routes every email on one connection by its own recipient', async () => {
  await send(['bounce+1@x.test', 'virtual@x.test', 'anyone@x.test'], sandbox);
  expect(delivered).toEqual(['bounce:send-1', 'virtual:ve1', 'inbox:inbox-1']);
});

it('takes mail for our own address, one recipient at a time', async () => {
  await send(['support@x.test', 'virtual@x.test', 'support@x.test, virtual@x.test']);
  expect(delivered.slice(0, 2)).toEqual(['support', 'virtual:ve1']);
  // The second recipient was told to come back on its own.
  expect(delivered).toHaveLength(3);
});

it('keeps a sandbox test in the sandbox, even one written to our own address', async () => {
  await send(['support@x.test'], sandbox);
  expect(delivered).toEqual(['inbox:inbox-1']);
});

it('refuses our own address while it is switched off', async () => {
  delete process.env.SUPPORT_INBOX;
  await expect(send(['support@x.test'])).rejects.toThrow();
  expect(delivered).toEqual([]);
});
