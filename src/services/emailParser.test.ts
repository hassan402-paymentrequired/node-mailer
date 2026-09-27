import { Readable } from 'stream';
import emailParser from './emailParser';
import { MessageTooLargeError } from '../config/smtpLimits';

const raw = (headers: string) =>
  Readable.from(Buffer.from(
    `From: a@example.com\r\nTo: b@example.com\r\n${headers}Subject: Hi\r\nMessage-ID: <m@test>\r\n\r\nBody\r\n`,
  ));

describe('emailParser', () => {
  it('extracts the Reply-To header', async () => {
    const parsed = await emailParser.parseEmail(raw('Reply-To: Support <support@example.com>\r\n'));

    expect(parsed.replyTo).toBe('"Support" <support@example.com>');
  });

  it('leaves replyTo undefined when the header is absent', async () => {
    const parsed = await emailParser.parseEmail(raw(''));

    expect(parsed.replyTo).toBeUndefined();
  });
});

describe('emailParser size limit', () => {
  it('rejects messages over maxBytes with a 552', async () => {
    const error = await emailParser
      .parseEmail(raw(`X-Padding: ${'x'.repeat(2000)}\r\n`), { maxBytes: 1000 })
      .catch((e) => e);

    expect(error).toBeInstanceOf(MessageTooLargeError);
    expect(error.responseCode).toBe(552);
  });

  it('accepts messages under maxBytes', async () => {
    const parsed = await emailParser.parseEmail(raw(''), { maxBytes: 10_000 });

    expect(parsed.subject).toBe('Hi');
  });
});
