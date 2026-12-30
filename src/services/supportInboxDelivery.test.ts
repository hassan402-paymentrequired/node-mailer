import { Readable } from 'stream';
import type { SMTPServerSession } from 'smtp-server';
import { isSupportInbox } from '../utils/supportInbox';

const postInternalForm = jest.fn();
jest.mock('./laravelInternalClient', () => ({
  ...jest.requireActual('./laravelInternalClient'),
  postInternalForm: (...args: unknown[]) => postInternalForm(...args),
}));

import emailParser from './emailParser';
import * as senderCheck from './senderCheck';
import { deliverToSupportInbox, pickFiles } from './supportInboxDelivery';

const check = jest.spyOn(senderCheck, 'checkSender');
const session = { supportInbox: 'support@x.test', remoteAddress: '203.0.113.9', envelope: { mailFrom: { address: 'ada@corp.test' } } } as unknown as SMTPServerSession;
const parse = (extra = '') => emailParser.parseEmail(Readable.from([Buffer.from(`From: "Ada O" <Ada@corp.test>\r\nTo: support@x.test\r\nSubject: Billing\r\nMessage-ID: <1@corp.test>\r\n${extra}\r\nHello`)]));
const sent = (call = 0) => postInternalForm.mock.calls[call][1] as FormData;
const answer = (status: number) => ({ ok: status < 300, status });

beforeEach(() => {
  postInternalForm.mockReset().mockResolvedValue(answer(201));
  check.mockReset().mockResolvedValue({ result: 'genuine', from: 'ada@corp.test' });
});

it('hands over an email with what is needed to file it', async () => {
  await deliverToSupportInbox(session, await parse('In-Reply-To: <inbox-1@x.test>\r\nReferences: <a@b>\r\n <inbox-1@x.test>\r\n'));

  expect(postInternalForm.mock.calls[0][0]).toBe('support/inbox');
  expect(Object.fromEntries(sent())).toMatchObject({ from: 'ada@corp.test', name: 'Ada O', verified: '1', automatic: '0', subject: 'Billing', message_id: '<1@corp.test>' });
  expect(sent().get('text')).toContain('Hello');
  expect(String(sent().get('references')).match(/<[^<>\s]+>/g)).toEqual(['<a@b>', '<inbox-1@x.test>', '<inbox-1@x.test>']);
});

it('lets in a sender it cannot prove, marked as such', async () => {
  check.mockResolvedValue({ result: 'unproven' });
  await deliverToSupportInbox(session, await parse('Auto-Submitted: auto-replied\r\n'));
  expect(Object.fromEntries(sent())).toMatchObject({ from: 'ada@corp.test', verified: '0', automatic: '1' });
});

it('sends the words alone when the files are too much for the API', async () => {
  postInternalForm.mockResolvedValueOnce(answer(413));
  const email = await parse();
  email.attachments = [{ filename: 'a.pdf', contentType: 'application/pdf', size: 3, content: Buffer.from('pdf') }];
  await deliverToSupportInbox(session, email);

  expect(sent(0).getAll('files[]')).toHaveLength(1);
  expect(sent(1).getAll('files[]')).toHaveLength(0);
  expect(sent(1).getAll('skipped[]')).toEqual(['a.pdf']);
  expect(sent(1).get('subject')).toBe('Billing');
});

it('asks to try again later, or refuses for good', async () => {
  const email = await parse();
  for (const [status, responseCode] of [[422, 550], [429, 451], [503, 451], [500, 451]]) {
    postInternalForm.mockResolvedValueOnce(answer(status));
    await expect(deliverToSupportInbox(session, email)).rejects.toMatchObject({ responseCode });
  }
  postInternalForm.mockResolvedValueOnce(null);
  await expect(deliverToSupportInbox(session, email)).rejects.toMatchObject({ responseCode: 451 });
});

it('leaves out files that are too big or too many', () => {
  const file = (filename: string, size = 10) => ({ filename, size, contentType: 'application/pdf', content: Buffer.alloc(0) });
  const { files, skipped } = pickFiles([file('big.zip', 6 * 1024 * 1024), ...Array.from({ length: 11 }, (_, i) => file(`${i}.pdf`))]);
  expect(files).toHaveLength(10);
  expect(skipped).toEqual(['big.zip', '10.pdf']);
});

it('knows our address only when it is set', () => {
  delete process.env.SUPPORT_INBOX;
  expect(isSupportInbox('support@x.test')).toBe(false);
  expect(isSupportInbox('')).toBe(false);
  process.env.SUPPORT_INBOX = 'Support@x.test';
  expect(isSupportInbox('support@X.test')).toBe(true);
  expect(isSupportInbox('support-ab12@x.test')).toBe(false);
});
