import { parseBounceRecipient } from './bounceAddress';

const SEND_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('parseBounceRecipient', () => {
  beforeEach(() => {
    process.env.BOUNCE_ADDRESS_DOMAIN = 'app.mailvoidr.com';
    process.env.BULK_BOUNCE_ADDRESS_DOMAIN = 'bulk.mailvoidr.com';
  });

  afterEach(() => {
    delete process.env.BOUNCE_ADDRESS_DOMAIN;
    delete process.env.BULK_BOUNCE_ADDRESS_DOMAIN;
  });

  it('accepts the transactional and bulk bounce domains', () => {
    expect(parseBounceRecipient(`bounce+${SEND_ID}@app.mailvoidr.com`)?.emailSendId).toBe(SEND_ID);
    expect(parseBounceRecipient(`bounce+${SEND_ID}@bulk.mailvoidr.com`)?.emailSendId).toBe(SEND_ID);
  });

  it('rejects other domains', () => {
    expect(parseBounceRecipient(`bounce+${SEND_ID}@evil.test`)).toBeNull();
  });
});
