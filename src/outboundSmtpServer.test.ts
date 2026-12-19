const isActive = jest.fn(async () => true);
const authenticate = jest.fn();
const canAccessWorkspace = jest.fn(async () => true);
const hasQuotaRemaining = jest.fn(async () => true);
const isFromAddressAllowed = jest.fn(async () => true);
const findSuppressedRecipients = jest.fn(async () => [] as string[]);

jest.mock('./services/outboundStorage', () => ({
  sendingAccountStorage: {
    isActive: (...args: unknown[]) => isActive(...(args as [])),
    authenticate: (...args: unknown[]) => authenticate(...args),
  },
  smtpLogService: { write: async () => undefined },
}));
jest.mock('./services/domainValidationService', () => ({
  __esModule: true,
  default: {
    isFromAddressAllowed: (...args: unknown[]) => isFromAddressAllowed(...(args as [])),
    findSuppressedRecipients: (...args: unknown[]) => findSuppressedRecipients(...(args as [])),
  },
}));
jest.mock('./services/planQuotaService', () => ({
  __esModule: true,
  default: {
    hasQuotaRemaining: (...args: unknown[]) => hasQuotaRemaining(...(args as [])),
    resolveWorkspaceId: async () => 'selected',
    canAccessWorkspace: (...args: unknown[]) => canAccessWorkspace(...(args as [])),
  },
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

describe('the workspace of an SMTP login', () => {
  const login = (session: Record<string, unknown>): Promise<Error | null> =>
    new Promise((resolve) => {
      createOutboundSmtpServerOptions().onAuth!(
        { username: 'mailvoidr_live_x', password: 'p' } as any,
        session as any,
        (error) => resolve(error ?? null),
      );
    });

  beforeEach(() => {
    authenticate.mockResolvedValue({ id: 'acc', userId: 1, username: 'mailvoidr_live_x', workspaceId: 'shop' });
  });

  it('is used for quota and suppression checks', async () => {
    const session: Record<string, unknown> = {};

    expect(await login(session)).toBeNull();
    expect(session.sendingWorkspaceId).toBe('shop');

    expect(await mailFrom(session)).toBeNull();
    expect(hasQuotaRemaining).toHaveBeenLastCalledWith(1, 'shop');
    expect(isFromAddressAllowed).toHaveBeenLastCalledWith('shop', 'me@acme.com', undefined, 'acc');

    await new Promise((resolve) => {
      createOutboundSmtpServerOptions().onRcptTo!({ address: 'a@b.test', args: {} } as any, session as any, resolve as any);
    });
    expect(findSuppressedRecipients).toHaveBeenLastCalledWith(1, ['a@b.test'], 'shop');
  });

  it('is refused at sign-in once access is lost', async () => {
    canAccessWorkspace.mockResolvedValueOnce(false);
    const session: Record<string, unknown> = {};

    expect((await login(session))?.message).toContain('no longer have access');
    expect(session.sendingUserId).toBeUndefined();
  });

  it('is refused on an open connection once access is lost', async () => {
    const session: Record<string, unknown> = {};
    await login(session);
    canAccessWorkspace.mockResolvedValueOnce(false);

    expect((await mailFrom(session))?.message).toContain('no longer have access');
  });
});
