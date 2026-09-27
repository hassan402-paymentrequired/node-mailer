import { Readable } from 'stream';
import emailParser from './emailParser';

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
