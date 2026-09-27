import { isTransientDeliveryError } from './deliveryErrors';

describe('isTransientDeliveryError', () => {
  it.each([421, 450, 451, 452])('treats SMTP %i as temporary', (responseCode) => {
    expect(isTransientDeliveryError({ responseCode })).toBe(true);
  });

  it.each([550, 552, 553, 554])('treats SMTP %i as permanent', (responseCode) => {
    expect(isTransientDeliveryError({ responseCode })).toBe(false);
  });

  it.each(['ETIMEDOUT', 'ECONNECTION', 'ECONNREFUSED', 'ETIMEOUT', 'ESERVFAIL'])(
    'treats %s as temporary',
    (code) => {
      expect(isTransientDeliveryError({ code })).toBe(true);
    },
  );

  it('treats a missing domain and unknown errors as permanent', () => {
    expect(isTransientDeliveryError({ code: 'ENOTFOUND' })).toBe(false);
    expect(isTransientDeliveryError(new Error('boom'))).toBe(false);
    expect(isTransientDeliveryError(undefined)).toBe(false);
  });

  it('lets the reply code win over the connection code', () => {
    expect(isTransientDeliveryError({ responseCode: 550, code: 'EENVELOPE' })).toBe(false);
  });
});
