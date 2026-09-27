import { MtaStsService, mtaStsMode, mxMatchesPolicy, parsePolicy } from './mtaStsService';

const POLICY = 'version: STSv1\r\nmode: enforce\r\nmx: mx1.corp.test\r\nmx: *.backup.corp.test\r\nmax_age: 604800\r\n';

describe('mtaStsMode', () => {
  const original = process.env.MTA_STS_MODE;
  afterEach(() => {
    process.env.MTA_STS_MODE = original;
  });

  it.each([
    [undefined, 'off'],
    ['', 'off'],
    ['REPORT', 'report'],
    ['enforce', 'enforce'],
    ['yes', 'off'],
  ])('reads %p as %p', (value, expected) => {
    if (value === undefined) {
      delete process.env.MTA_STS_MODE;
    } else {
      process.env.MTA_STS_MODE = value;
    }

    expect(mtaStsMode()).toBe(expected);
  });
});

describe('parsePolicy', () => {
  it('parses a valid policy', () => {
    expect(parsePolicy(POLICY)).toEqual({
      mode: 'enforce',
      mx: ['mx1.corp.test', '*.backup.corp.test'],
      maxAge: 604800,
    });
  });

  it.each([
    ['wrong version', POLICY.replace('STSv1', 'STSv2')],
    ['unknown mode', POLICY.replace('enforce', 'strict')],
    ['missing max_age', POLICY.replace('max_age: 604800', '')],
    ['no mx in enforce mode', 'version: STSv1\nmode: enforce\nmax_age: 60\n'],
    ['html error page', '<html>Not found</html>'],
  ])('rejects %s', (_label, body) => {
    expect(parsePolicy(body)).toBeNull();
  });
});

describe('mxMatchesPolicy', () => {
  const patterns = ['mx1.corp.test', '*.backup.corp.test'];

  it.each([
    ['mx1.corp.test', true],
    ['MX1.corp.test.', true],
    ['a.backup.corp.test', true],
    ['backup.corp.test', false],
    ['a.b.backup.corp.test', false],
    ['mx2.corp.test', false],
  ])('%s → %p', (host, expected) => {
    expect(mxMatchesPolicy(host, patterns)).toBe(expected);
  });
});

describe('MtaStsService.policyFor', () => {
  const setup = (txt: string[][] | Error, body: string | null | Error = POLICY) => {
    let now = 1_000_000;
    const deps = {
      resolveTxt: jest.fn(async () => {
        if (txt instanceof Error) throw txt;
        return txt;
      }),
      fetchPolicy: jest.fn(async () => {
        if (body instanceof Error) throw body;
        return body;
      }),
      now: () => now,
    };

    return { service: new MtaStsService(deps), deps, advance: (ms: number) => (now += ms) };
  };

  const record = [['v=STSv1; id=20260927;']];
  const dnsError = (code: string) => Object.assign(new Error(code), { code });

  it('fetches the policy when the TXT record exists', async () => {
    const { service, deps } = setup(record);

    expect((await service.policyFor('Corp.test'))?.mode).toBe('enforce');
    expect(deps.resolveTxt).toHaveBeenCalledWith('_mta-sts.corp.test');
    expect(deps.fetchPolicy).toHaveBeenCalledWith('https://mta-sts.corp.test/.well-known/mta-sts.txt');
  });

  it('returns null without fetching when there is no TXT record', async () => {
    const { service, deps } = setup(dnsError('ENODATA'));

    expect(await service.policyFor('corp.test')).toBeNull();
    expect(deps.fetchPolicy).not.toHaveBeenCalled();
  });

  it('ignores unrelated TXT records', async () => {
    const { service } = setup([['v=spf1 -all']]);

    expect(await service.policyFor('corp.test')).toBeNull();
  });

  it('fails open when DNS or HTTPS errors', async () => {
    expect(await setup(dnsError('ETIMEOUT')).service.policyFor('corp.test')).toBeNull();
    expect(await setup(record, new Error('certificate expired')).service.policyFor('corp.test')).toBeNull();
    expect(await setup(record, null).service.policyFor('corp.test')).toBeNull();
  });

  it('caches policies and re-checks after they expire', async () => {
    const { service, deps, advance } = setup(record);

    await service.policyFor('corp.test');
    await service.policyFor('corp.test');
    expect(deps.fetchPolicy).toHaveBeenCalledTimes(1);

    advance(25 * 60 * 60 * 1000); // past the one-day cap
    await service.policyFor('corp.test');
    expect(deps.fetchPolicy).toHaveBeenCalledTimes(2);
  });

  it('keeps using a known policy when a refresh fails', async () => {
    const { service, deps, advance } = setup(record);

    await service.policyFor('corp.test');
    advance(25 * 60 * 60 * 1000);
    deps.fetchPolicy.mockRejectedValueOnce(new Error('timeout'));

    expect((await service.policyFor('corp.test'))?.mode).toBe('enforce');
  });
});
