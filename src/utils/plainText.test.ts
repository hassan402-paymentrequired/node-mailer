import { Readable } from 'stream';
import nodemailer from 'nodemailer';
import emailParser from '../services/emailParser';
import { plainText } from './plainText';

const read = async (mail: object) => {
  const { message } = (await nodemailer.createTransport({ streamTransport: true, buffer: true } as object).sendMail({ from: 'a@x.test', to: 'b@x.test', ...mail })) as unknown as { message: Buffer };
  return plainText(await emailParser.parseEmail(Readable.from([message])));
};
const attachments = [{ filename: 'receipt.pdf', content: 'x' }];

it('reads an HTML-only email with a file attached', async () => {
  await expect(read({ html: '<p>Hello</p><p>Paid <b>₦5,000</b> twice</p>', attachments })).resolves.toBe('Hello\n\nPaid ₦5,000 twice');
});

it('uses the text the sender wrote when there is one', async () => {
  await expect(read({ text: 'Plain', html: '<p>Rich</p>', attachments })).resolves.toContain('Plain');
  await expect(read({ attachments })).resolves.toBe('');
});
