import request from 'supertest';

process.env.INTERNAL_RELAY_SECRET = 'test-relay-secret';

jest.mock('./services/outboundSendService', () => ({
  __esModule: true,
  default: { send: jest.fn() },
}));

import outboundSendService from './services/outboundSendService';
import { createInternalRelayApp } from './internalRelayServer';

const send = outboundSendService.send as jest.Mock;

describe('internal relay /relay', () => {
  beforeEach(() => {
    send.mockReset();
    send.mockResolvedValue({
      emailSendId: '01TEST',
      messageId: '<m@test>',
      returnPath: 'bounce+01TEST@test',
      emailUsage: null,
      recipients: [],
    });
  });

  const post = (body: Record<string, unknown>) =>
    request(createInternalRelayApp())
      .post('/relay')
      .set('Authorization', 'Bearer test-relay-secret')
      .send({ user_id: 1, from: 'a@example.com', to: ['b@example.com'], subject: 'Hi', ...body });

  it('passes reply_to through to the outbound send', async () => {
    const res = await post({ reply_to: 'support@example.com' });

    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ replyTo: 'support@example.com' }));
  });

  it('omits replyTo when reply_to is null', async () => {
    await post({ reply_to: null });

    expect(send.mock.calls[0][0].replyTo).toBeUndefined();
  });
});

describe('internal relay deferrals', () => {
  it('answers 503 retryable when delivery was deferred', async () => {
    const { DeliveryDeferredError } = await import('./utils/deliveryErrors');
    send.mockRejectedValueOnce(
      new DeliveryDeferredError('451 try later', [
        { address: 'b@example.com', status: 'deferred', smtpCode: 451, response: '451 try later' },
      ]),
    );

    const res = await request(createInternalRelayApp())
      .post('/relay')
      .set('Authorization', 'Bearer test-relay-secret')
      .send({ user_id: 1, from: 'a@example.com', to: ['b@example.com'] });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      success: false,
      retryable: true,
      error: '451 try later',
      recipients: [{ address: 'b@example.com', status: 'deferred', smtp_code: 451, response: '451 try later' }],
    });
  });
});

describe('internal relay auth', () => {
  beforeEach(() => send.mockClear());

  it.each([
    ['a wrong secret', 'Bearer nope'],
    ['a longer secret', 'Bearer test-relay-secret-and-more'],
    ['no header', ''],
  ])('rejects %s', async (_label, header) => {
    const req = request(createInternalRelayApp()).post('/relay');
    const res = await (header ? req.set('Authorization', header) : req).send({});

    expect(res.status).toBe(401);
    expect(send).not.toHaveBeenCalled();
  });
});
