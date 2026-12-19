const isActive = jest.fn(async () => true);

jest.mock('./services/outboundStorage', () => ({
  sendingAccountStorage: { isActive: (...args: unknown[]) => isActive(...(args as [])) },
  smtpLogService: { write: async () => undefined },
}));
jest.mock('./services/domainValidationService', () => ({
  __esModule: true,
  default: { isFromAddressAllowed: async () => true },
}));
jest.mock('./services/planQuotaService', () => ({
  __esModule: true,
  default: { hasQuotaRemaining: async () => true },
}));
jest.mock('./services/outboundSendService', () => ({ __esModule: true, default: {} }));
jest.mock('./config/smtpTlsOptions', () => ({ loadSmtpTlsOptions: () => ({}) }));

import { createOutboundSmtpServerOptions } from './outboundSmtpServer';

function mailFrom(session: Record<string, unknown>): Promise<Error | null> {
  return new Promise((resolve) => {
    createOutboundSmtpServerOptions().onMailFrom!(
      { address: 'me@acme.com', args: {} } as any,
      session as any,
      (error) => resolve(error ?? null),
    );
  });
}

describe('MAIL FROM on an open connection', () => {
  const session = () => ({ sendingUserId: 1, sendingAccountId: 'acc' });

  it('is accepted while the account is active', async () => {
    expect(await mailFrom(session())).toBeNull();
    expect(isActive).toHaveBeenCalledWith('acc');
  });

  it('is refused once the account is suspended', async () => {
    isActive.mockResolvedValueOnce(false);
    expect((await mailFrom(session()))?.message).toContain('switched off');
  });
});
