import { normalizeMessageType } from './messageType';

describe('normalizeMessageType', () => {
  it('maps bulk and newsletter onto campaign', () => {
    expect(normalizeMessageType('bulk')).toBe('campaign');
    expect(normalizeMessageType(' Newsletter ')).toBe('campaign');
    expect(normalizeMessageType('campaign')).toBe('campaign');
  });

  it('keeps everything else transactional', () => {
    expect(normalizeMessageType(undefined)).toBe('transactional');
    expect(normalizeMessageType('transactional')).toBe('transactional');
    expect(normalizeMessageType('password-reset')).toBe('transactional');
  });
});