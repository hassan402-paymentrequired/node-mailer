import { assertCampaignSendCapacity, resetCampaignSendCaps } from './campaignSendCap';
import { DeliveryDeferredError } from '../utils/deliveryErrors';

beforeEach(() => {
  resetCampaignSendCaps();
  delete process.env.CAMPAIGN_GLOBAL_SENDS_PER_MINUTE;
  delete process.env.CAMPAIGN_WORKSPACE_SENDS_PER_MINUTE;
});

describe('campaign send caps', () => {
  it('uses conservative defaults', () => {
    for (let i = 0; i < 20; i += 1) {
      assertCampaignSendCapacity('ws', 1);
    }

    expect(() => assertCampaignSendCapacity('ws', 1)).toThrow(DeliveryDeferredError);
    expect(() => assertCampaignSendCapacity('other', 1)).not.toThrow();
  });

  it('defaults the global cap to 60 per minute', () => {
    process.env.CAMPAIGN_WORKSPACE_SENDS_PER_MINUTE = '0';

    for (let i = 0; i < 60; i += 1) {
      assertCampaignSendCapacity(`ws-${i % 3}`, 1);
    }

    expect(() => assertCampaignSendCapacity('ws-extra', 1)).toThrow(/global send cap/);
  });

  it('enforces the global cap across workspaces', () => {
    process.env.CAMPAIGN_GLOBAL_SENDS_PER_MINUTE = '2';
    process.env.CAMPAIGN_WORKSPACE_SENDS_PER_MINUTE = '10';

    assertCampaignSendCapacity('ws-a', 1);
    assertCampaignSendCapacity('ws-b', 1);

    expect(() => assertCampaignSendCapacity('ws-c', 1)).toThrow(/global send cap/);
  });

  it('rejects a send that would exceed the remaining budget', () => {
    process.env.CAMPAIGN_GLOBAL_SENDS_PER_MINUTE = '3';
    process.env.CAMPAIGN_WORKSPACE_SENDS_PER_MINUTE = '0';

    assertCampaignSendCapacity('ws', 2);

    expect(() => assertCampaignSendCapacity('ws', 2)).toThrow(/global send cap/);
    assertCampaignSendCapacity('ws', 1);
  });

  it('treats 0 as disabled', () => {
    process.env.CAMPAIGN_GLOBAL_SENDS_PER_MINUTE = '0';
    process.env.CAMPAIGN_WORKSPACE_SENDS_PER_MINUTE = '0';

    expect(() => {
      for (let i = 0; i < 5; i += 1) {
        assertCampaignSendCapacity('ws', 10);
      }
    }).not.toThrow();
  });
});
