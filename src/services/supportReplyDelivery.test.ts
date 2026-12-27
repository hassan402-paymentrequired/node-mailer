import { generateKeyPairSync } from 'crypto';
import { Readable } from 'stream';
import type { SMTPServerSession } from 'smtp-server';
import nodemailer from 'nodemailer';
import type { ParsedEmail } from '../types/email';
import { isSupportReplyAddress } from '../utils/supportReplyAddress';

const postSupportReply = jest.fn();
jest.mock('./laravelInternalClient', () => ({ postSupportReply: (...args: unknown[]) => postSupportReply(...args) }));

import emailParser from './emailParser';
import * as senderCheck from './senderCheck';
import { deliverSupportReply, isAutomatic, pickImages } from './supportReplyDelivery';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

const missing = () => Promise.reject(Object.assign(new Error('none'), { code: 'ENOTFOUND' }));
const dns = (records: Record<string, string>) => (name: string, type: string) => (type === 'TXT' && records[name] ? Promise.resolve([[records[name]]]) : missing());

async function write(from: string, sign?: string): Promise<Buffer> {
  const sent = await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' } as object).sendMail({
    from, to: 'x@reply.test', subject: 'Re: Help', text: 'Works now',
    ...(sign ? { dkim: { domainName: sign, keySelector: 's1', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } } : {}),
  });
  return (sent as unknown as { message: Buffer }).message;
}

const envelope = { ip: '203.0.113.9', helo: 'mail.corp.test', sender: 'ada@corp.test', recipient: 'x@reply.test' };

describe('checkSender', () => {
  const signedBy = { 's1._domainkey.corp.test': `v=DKIM1; k=rsa; p=${key}`, 's1._domainkey.evil.test': `v=DKIM1; k=rsa; p=${key}` };

  it('trusts a signature from the same domain, and spots a changed email', async () => {
    const raw = await write('Ada <Ada@corp.test>', 'corp.test');
    const records = dns({ ...signedBy, '_dmarc.corp.test': 'v=DMARC1; p=reject' });

    await expect(senderCheck.checkSender(raw, envelope, records)).resolves.toEqual({ result: 'genuine', from: 'ada@corp.test' });
    const changed = Buffer.from(raw.toString().replace('Works now', 'Works not'));
    await expect(senderCheck.checkSender(changed, envelope, records)).resolves.toEqual({ result: 'unproven' });
  });

  it('does not trust a signature that covers only part of the text', async () => {
    const { dkimSign } = jest.requireActual('mailauth/lib/dkim/sign');
    const plain = await write('ada@corp.test');
    const { signatures } = await dkimSign(plain, {
      canonicalization: 'relaxed/relaxed',
      signatureData: [{ signingDomain: 'corp.test', selector: 's1', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), maxBodyLength: 5 }],
    });
    const records = dns({ ...signedBy, '_dmarc.corp.test': 'v=DMARC1; p=reject' });
    expect(signatures).toContain('l=5');
    const raw = Buffer.concat([Buffer.from(signatures), plain]);
    await expect(senderCheck.checkSender(raw, envelope, records)).resolves.toEqual({ result: 'unproven' });
  });

  it('does not trust an old email resent to a ticket', async () => {
    const records = dns({ ...signedBy, '_dmarc.corp.test': 'v=DMARC1; p=reject' });
    const old = await write('ada@corp.test', 'corp.test');
    const ticket = { ...envelope, recipient: 'ticket-x@reply.test' };

    for (const line of ['To: ticket-x@reply.test', 'Cc: ticket-x@reply.test']) {
      const resent = Buffer.concat([Buffer.from(`${line}\r\n`), old]);
      await expect(senderCheck.checkSender(resent, ticket, records)).resolves.toEqual({ result: 'unproven' });
    }
  });

  it('trusts an allowed server when the domain has no DMARC', async () => {
    const raw = await write('ada@corp.test');
    await expect(senderCheck.checkSender(raw, envelope, dns({ 'corp.test': 'v=spf1 ip4:203.0.113.9 -all' }))).resolves.toMatchObject({ result: 'genuine' });
    await expect(senderCheck.checkSender(raw, envelope, dns({ 'corp.test': 'v=spf1 ip4:198.51.100.1 -all' }))).resolves.toEqual({ result: 'unproven' });
    await expect(senderCheck.checkSender(raw, envelope, dns({}))).resolves.toEqual({ result: 'unproven' });
  });

  it('does not accept proof for someone else’s domain', async () => {
    const raw = await write('ada@corp.test', 'evil.test');
    const records = dns({ ...signedBy, 'evil.test': 'v=spf1 ip4:203.0.113.9 -all' });
    await expect(senderCheck.checkSender(raw, { ...envelope, sender: 'x@evil.test' }, records)).resolves.toEqual({ result: 'unproven' });

    const twoSenders = Buffer.concat([Buffer.from('From: x@evil.test\r\n'), raw]);
    await expect(senderCheck.checkSender(twoSenders, { ...envelope, sender: 'x@evil.test' }, records)).resolves.toEqual({ result: 'unproven' });
  });
});

describe('deliverSupportReply', () => {
  const email = (extra: Partial<ParsedEmail> = {}) => ({ messageId: '<1@x>', to: 'Support <Ticket-x@reply.test>', rawEmail: '', textBody: 'Hi', attachments: [], rawHeaders: [], ...extra }) as unknown as ParsedEmail;
  const session = (from = 'ada@corp.test') => ({ supportReplyAddress: 'ticket-x@reply.test', remoteAddress: '203.0.113.9', envelope: { mailFrom: from ? { address: from } : false } }) as unknown as SMTPServerSession;
  const check = jest.spyOn(senderCheck, 'checkSender');

  beforeEach(() => {
    postSupportReply.mockReset().mockResolvedValue({ status: 'added' });
    check.mockReset().mockResolvedValue({ result: 'genuine', from: 'ada@corp.test' });
  });

  it('hands over a real answer', async () => {
    await deliverSupportReply(session(), email());
    expect(postSupportReply).toHaveBeenCalledWith(expect.objectContaining({ from: 'ada@corp.test', text: 'Hi', address: 'ticket-x@reply.test' }));
  });

  it('gives a reply without a Message-ID the same id each time', async () => {
    const parse = (text: string) => emailParser.parseEmail(Readable.from([Buffer.from(`From: ada@corp.test\r\nTo: ticket-x@reply.test\r\nDate: Mon, 28 Dec 2026 10:00:00 +0000\r\n\r\n${text}`)]));
    for (const text of ['Hi', 'Hi', 'Bye']) await deliverSupportReply(session(), await parse(text));

    const [first, again, other] = postSupportReply.mock.calls.map(([reply]) => reply.messageId);
    expect(again).toBe(first);
    expect(other).not.toBe(first);

    await deliverSupportReply(session(), email());
    expect(postSupportReply).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: '<1@x>' }));
  });

  it('refuses an email that was written to someone else', async () => {
    await expect(deliverSupportReply(session(), email({ to: 'eve@evil.test' }))).rejects.toMatchObject({ responseCode: 550 });
    expect(check).not.toHaveBeenCalled();
  });

  it('ignores automatic emails without an error', async () => {
    await deliverSupportReply(session(), email({ rawHeaders: [{ key: 'Auto-Submitted', value: 'auto-replied' }] }));
    await deliverSupportReply(session(''), email());
    expect(postSupportReply).not.toHaveBeenCalled();
    expect(isAutomatic(email({ rawHeaders: [{ key: 'Auto-Submitted', value: 'no' }] }), 'a@b.c')).toBe(false);
  });

  it('refuses for good, or asks to try again', async () => {
    check.mockResolvedValueOnce({ result: 'unproven' });
    await expect(deliverSupportReply(session(), email())).rejects.toMatchObject({ responseCode: 550 });
    check.mockResolvedValueOnce({ result: 'unknown' });
    await expect(deliverSupportReply(session(), email())).rejects.toMatchObject({ responseCode: 451 });
    postSupportReply.mockResolvedValueOnce({ status: 'refused', message: 'Why' });
    await expect(deliverSupportReply(session(), email())).rejects.toMatchObject({ responseCode: 550, message: 'Why' });
    postSupportReply.mockResolvedValueOnce({ status: 'unavailable' });
    await expect(deliverSupportReply(session(), email())).rejects.toMatchObject({ responseCode: 451 });
  });
});

it('keeps screenshots and leaves out logos and other files', () => {
  const file = (filename: string, contentType: string, size: number, cid?: string) => ({ filename, contentType, size, cid, content: Buffer.alloc(0) });
  const { images, skipped } = pickImages([file('logo.png', 'image/png', 900, 'c1'), file('crop.png', 'image/png', 9_000, 'c2'), file('a.pdf', 'application/pdf', 10), file('big.png', 'image/png', 6 * 1024 * 1024)]);
  expect(images.map(({ filename }) => filename)).toEqual(['crop.png']);
  expect(skipped).toEqual(['a.pdf', 'big.png']);
});

it('names a file whose name shows nothing', () => {
  const file = (filename: string) => ({ filename, contentType: 'application/pdf', size: 10, content: Buffer.alloc(0) });
  expect(pickImages([file(' '), file('\u200b'), file(' a.pdf '), file('счёт.pdf')]).skipped).toEqual(['unnamed', 'unnamed', 'a.pdf', 'счёт.pdf']);
});

it('knows a reply address only on the configured domain', () => {
  const address = `ticket-${'0'.repeat(26)}-u12-${'a'.repeat(16)}@reply.test`;
  delete process.env.SUPPORT_REPLY_DOMAIN;
  expect(isSupportReplyAddress(address)).toBe(false);
  process.env.SUPPORT_REPLY_DOMAIN = 'reply.test';
  expect(isSupportReplyAddress(address.toUpperCase())).toBe(true);
  expect(isSupportReplyAddress('hello@reply.test')).toBe(false);
  expect(isSupportReplyAddress(address.replace('reply.test', 'evil.test'))).toBe(false);
});
