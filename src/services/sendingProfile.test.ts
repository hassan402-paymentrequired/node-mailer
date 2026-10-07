import fs from 'fs';
import os from 'os';
import path from 'path';
import { generateKeyPairSync } from 'crypto';
import {
  DKIM_SIGNED_HEADER_FIELDS,
  bounceDomainFor,
  clearSendingProfileCache,
  resolveSendingProfile,
} from './sendingProfile';

function writeKey(name: string): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const file = path.join(os.tmpdir(), `mailvoidr-profile-${name}-${process.pid}.pem`);
  fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }));

  return file;
}

beforeEach(() => {
  clearSendingProfileCache();
  delete process.env.DKIM_SELECTOR;
  delete process.env.DKIM_PRIVATE_KEY_PATH;
  delete process.env.DKIM_BULK_SELECTOR;
  delete process.env.DKIM_BULK_PRIVATE_KEY_PATH;
  delete process.env.BOUNCE_ADDRESS_DOMAIN;
  delete process.env.BULK_BOUNCE_ADDRESS_DOMAIN;
  delete process.env.MAILVOIDR_BULK_TRACKING_URL;
});

describe('sending profile', () => {
  it('covers list unsubscribe headers without dropping the RFC 4871 set', () => {
    const fields = DKIM_SIGNED_HEADER_FIELDS.toLowerCase().split(':');

    expect(fields).toEqual(expect.arrayContaining(['from', 'subject', 'list-id', 'list-unsubscribe', 'list-unsubscribe-post']));
  });

  it('keeps the transactional selector until bulk DKIM is configured', () => {
    process.env.DKIM_SELECTOR = 'mail';

    expect(resolveSendingProfile('transactional').selector).toBe('mail');
    expect(resolveSendingProfile('campaign').selector).toBe('mail');
    expect(resolveSendingProfile('campaign').privateKey).toBeNull();
  });

  it('selects the bulk selector and key for campaign mail', () => {
    const transactionalKey = writeKey('transactional');
    const bulkKey = writeKey('bulk');
    process.env.DKIM_SELECTOR = 'mail';
    process.env.DKIM_PRIVATE_KEY_PATH = transactionalKey;
    process.env.DKIM_BULK_SELECTOR = 'bulk';
    process.env.DKIM_BULK_PRIVATE_KEY_PATH = bulkKey;
    clearSendingProfileCache();

    const transactional = resolveSendingProfile('transactional');
    const campaign = resolveSendingProfile('campaign');

    expect(transactional.selector).toBe('mail');
    expect(campaign.selector).toBe('bulk');
    expect(transactional.privateKey).not.toBe(campaign.privateKey);
    expect(campaign.privateKey).toContain('PRIVATE KEY');
  });

  it('defaults the bulk selector when only the bulk key path is set', () => {
    process.env.DKIM_SELECTOR = 'mail';
    process.env.DKIM_BULK_PRIVATE_KEY_PATH = '/tmp/mailvoidr-missing-bulk.pem';

    expect(resolveSendingProfile('campaign').selector).toBe('bulk');
    expect(resolveSendingProfile('transactional').selector).toBe('mail');
  });

  it('uses the bulk bounce domain and tracking host only for campaign mail', () => {
    process.env.BOUNCE_ADDRESS_DOMAIN = 'bounce.mailvoidr.test';
    process.env.BULK_BOUNCE_ADDRESS_DOMAIN = 'bulk.mailvoidr.test';
    process.env.MAILVOIDR_BULK_TRACKING_URL = 'https://bulk.mailvoidr.test';

    expect(bounceDomainFor('transactional')).toBe('bounce.mailvoidr.test');
    expect(bounceDomainFor('campaign')).toBe('bulk.mailvoidr.test');
    expect(resolveSendingProfile('campaign').trackingBaseUrl).toBe('https://bulk.mailvoidr.test');
    expect(resolveSendingProfile('transactional').trackingBaseUrl).toBeUndefined();
    expect(resolveSendingProfile('transactional').bounceDomain).toBe('bounce.mailvoidr.test');
  });
});
