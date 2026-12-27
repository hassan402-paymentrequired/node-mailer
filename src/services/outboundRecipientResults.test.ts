import type { AddressInfo } from 'net';
import { SMTPServer } from 'smtp-server';
import nodemailer from 'nodemailer';
import { recipientOutcomes } from './outboundSendService';

jest.mock('../config/database', () => ({ __esModule: true, default: () => ({}) }));

/** Real nodemailer against a real server, because nodemailer rewrites some addresses in its results. */
describe('recipientOutcomes', () => {
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    onRcptTo: ({ address }, _session, callback) =>
      callback(/bad|\.\./.test(address) ? Object.assign(new Error('No such user'), { responseCode: 550 }) : null),
    onData: (stream, _session, callback) => {
      stream.resume();
      stream.on('end', () => callback());
    },
  });

  beforeAll(() => new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); }));
  afterAll(() => new Promise<void>((resolve) => { server.close(resolve); }));

  const send = async (to: string[]) => {
    const { port } = server.server.address() as AddressInfo;
    const transport = nodemailer.createTransport({ host: '127.0.0.1', port, secure: false });
    const outcomes = await transport
      .sendMail({ from: 'a@x.test', to, text: 'Hi', envelope: { from: 'a@x.test', to } })
      .then((info) => recipientOutcomes(to, info), (error) => recipientOutcomes(to, null, error));

    return Object.fromEntries(outcomes.map(({ address, status }) => [address, status]));
  };

  it('knows which unusual addresses were turned down', async () => {
    await expect(send(['ok@y.test', 'x..y@y.test', 'bad@y.test', 'ok@jõgeva.test', 'bad@jõgeva.test'])).resolves.toEqual({
      'ok@y.test': 'delivered',
      'x..y@y.test': 'failed',
      'bad@y.test': 'failed',
      'ok@jõgeva.test': 'delivered',
      'bad@jõgeva.test': 'failed',
    });
  });

  it('never calls an address delivered when it was not sent to', async () => {
    await expect(send(['ok@y.test', 'a b@y.test', 'x@y..test'])).resolves.toMatchObject({ 'ok@y.test': 'delivered' });
    expect(recipientOutcomes(['gone@y.test'], { accepted: [], rejected: [] } as never)).toMatchObject([{ status: 'failed' }]);
  });
});
