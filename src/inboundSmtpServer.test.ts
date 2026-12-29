import type { Server } from 'socket.io';
import { SMTPServer } from 'smtp-server';
import nodemailer from 'nodemailer';

const delivered: string[] = [];
jest.mock('./services/emailStorage', () => ({ __esModule: true, default: { authenticateInbox: async () => 'inbox-1' } }));
jest.mock('./services/supportReplyDelivery', () => ({ deliverSupportReply: jest.fn() }));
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

it('routes every email on one connection by its own recipient', async () => {
  const server = new SMTPServer({ ...createInboundSmtpServerOptions({} as Server), allowInsecureAuth: true });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.server.address() as { port: number };
  const client = nodemailer.createTransport({
    pool: true, maxConnections: 1, host: '127.0.0.1', port, ignoreTLS: true, auth: { user: 'u', pass: 'p' },
  });

  for (const to of ['bounce+1@x.test', 'virtual@x.test', 'anyone@x.test']) {
    await client.sendMail({ from: 'a@x.test', to, subject: 'Hi', text: 'Hi' });
  }

  client.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  expect(delivered).toEqual(['bounce:send-1', 'virtual:ve1', 'inbox:inbox-1']);
});
